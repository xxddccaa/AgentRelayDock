#!/usr/bin/env node
// Conversation bridge between an outside controller (a terminal, or another
// coding agent) and the Management AI of a running AgentRelayDock:
//
//   node scripts/dock-bridge.mjs doctor
//   node scripts/dock-bridge.mjs bootstrap [--project TITLE] [--repo DIR]
//   node scripts/dock-bridge.mjs onboard --repo DIR [--project TITLE] [--create-worktree SLUG] [--daemon-id ID] [--dry-run] [--json]
//   node scripts/dock-bridge.mjs rebind --project TITLE --repo DIR [--daemon-id ID] [--execution-mode in_place|worktree] [--remote] [--replace-all]
//   node scripts/dock-bridge.mjs ask --to AGENT --body TEXT [--issue REF | --project TITLE_OR_ID] [--allow-cross-daemon] [--wait]
//   node scripts/dock-bridge.mjs relays [--stage STAGE]
//   node scripts/dock-bridge.mjs watch --issue REF [--issue REF2 ...] [--interval SEC] [--timeout SEC] [--orphan-grace SEC] [--notify-macos] [--webhook-url URL]
//   node scripts/dock-bridge.mjs digest [--since 12h] [--json]
//   node scripts/dock-bridge.mjs release-notes [--since 12h] [--lang zh|en] [--format changelog|pr|mr] [--json]
//   node scripts/dock-bridge.mjs metrics [--json]
//   node scripts/dock-bridge.mjs resolve-b2 --issue REF --decision ID --choice OPTION \
//        --confirm-human-approval
//
// Why it only speaks HTTP: the controller must work the same against the stable
// environment and a sandbox, so it uses the public API with the profile token
// the CLI already keeps, never the database or an env file. That also bounds
// what can leak: the token is the only secret in reach, and every line printed
// passes through redact() so neither it nor a database URL reaches a terminal
// or a log.

import { execFile } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const MANAGER_SYSTEM_KEY = "relay_manager";
const RELAY_TEAM_KEYS = [MANAGER_SYSTEM_KEY, "relay_coder", "relay_reviewer", "relay_lead"];
const RELAY_STAGES = ["coding", "reviewing", "b1_pending", "b2_blocked", "full_testing", "approved", "paused", "failed", "queued_dependency"];
const WORKING_RELAY_STAGES = new Set(["coding", "reviewing", "b1_pending", "full_testing"]);
const BLOCKED_OR_FAILED_STAGES = new Set(["b2_blocked", "failed", "paused"]);
const EXECUTION_MODES = new Set(["in_place", "worktree"]);
// Mirrors relayTaskLive on the server: these statuses can still reach a terminal one.
const LIVE_TASK_STATUSES = new Set(["queued", "dispatched", "running", "waiting_local_directory"]);
const DEFAULT_PROJECT_TITLE = "AgentRelayDock-SelfDev";
const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_WAIT_SECONDS = 300;
const DEFAULT_WATCH_INTERVAL_SECONDS = 15;
const DEFAULT_ORPHAN_GRACE_SECONDS = 45;
const WEBHOOK_TIMEOUT_MS = 5_000;
const MACOS_NOTIFY_TIMEOUT_MS = 5_000;
const DEFAULT_DIGEST_SINCE = "12h";
const RELEASE_NOTE_LANGS = new Set(["zh", "en"]);
const RELEASE_NOTE_FORMATS = new Set(["changelog", "pr", "mr"]);
const DEFAULT_SSH_RUNTIME_PORT = 18372;
const SSH_RUNTIME_ACTIONS = new Set(["render", "init", "list", "remove"]);
const SSH_RUNTIME_PLATFORMS = new Set(["darwin", "linux"]);
const SSH_HOST_RE = /^[A-Za-z0-9._@-]+$/;
const NO_RUN_GRACE_MS = 20_000;
// "approve_as_is" is the value the server records for an accepted B2; both names are taken so a
// copied relay record can be replayed as-is.
const ACCEPT_AS_IS_CHOICES = ["accept_approved", "approve_as_is"];

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const EXIT_NO_RESULT = 3;

class BridgeError extends Error {
  constructor(message, code = EXIT_FAILURE) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- output ---

const secrets = new Set();

// Values are matched literally first because a token has no fixed shape; the
// patterns catch what the literal pass cannot know, such as a database URL a
// server error message echoes back.
function redact(text) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(postgres(?:ql)?:\/\/)[^\s"'<>]+/gi, "$1[redacted]")
    .replace(/("(?:token|password|secret|jwt_secret|api_key|database_url)"\s*:\s*")[^"]*(")/gi, "$1[redacted]$2");
}

function redactValue(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)]));
  }
  return value;
}

const print = (line = "") => process.stdout.write(`${redact(line)}\n`);
const warn = (line) => process.stderr.write(`${redact(line)}\n`);
const printJson = (value) => print(JSON.stringify(value, null, 2));

// Piping the output into `head` closes the reader early, and the broken pipe
// arrives as a stream error rather than a failed write. Treat that one case as
// a normal end so a truncated pipe (or `| head -1`) does not print a stack.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (error?.code !== "EPIPE") throw error;
  });
}

// ------------------------------------------------------------------ usage ---

const USAGE = `Usage: dock-bridge.mjs <command> [options]

Commands:
  doctor      Check the API, the credential, the relay team and the project
  bootstrap   Ensure the self-development project exists and has a repository
  onboard     Detect a repo's stack, optionally create a worktree, register it, and print a 6-section brief
  rebind      Replace local_directory resources on a project with a new repo path
  ask         Send a question or task to an agent, optionally waiting for its run
  relays      List 8+2 relay runs, with pending red-line (B2) decisions
  watch       Poll one or more relay issues until approved, blocked, failed, or orphaned
  digest        Summarize recent relay activity, alerts, pending B2/deliveries and totals
  release-notes Generate redacted Changelog, GitHub PR notes, or MR descriptions from approved relay deliveries
  metrics       Show workspace-wide 8+2 observability totals
  resolve-b2  Record a human decision on a pending B2 red line
  ssh-runtime Generate or manage offline SSH reverse-tunnel runtime bridge configs

Options accepted by every command (give them after the command):
  --profile NAME       Profile under <runtime home>/profiles (default: the stable environment's)
  --api-url URL        Server address; overrides the profile
  --token-file PATH    File holding only the access token (mode 600)
  --workspace ID       Workspace id; overrides the profile
  --json               Print machine-readable JSON
  -h, --help           Show this text

doctor      [--project TITLE]
bootstrap   [--project TITLE] [--repo DIR] [--daemon-id ID]
onboard     --repo DIR [--project TITLE] [--create-worktree SLUG] [--daemon-id ID] [--dry-run] [--json]
rebind      --project TITLE --repo DIR [--daemon-id ID] [--execution-mode in_place|worktree] [--remote] [--replace-all] [--json]
ask         --to AGENT (--body TEXT | --body-file PATH)
            [--issue REF | --project TITLE_OR_ID] [--title TEXT]
            [--allow-cross-daemon] [--wait] [--timeout SEC] [--poll-interval SEC]
relays      [--stage ${RELAY_STAGES.join("|")}]
watch       --issue REF [--issue REF2 ...] [--interval SEC] [--timeout SEC]
            [--orphan-grace SEC] [--notify-macos] [--webhook-url URL] [--json]
digest        [--since 12h] [--json]
release-notes [--since 12h] [--lang zh|en] [--format changelog|pr|mr] [--json]
metrics       [--json]
resolve-b2  --issue REF --decision ID --choice OPTION_ID|${ACCEPT_AS_IS_CHOICES[0]} [--instruction TEXT]
            --confirm-human-approval
ssh-runtime <render|init|list|remove> [--host SSH_HOST] [--local-port ${DEFAULT_SSH_RUNTIME_PORT}]
            [--remote-port ${DEFAULT_SSH_RUNTIME_PORT}] [--platform darwin|linux] [--runtime-home DIR] [--json]

Environment: DOCK_RUNTIME_HOME, DOCK_PROFILES_HOME, DOCK_DEV_HOME, DOCK_STABLE_ENV,
DOCK_STABLE_DIR, DOCK_PROFILE, DOCK_API_URL, DOCK_TOKEN_FILE, DOCK_TOKEN, DOCK_WORKSPACE_ID,
DOCK_WEBHOOK_URL.

Exit status: 0 done, 1 failed, 2 bad usage or refused, 3 no finished run was observed.
`;

const STRING = { type: "string" };
const FLAG = { type: "boolean" };

const GLOBAL_OPTIONS = {
  profile: STRING,
  "api-url": STRING,
  "token-file": STRING,
  workspace: STRING,
  json: FLAG,
  help: { type: "boolean", short: "h" },
};

const COMMAND_OPTIONS = {
  doctor: { project: STRING },
  bootstrap: { project: STRING, repo: STRING, "daemon-id": STRING },
  onboard: {
    repo: STRING,
    project: STRING,
    "create-worktree": STRING,
    "daemon-id": STRING,
    "dry-run": FLAG,
  },
  rebind: {
    project: STRING,
    repo: STRING,
    "daemon-id": STRING,
    "execution-mode": STRING,
    remote: FLAG,
    "replace-all": FLAG,
  },
  ask: {
    to: STRING,
    issue: STRING,
    project: STRING,
    title: STRING,
    body: STRING,
    "body-file": STRING,
    "allow-cross-daemon": FLAG,
    wait: FLAG,
    timeout: STRING,
    "poll-interval": STRING,
  },
  relays: { stage: STRING },
  watch: {
    issue: { type: "string", multiple: true },
    interval: STRING,
    timeout: STRING,
    "orphan-grace": STRING,
    "notify-macos": FLAG,
    "webhook-url": STRING,
  },
  digest: { since: STRING },
  "release-notes": { since: STRING, lang: STRING, format: STRING },
  metrics: {},
  "resolve-b2": {
    issue: STRING,
    decision: STRING,
    choice: STRING,
    instruction: STRING,
    "confirm-human-approval": FLAG,
  },
  "ssh-runtime": {
    host: STRING,
    "local-port": STRING,
    "remote-port": STRING,
    platform: STRING,
    "runtime-home": STRING,
  },
};

function parseCli(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") return { command: "help", opts: {} };
  const specific = COMMAND_OPTIONS[command];
  if (!specific) throw new BridgeError(`unknown command '${command}'\n\n${USAGE}`, EXIT_USAGE);
  try {
    const { values, positionals } = parseArgs({
      args: rest,
      options: { ...GLOBAL_OPTIONS, ...specific },
      allowPositionals: true,
      strict: true,
    });
    if (command === "ssh-runtime") {
      if (values.help) return { command, opts: values, positionals };
      if (positionals.length === 0) {
        throw new BridgeError("ssh-runtime requires an action: render, init, list, or remove", EXIT_USAGE);
      }
      if (positionals.length > 1) {
        throw new BridgeError(`unexpected argument '${positionals[1]}'`, EXIT_USAGE);
      }
      if (!SSH_RUNTIME_ACTIONS.has(positionals[0])) {
        throw new BridgeError(
          `unknown ssh-runtime action '${positionals[0]}'; expected render, init, list, or remove`,
          EXIT_USAGE,
        );
      }
      return { command, opts: values, positionals };
    }
    if (positionals.length > 0) throw new BridgeError(`unexpected argument '${positionals[0]}'`, EXIT_USAGE);
    return { command, opts: values, positionals };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(error.message, EXIT_USAGE);
  }
}

function requireOpt(opts, name) {
  const value = opts[name];
  if (typeof value !== "string" || value.trim() === "") throw new BridgeError(`--${name} is required`, EXIT_USAGE);
  return value.trim();
}

function positiveSeconds(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new BridgeError(`--${name} must be a positive number of seconds`, EXIT_USAGE);
  return value;
}

// ------------------------------------------------------------- connection ---

function runtimeHome(env) {
  return env.DOCK_RUNTIME_HOME || env.AGENTRELAYDOCK_RUNTIME_HOME || join(homedir(), ".local", "share", "agentrelaydock");
}

// Reads a credential file only when nobody but its owner can read it: the
// token grants the owner's full access to the workspace.
function readPrivateFile(path, what) {
  let fd;
  try {
    // O_NONBLOCK prevents blocking indefinitely on a FIFO before fstatSync rejects it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new BridgeError(`${what} ${path} does not exist`);
  }
  try {
    // The check and the read share one descriptor: re-stating the path would let
    // a swap between the two hand back a file the check never saw.
    const info = fstatSync(fd);
    if (!info.isFile()) throw new BridgeError(`${what} ${path} is not a regular file`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new BridgeError(`${what} ${path} is accessible to other users; run: chmod 600 ${path}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// manifest.env is written with printf %q, so a value is plain unless it holds
// characters the shell would escape; removing the escapes is enough for the
// path and name fields read here.
function readManifest(path) {
  const fields = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].replace(/\\(.)/g, "$1").replace(/^'(.*)'$/, "$1");
  }
  return fields;
}

function realOrResolved(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// The stable environment is the registered one that owns DOCK_STABLE_ENV (by
// default <runtime home>/config/development.env), the same rule dock-engine.sh
// applies, so the bridge and the engine always mean the same environment.
function discoverStableProfile(env) {
  const home = runtimeHome(env);
  const envsDir = join(env.DOCK_DEV_HOME || join(home, "dev"), "envs");
  if (!existsSync(envsDir)) return "";
  const wantEnv = realOrResolved(env.DOCK_STABLE_ENV || join(home, "config", "development.env"));
  const wantDir = env.DOCK_STABLE_DIR ? realOrResolved(env.DOCK_STABLE_DIR) : "";
  for (const entry of readdirSync(envsDir)) {
    const manifest = join(envsDir, entry, "manifest.env");
    if (!existsSync(manifest)) continue;
    const fields = readManifest(manifest);
    if (!fields.PROFILE || !fields.DIR) continue;
    if (wantDir) {
      if (realOrResolved(fields.DIR) === wantDir) return fields.PROFILE;
      continue;
    }
    if (!fields.ENV_FILE) continue;
    const owned = isAbsolute(fields.ENV_FILE) ? fields.ENV_FILE : join(fields.DIR, fields.ENV_FILE);
    if (realOrResolved(owned) === wantEnv) return fields.PROFILE;
  }
  return "";
}

function loadProfile(env, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new BridgeError(`invalid profile name '${name}'`, EXIT_USAGE);
  const home = env.DOCK_PROFILES_HOME || join(runtimeHome(env), "profiles");
  const path = join(home, name, "config.json");
  let parsed;
  try {
    parsed = JSON.parse(readPrivateFile(path, "profile config"));
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(`profile config ${path} is not valid JSON`);
  }
  return { serverUrl: parsed.server_url, token: parsed.token, workspaceId: parsed.workspace_id };
}

function resolveConnection(opts, env) {
  const profileName = opts.profile || env.DOCK_PROFILE || "";
  const tokenFile = opts["token-file"] || env.DOCK_TOKEN_FILE || "";
  const explicitUrl = opts["api-url"] || env.DOCK_API_URL || "";
  const explicitToken = tokenFile ? readPrivateFile(tokenFile, "token file").trim() : (env.DOCK_TOKEN || "").trim();
  // Registered before the address is validated: a token pasted into --api-url
  // would otherwise be echoed by the address error below.
  if (explicitToken) secrets.add(explicitToken);

  let profile = {};
  // A profile is needed only for what the flags and variables left open; this
  // keeps a unit test, or a sandbox given a token file, from touching the
  // runtime home at all.
  if (profileName || !(explicitUrl && explicitToken)) {
    const name = profileName || discoverStableProfile(env);
    if (!name) {
      throw new BridgeError(
        `no profile selected and no stable environment is registered under ${runtimeHome(env)}; pass --profile, or --api-url with --token-file`,
      );
    }
    profile = loadProfile(env, name);
  }

  const apiUrl = (explicitUrl || profile.serverUrl || "").trim();
  const token = (explicitToken || profile.token || "").trim();
  // Register before URL validation so a profile token pasted into server_url
  // is still redacted if the URL check throws.
  if (token) secrets.add(token);
  if (!apiUrl) throw new BridgeError("no server address: pass --api-url or select a profile");
  if (!/^https?:\/\//i.test(apiUrl)) throw new BridgeError(`server address must start with http:// or https://: ${apiUrl}`);
  if (!token) throw new BridgeError("no access token: pass --token-file or select a profile that has one");
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    token,
    workspaceId: (opts.workspace || env.DOCK_WORKSPACE_ID || profile.workspaceId || "").trim(),
  };
}

// ----------------------------------------------------------------- client ---

class ApiError extends BridgeError {
  constructor(method, path, status, detail) {
    super(`${method} ${path} -> ${status}${detail ? `: ${detail}` : ""}`);
    this.status = status;
  }
}

function createClient(connection) {
  const state = { workspaceId: connection.workspaceId };

  async function request(method, path, { body, auth = true } = {}) {
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) {
      headers.Authorization = `Bearer ${connection.token}`;
      if (state.workspaceId) headers["X-Workspace-ID"] = state.workspaceId;
    }
    let response;
    try {
      response = await fetch(connection.apiUrl + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new BridgeError(`${method} ${path}: cannot reach ${connection.apiUrl} (${error.cause?.code || error.name})`);
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const detail = data?.error || data?.message || text.slice(0, 200).replace(/\s+/g, " ");
      throw new ApiError(method, path, response.status, detail);
    }
    return data;
  }

  return {
    get workspaceId() {
      return state.workspaceId;
    },
    set workspaceId(value) {
      state.workspaceId = value;
    },
    get: (path, options) => request("GET", path, options),
    post: (path, body, options) => request("POST", path, { ...options, body }),
    del: (path, options) => request("DELETE", path, options),
  };
}

const enc = encodeURIComponent;
const list = (value) => (Array.isArray(value) ? value : []);

// A token can be valid for several workspaces; picking one silently would aim a
// write at the wrong place, so an ambiguous choice stops here.
async function ensureWorkspace(client) {
  const workspaces = list(await client.get("/api/workspaces"));
  if (client.workspaceId) {
    const match = workspaces.find((w) => w.id === client.workspaceId || w.slug === client.workspaceId);
    if (!match) throw new BridgeError(`workspace ${client.workspaceId} is not accessible with this token`);
    client.workspaceId = match.id;
    return match;
  }
  if (workspaces.length === 1) {
    client.workspaceId = workspaces[0].id;
    return workspaces[0];
  }
  const slugs = workspaces.map((w) => w.slug).join(", ") || "none";
  throw new BridgeError(`this token reaches ${workspaces.length} workspaces (${slugs}); pass --workspace`);
}

// ---------------------------------------------------------------- lookups ---

function findAgent(agents, ref) {
  const wanted = ref.toLowerCase();
  const matches = agents.filter(
    (a) => a.id === ref || (a.system_key && a.system_key.toLowerCase() === wanted) || (a.name && a.name.toLowerCase() === wanted),
  );
  const exact = matches.filter((a) => a.id === ref);
  const found = exact.length ? exact : matches;
  if (found.length === 0) {
    const names = agents.map((a) => a.name).join(", ") || "none";
    throw new BridgeError(`no agent matches '${ref}' (available: ${names})`);
  }
  if (found.length > 1) throw new BridgeError(`'${ref}' matches ${found.length} agents; use the agent id`);
  return found[0];
}

function findProject(projects, ref) {
  const wanted = ref.toLowerCase();
  const found = projects.filter((p) => p.id === ref || (p.title && p.title.toLowerCase() === wanted));
  if (found.length > 1) throw new BridgeError(`project '${ref}' matches ${found.length} projects; use the project id`);
  return found[0];
}

const listProjects = async (client) => list((await client.get("/api/projects"))?.projects);
const shortId = (id) => String(id || "").slice(0, 8);

// Mirrors MinQuickCreateCLIVersion and devDescribeRe in server/pkg/agent/version.go
// so doctor catches untagged or outdated daemons before Quick Create fails.
const MIN_QUICK_CREATE_CLI_VERSION = [0, 2, 21];
const DEV_CLI_VERSION_RE = /^v?\d+\.\d+\.\d+-\d+-g[0-9a-fA-F]+/;
const SEMVER_CLI_VERSION_RE = /v?(\d+)\.(\d+)\.(\d+)/;
const BARE_COMMIT_SHA_RE = /^[0-9a-fA-F]{7,40}(?:-dirty)?$/;

function inspectRuntimeCLIVersion(raw) {
  const version = typeof raw === "string" ? raw.trim() : "";
  if (!version) return { state: "missing", version: "" };
  if (DEV_CLI_VERSION_RE.test(version)) return { state: "ok", version };
  const match = SEMVER_CLI_VERSION_RE.exec(version);
  if (!match) return { state: "missing", version };
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (parsed[i] !== MIN_QUICK_CREATE_CLI_VERSION[i]) {
      return { state: parsed[i] < MIN_QUICK_CREATE_CLI_VERSION[i] ? "too_old" : "ok", version };
    }
  }
  return { state: "ok", version };
}

function runtimeDisplayLabel(runtime) {
  return (typeof runtime?.custom_name === "string" && runtime.custom_name.trim()) || runtime?.name || shortId(runtime?.id);
}

// ----------------------------------------------------------------- doctor ---

async function cmdDoctor({ client, opts }) {
  const checks = [];
  const add = (name, status, detail, extra) =>
    checks.push(extra ? { name, status, detail, ...extra } : { name, status, detail });
  const failed = () => checks.some((c) => c.status === "fail");

  try {
    const health = await client.get("/health", { auth: false });
    add("health", health?.status === "ok" ? "ok" : "fail", `commit=${health?.commit || "unknown"} pid=${health?.pid ?? "?"} started_at=${health?.started_at || "?"}`);
  } catch (error) {
    add("health", "fail", error.message);
  }

  if (!failed()) {
    try {
      const me = await client.get("/api/me");
      add("auth", "ok", `signed in as ${me?.name || shortId(me?.id)}`);
    } catch (error) {
      add("auth", "fail", error.status === 401 ? "the token was rejected (401); log in again or fix the profile" : error.message);
    }
  }

  let workspace;
  if (!failed()) {
    try {
      workspace = await ensureWorkspace(client);
      add("workspace", "ok", `${workspace.slug} (${workspace.id})`);
    } catch (error) {
      add("workspace", "fail", error.message);
    }
  }

  if (!failed()) {
    await softCheck(add, "runtimes", async () => {
      const runtimes = list(await client.get("/api/runtimes"));
      const online = runtimes.filter((r) => r.status === "online");
      if (!online.length) return ["warn", `none of ${runtimes.length} runtimes is online; start the daemon`, { cli_versions: [] }];
      const cliVersions = [
        ...new Set(
          online
            .map((r) => (typeof r.metadata?.cli_version === "string" ? r.metadata.cli_version.trim() : ""))
            .filter(Boolean),
        ),
      ];
      const issues = [];
      for (const rt of online) {
        const isLocal = !rt.runtime_mode || rt.runtime_mode === "local";
        if (!isLocal || rt.provider === "qoder") continue;
        const { state, version } = inspectRuntimeCLIVersion(rt.metadata?.cli_version);
        if (state === "ok") continue;
        const label = runtimeDisplayLabel(rt);
        if (state === "too_old") {
          issues.push(`${label}: cli_version=${version} (too_old, below 0.2.21)`);
        } else if (!version) {
          issues.push(`${label}: cli_version=missing`);
        } else if (BARE_COMMIT_SHA_RE.test(version)) {
          issues.push(`${label}: cli_version=${version} (missing: bare commit SHA, unparsable)`);
        } else {
          issues.push(`${label}: cli_version=${version} (missing: unparsable)`);
        }
      }
      if (issues.length) {
        return [
          "warn",
          `${online.length} of ${runtimes.length} online; incompatible CLI version: ${issues.join("; ")}. Rebuild daemon with git tags or upgrade multica CLI to >= 0.2.21 so Quick Create is not blocked`,
          { cli_versions: cliVersions },
        ];
      }
      const cliSuffix = cliVersions.length ? ` (cli ${cliVersions.join(", ")})` : "";
      return ["ok", `${online.length} of ${runtimes.length} online${cliSuffix}`, { cli_versions: cliVersions }];
    });

    await softCheck(add, "relay team", async () => {
      const agents = list(await client.get("/api/agents"));
      const missing = RELAY_TEAM_KEYS.filter((key) => !agents.some((a) => a.system_key === key));
      if (missing.length) return ["warn", `missing ${missing.join(", ")}; create the relay team from the Agents page`];
      const manager = agents.find((a) => a.system_key === MANAGER_SYSTEM_KEY);
      return manager.runtime_bound === false
        ? ["warn", `${manager.name} has no runtime; bind one before asking it anything`]
        : ["ok", `${manager.name} (${manager.id}) and 3 teammates`];
    });

    await softCheck(add, "project", async () => {
      const title = opts.project || DEFAULT_PROJECT_TITLE;
      const project = findProject(await listProjects(client), title);
      if (!project) return ["warn", `no project '${title}'; run bootstrap`];
      const resources = list((await client.get(`/api/projects/${enc(project.id)}/resources`))?.resources);
      const dirs = resources.filter((r) => r.resource_type === "local_directory");
      return dirs.length
        ? ["ok", `${project.title} with ${dirs.length} local director${dirs.length === 1 ? "y" : "ies"}`]
        : ["warn", `${project.title} has no local directory; run bootstrap --repo DIR`];
    });

    await softCheck(add, "relays", async () => {
      const relays = list((await client.get(`/api/workspaces/${enc(client.workspaceId)}/relays`))?.relays);
      const blocked = relays.filter((r) => r.pending_b2_count > 0).length;
      return ["ok", `${relays.length} runs, ${blocked} waiting on a B2 decision`];
    });
  }

  const ok = !failed();
  if (opts.json) printJson({ ok, checks });
  else for (const c of checks) print(`[${c.status.padEnd(4)}] ${c.name.padEnd(10)} ${c.detail}`);
  if (!ok) throw new BridgeError("doctor found a failing check", EXIT_FAILURE);
}

// Optional checks never end the run: an unreachable list is a warning about the
// environment, not a reason to hide the checks that did pass.
async function softCheck(add, name, run) {
  try {
    const [status, detail, extra] = await run();
    add(name, status, detail, extra);
  } catch (error) {
    add(name, "warn", error.message);
  }
}

// -------------------------------------------------------------- bootstrap ---

function pickDaemonId(runtimes, explicit) {
  if (explicit) return explicit;
  const byDaemon = new Map();
  for (const r of runtimes) {
    if (r.status !== "online" || !r.daemon_id) continue;
    let names = byDaemon.get(r.daemon_id);
    if (!names) {
      names = [];
      byDaemon.set(r.daemon_id, names);
    }
    const label = (typeof r.custom_name === "string" && r.custom_name.trim()) || (typeof r.name === "string" && r.name.trim()) || "";
    if (label && !names.includes(label)) names.push(label);
  }
  const ids = [...byDaemon.keys()];
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) throw new BridgeError("no online runtime reports a daemon id; start the daemon or pass --daemon-id");
  const details = ids.map((id) => {
    const names = byDaemon.get(id);
    return names.length > 0 ? `${id} (${names.join(", ")})` : id;
  });
  throw new BridgeError(`${ids.length} daemons are online (${details.join(", ")}); pass --daemon-id`);
}

async function cmdBootstrap({ client, opts }) {
  // A bad path is refused first so it cannot leave a half-bootstrapped project behind.
  let repo = null;
  if (opts.repo) {
    repo = realOrResolved(opts.repo);
    if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new BridgeError(`--repo ${opts.repo} is not a directory`);
  }

  await ensureWorkspace(client);
  const title = (opts.project || DEFAULT_PROJECT_TITLE).trim();
  const actions = [];

  let project = findProject(await listProjects(client), title);
  if (project) {
    actions.push(`project '${project.title}' already exists (${project.id})`);
  } else {
    project = await client.post("/api/projects", { title, description: "Self-development of AgentRelayDock through the 8+2 relay." });
    actions.push(`created project '${project.title}' (${project.id})`);
  }

  if (repo) {
    const resources = list((await client.get(`/api/projects/${enc(project.id)}/resources`))?.resources);
    const attached = resources.find((r) => r.resource_type === "local_directory" && r.resource_ref?.local_path === repo);
    if (attached) {
      actions.push(`repository ${repo} is already attached`);
    } else {
      const daemonId = pickDaemonId(list(await client.get("/api/runtimes?owner=me")), opts["daemon-id"]);
      await client.post(`/api/projects/${enc(project.id)}/resources`, {
        resource_type: "local_directory",
        resource_ref: { local_path: repo, daemon_id: daemonId },
        label: basename(repo),
      });
      actions.push(`attached repository ${repo}`);
    }
  }

  const agents = list(await client.get("/api/agents"));
  const missing = RELAY_TEAM_KEYS.filter((key) => !agents.some((a) => a.system_key === key));
  const team = missing.length ? `relay team incomplete, missing ${missing.join(", ")}; create it from the Agents page` : "relay team complete";

  if (opts.json) printJson({ project: { id: project.id, title: project.title }, actions, relay_team: { missing } });
  else for (const line of [...actions, team]) print(line);
}

// ---------------------------------------------------------------- onboard ---

const ONBOARD_SCAN_SKIP_DIRS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "venv",
  "__pycache__",
  "tmp",
  "logs",
]);

function shellQuote(value) {
  const s = String(value);
  if (/^[A-Za-z0-9_./:@=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function joinRel(relPath, fileName) {
  return !relPath || relPath === "." ? fileName : `${relPath}/${fileName}`;
}

function sanitizePathSegment(name) {
  const cleaned = String(name || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || "project";
}

function validateWorktreeSlug(slug) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug) || slug.includes("..")) {
    throw new BridgeError(`invalid --create-worktree slug '${slug}' (use letters, numbers, '.', '_' or '-')`, EXIT_USAGE);
  }
  return slug;
}

function parseMakeTargets(content) {
  const targets = [];
  const seen = new Set();
  const re = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)/gm;
  let match;
  while ((match = re.exec(content)) !== null) {
    const name = match[1];
    if (name.startsWith(".") || seen.has(name)) continue;
    seen.add(name);
    targets.push(name);
  }
  return targets;
}

function readJsonIfPresent(path) {
  if (!existsSync(path)) return { exists: false, data: null, error: false };
  try {
    return { exists: true, data: JSON.parse(readFileSync(path, "utf8")), error: false };
  } catch {
    return { exists: true, data: null, error: true };
  }
}

function detectNodePackageManager(pkgDir, pkgData, rootDir) {
  const declared = typeof pkgData?.packageManager === "string" ? pkgData.packageManager.trim() : "";
  const match = /^(pnpm|yarn|npm)(?:@|$)/.exec(declared);
  if (match) return match[1];
  const dirs = pkgDir === rootDir ? [pkgDir] : [pkgDir, rootDir];
  for (const dir of dirs) {
    if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(join(dir, "yarn.lock"))) return "yarn";
    if (existsSync(join(dir, "package-lock.json")) || existsSync(join(dir, "npm-shrinkwrap.json"))) return "npm";
  }
  return "npm";
}

function detectStacksInDir(dir, relPath, rootDir) {
  const found = [];

  if (existsSync(join(dir, "go.mod"))) {
    found.push({
      stack: "go",
      path: relPath,
      manifest: joinRel(relPath, "go.mod"),
    });
  }

  const pkg = readJsonIfPresent(join(dir, "package.json"));
  if (pkg.exists) {
    const pm = detectNodePackageManager(dir, pkg.data, rootDir);
    // Expose script names only; values may carry inline env vars or tokens.
    const scripts =
      pkg.data && pkg.data.scripts && typeof pkg.data.scripts === "object" && !Array.isArray(pkg.data.scripts)
        ? Object.entries(pkg.data.scripts)
            .filter(([, value]) => typeof value === "string")
            .map(([name]) => name)
        : [];
    const isWorkspace = existsSync(join(dir, "pnpm-workspace.yaml")) || Boolean(pkg.data?.workspaces);
    found.push({
      stack: "node",
      path: relPath,
      manifest: joinRel(relPath, "package.json"),
      package_manager: pm,
      scripts,
      is_workspace: isWorkspace,
      ...(pkg.error ? { manifest_error: true } : {}),
    });
  }

  const hasPyproject = existsSync(join(dir, "pyproject.toml"));
  const hasRequirements = existsSync(join(dir, "requirements.txt"));
  if (hasPyproject || hasRequirements) {
    const pyprojectText = hasPyproject ? readFileSync(join(dir, "pyproject.toml"), "utf8") : "";
    const reqText = hasRequirements ? readFileSync(join(dir, "requirements.txt"), "utf8") : "";
    const checkDirs = dir === rootDir ? [dir] : [dir, rootDir];
    let runner = "pip";
    if (checkDirs.some((d) => existsSync(join(d, "uv.lock")))) {
      runner = "uv";
    } else if (checkDirs.some((d) => existsSync(join(d, "poetry.lock"))) || /^\s*\[tool\.poetry\]/m.test(pyprojectText)) {
      runner = "poetry";
    }
    const hasRuff =
      /^\s*\[tool\.ruff\b/m.test(pyprojectText) ||
      /\bruff\b/i.test(pyprojectText) ||
      existsSync(join(dir, "ruff.toml")) ||
      existsSync(join(dir, ".ruff.toml"));
    const hasPytest = /\bpytest\b/i.test(pyprojectText) || /^\s*pytest\b/im.test(reqText) || existsSync(join(dir, "pytest.ini"));
    const manifests = [];
    if (hasPyproject) manifests.push(joinRel(relPath, "pyproject.toml"));
    if (hasRequirements) manifests.push(joinRel(relPath, "requirements.txt"));
    found.push({
      stack: "python",
      path: relPath,
      manifest: manifests[0],
      manifests,
      runner,
      has_ruff: hasRuff,
      has_pytest: hasPytest,
    });
  }

  if (existsSync(join(dir, "Cargo.toml"))) {
    const cargoText = readFileSync(join(dir, "Cargo.toml"), "utf8");
    found.push({
      stack: "rust",
      path: relPath,
      manifest: joinRel(relPath, "Cargo.toml"),
      is_workspace: /^\s*\[workspace\]/m.test(cargoText),
    });
  }

  return found;
}

function detectMakefile(dir) {
  for (const name of ["Makefile", "makefile"]) {
    const full = join(dir, name);
    if (!existsSync(full)) continue;
    const info = statSync(full);
    if (!info.isFile()) continue;
    const targets = parseMakeTargets(readFileSync(full, "utf8"));
    return { path: name, targets };
  }
  return null;
}

// Pure read-only stack probe: inspects only manifests and directory structure
// at root and depth 1, never reading .env files or executing project code.
function detectTechStack(repoDir) {
  const entries = [...detectStacksInDir(repoDir, ".", repoDir)];

  let subdirs = [];
  try {
    subdirs = readdirSync(repoDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !ONBOARD_SCAN_SKIP_DIRS.has(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    subdirs = [];
  }
  for (const name of subdirs) {
    entries.push(...detectStacksInDir(join(repoDir, name), name, repoDir));
  }

  const makefile = detectMakefile(repoDir);
  const stackSet = new Set(entries.map((e) => e.stack));
  const stacks = [...stackSet];
  let kind = "unknown";
  if (stacks.length > 1) kind = "mixed";
  else if (stacks.length === 1) kind = stacks[0];
  else if (makefile) kind = "make";

  const nodeEntry = entries.find((e) => e.stack === "node");
  const distinctPaths = new Set(entries.map((e) => e.path));
  const isMonorepo = distinctPaths.size > 1 || entries.some((e) => Boolean(e.is_workspace));

  return {
    kind,
    stacks: stacks.length > 0 ? stacks : makefile ? ["make"] : [],
    package_manager: nodeEntry ? nodeEntry.package_manager : null,
    entries,
    makefile,
    is_monorepo: isMonorepo,
  };
}

function wrapInDir(relPath, cmd) {
  if (!relPath || relPath === ".") return cmd;
  return `(cd ${shellQuote(relPath)} && ${cmd})`;
}

function dedupeStrings(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

// Pure recommender mapping a detectTechStack() result to directly runnable
// focused and full verification commands.
function recommendTestCommands(detection) {
  const focusedParts = [];
  const fullParts = [];
  const notes = [];

  for (const entry of list(detection?.entries)) {
    if (entry.stack === "go") {
      focusedParts.push(wrapInDir(entry.path, "go test ./..."));
      fullParts.push(wrapInDir(entry.path, "go vet ./... && go test ./..."));
      continue;
    }

    if (entry.stack === "node") {
      const pm = entry.package_manager || "npm";
      const scripts = new Set(list(entry.scripts));
      const runScript = (name) => (name === "test" ? `${pm} test` : `${pm} run ${name}`);
      if (entry.manifest_error) {
        notes.push(`${entry.manifest} could not be parsed as JSON; defaulting to ${pm} test.`);
      }
      if (scripts.has("test")) focusedParts.push(wrapInDir(entry.path, runScript("test")));
      else if (scripts.has("typecheck")) focusedParts.push(wrapInDir(entry.path, runScript("typecheck")));
      else if (scripts.has("lint")) focusedParts.push(wrapInDir(entry.path, runScript("lint")));
      else if (scripts.has("build")) focusedParts.push(wrapInDir(entry.path, runScript("build")));
      else {
        focusedParts.push(wrapInDir(entry.path, runScript("test")));
        if (!entry.manifest_error) {
          notes.push(`${entry.manifest} has no test/typecheck/lint/build script; configure one before running the relay.`);
        }
      }

      const fullScripts = ["typecheck", "lint", "test", "build"].filter((name) => scripts.has(name)).map(runScript);
      fullParts.push(wrapInDir(entry.path, fullScripts.length > 0 ? fullScripts.join(" && ") : runScript("test")));
      continue;
    }

    if (entry.stack === "python") {
      const prefix = entry.runner === "uv" ? "uv run " : entry.runner === "poetry" ? "poetry run " : "";
      focusedParts.push(wrapInDir(entry.path, `${prefix}pytest`));
      fullParts.push(wrapInDir(entry.path, entry.has_ruff ? `${prefix}ruff check . && ${prefix}pytest` : `${prefix}pytest`));
      continue;
    }

    if (entry.stack === "rust") {
      const ws = entry.is_workspace ? " --workspace" : "";
      focusedParts.push(wrapInDir(entry.path, `cargo test${ws}`));
      fullParts.push(wrapInDir(entry.path, `cargo check${ws} --all-targets && cargo test${ws}`));
      continue;
    }
  }

  if (focusedParts.length === 0 && detection?.makefile) {
    const targets = new Set(list(detection.makefile.targets));
    const focused = targets.has("test")
      ? "make test"
      : targets.has("check")
        ? "make check"
        : targets.has("build")
          ? "make build"
          : "make";
    focusedParts.push(focused);
    if (targets.has("check")) {
      fullParts.push("make check");
    } else {
      const parts = [targets.has("test") && "make test", targets.has("build") && "make build"].filter(Boolean);
      fullParts.push(parts.length > 0 ? parts.join(" && ") : focused);
    }
  } else if (detection?.makefile) {
    const useful = list(detection.makefile.targets).filter((t) => t === "test" || t === "check" || t === "build");
    if (useful.length > 0) {
      notes.push(`${detection.makefile.path} also defines target(s): ${useful.join(", ")}.`);
    }
  }

  if (focusedParts.length === 0) {
    notes.push("No recognized project manifest found; fill in focused_test_cmd and full_test_cmd manually.");
  }

  const focusedCmds = dedupeStrings(focusedParts);
  const fullCmds = dedupeStrings(fullParts);
  return {
    focused_test_cmd: focusedCmds.length > 0 ? focusedCmds.join(" && ") : null,
    full_test_cmd: fullCmds.length > 0 ? fullCmds.join(" && ") : null,
    notes,
  };
}

function runGit(args, { cwd }) {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: REQUEST_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      done({
        ok: !error,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        code: error?.code ?? 0,
      });
    });
  });
}

async function inspectGitRepo(dir) {
  const top = await runGit(["rev-parse", "--show-toplevel"], { cwd: dir });
  if (!top.ok) {
    return { is_git: false, root: null, branch: null, commit_sha: null, short_sha: null };
  }
  const [branchRes, headRes] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir }),
    runGit(["rev-parse", "HEAD"], { cwd: dir }),
  ]);
  const commitSha = headRes.ok ? headRes.stdout.trim() : null;
  return {
    is_git: true,
    root: realOrResolved(top.stdout.trim()),
    branch: branchRes.ok ? branchRes.stdout.trim() : null,
    commit_sha: commitSha,
    short_sha: commitSha ? shortId(commitSha) : null,
  };
}

async function ensureGitWorktree({ repoDir, worktreePath, branch }) {
  const headCheck = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: repoDir });
  if (!headCheck.ok) {
    throw new BridgeError("--create-worktree requires the repository to have at least one commit");
  }

  if (existsSync(worktreePath)) {
    const existing = await inspectGitRepo(worktreePath);
    if (existing.is_git && existing.root === realOrResolved(worktreePath)) {
      return {
        path: existing.root,
        branch: existing.branch || branch,
        commit_sha: existing.commit_sha,
        short_sha: existing.short_sha,
        created: false,
      };
    }
    throw new BridgeError(`worktree path ${worktreePath} already exists and is not a git worktree`);
  }

  mkdirSync(dirname(worktreePath), { recursive: true });
  const refCheck = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repoDir });
  const addArgs = refCheck.ok
    ? ["worktree", "add", worktreePath, branch]
    : ["worktree", "add", "-b", branch, worktreePath, "HEAD"];
  const added = await runGit(addArgs, { cwd: repoDir });
  if (!added.ok) {
    const detail = (added.stderr || added.stdout).trim();
    throw new BridgeError(`git worktree add failed${detail ? `: ${detail}` : ""}`);
  }
  const createdInfo = await inspectGitRepo(worktreePath);
  return {
    path: realOrResolved(worktreePath),
    branch: createdInfo.branch || branch,
    commit_sha: createdInfo.commit_sha,
    short_sha: createdInfo.short_sha,
    created: true,
  };
}

function evaluateRelayTeam(agents) {
  const missing = RELAY_TEAM_KEYS.filter((key) => !agents.some((a) => a.system_key === key));
  const unbound = [];
  const roles = {};
  for (const key of RELAY_TEAM_KEYS) {
    const agent = agents.find((a) => a.system_key === key);
    if (!agent) continue;
    const bound = agent.runtime_bound !== false;
    if (!bound) unbound.push(key);
    roles[key] = { id: agent.id, name: agent.name, system_key: key, runtime_bound: bound };
  }
  return {
    ready: missing.length === 0 && unbound.length === 0,
    missing,
    unbound,
    agents: roles,
  };
}

function renderOnboardBrief({ projectTitle, targetDir, baseRepo, isWorktree, branch, commitSha, detection, recommendations, relayTeam }) {
  const team = relayTeam?.agents || {};
  const managerRef = team.relay_manager?.id || MANAGER_SYSTEM_KEY;
  const leadId = team.relay_lead?.id || "<LEAD_ID>";
  const coderId = team.relay_coder?.id || "<CODER_ID>";
  const reviewerId = team.relay_reviewer?.id || "<REVIEWER_ID>";
  const branchText = branch || "<BRANCH>";
  const shaText = commitSha ? shortId(commitSha) : "<BASE_SHA>";
  const stackLabel =
    detection?.stacks?.length > 0
      ? detection.package_manager
        ? `${detection.stacks.join(" + ")} (${detection.package_manager})`
        : detection.stacks.join(" + ")
      : detection?.kind || "unknown";
  const focusedCmd = recommendations?.focused_test_cmd || "<请补充精确单测命令>";
  const fullCmd = recommendations?.full_test_cmd || "<请补充全量测试命令>";
  const forbiddenTarget = isWorktree && baseRepo && baseRepo !== targetDir ? `主仓库 \`${baseRepo}\`` : "无关目录";
  const fileMapLines =
    list(detection?.entries).length > 0
      ? detection.entries.map((e) => `- \`${e.manifest}\`：${e.stack} 模块入口（请补充具体改动文件与函数）`)
      : ["- `<path/to/file>`：说明负责哪个函数 / 类型 / 配置", "- `<path/to/test_file>`：说明需同步补齐或修改哪几个用例"];

  const brief = [
    `请为 Project \`${projectTitle}\` 创建 1 个 Issue 并立即启动 8+2 接力（研发小队队长 \`${leadId}\`、开发工程师 \`${coderId}\`、评审工程师 \`${reviewerId}\`）。`,
    "",
    "## 1. 工作区与红线",
    `- 固定目录：\`${targetDir}\`（分支 \`${branchText}\`，基线 \`${shaText}\`）`,
    `- 严禁触碰：${forbiddenTarget}、\`git push\`、\`sandbox *\`、\`release *\`。`,
    "",
    "## 2. 已核实的 File Map（禁止盲搜，按此落点修改）",
    ...fileMapLines,
    "",
    "## 3. 改动需求（按条编号）",
    "1. 在 `<前提>` 下 -> 对 `<目标>` 执行 `<具体改动>` -> 达到 `<可验证结果>`。",
    "",
    "## 4. 明确不做（Non-Goals）",
    "- 严禁改动无关模块、数据库迁移或提交运行时注入文件（如 `.agents/skills/`）。",
    "- 严禁在 `docs/` 或仓库根目录新建多余总结文档；代码注释使用英文且只写 Why。",
    "",
    "## 5. 环境与执行约束",
    `- 探测技术栈：\`${stackLabel}\``,
    "- **所有测试/构建命令一律前台同步等待退出**，严禁 `&`、`nohup`、后台任务或先回“还在跑”。",
    "",
    "## 6. 测试与验收契约",
    `- \`focused_test_cmd\`: \`${focusedCmd}\``,
    `- \`full_test_cmd\`: \`${fullCmd}\``,
    `- 验收标准：工作区 \`git status --short\` 干净、改动已本地 \`git commit\` 在分支 \`${branchText}\`、\`评审工程师\` \`VERDICT: APPROVE\` 且 \`relay_submit_full_test\` 附带完整交付字段。`,
  ].join("\n");

  const askCommand = [
    "node scripts/dock-bridge.mjs ask",
    `--to ${shellQuote(managerRef)}`,
    `--project ${shellQuote(projectTitle)}`,
    `--title ${shellQuote(`<任务标题>`)}`,
    "--body-file ./brief.md",
    "--wait --timeout 600 --json",
  ].join(" ");

  return { brief, ask_command: askCommand };
}

async function cmdOnboard({ client, opts, env }) {
  const repoInput = requireOpt(opts, "repo");
  const repo = realOrResolved(repoInput);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    throw new BridgeError(`--repo ${repoInput} is not a directory`);
  }

  const projectTitle = (opts.project !== undefined ? requireOpt(opts, "project") : basename(repo)).trim();
  const dryRun = Boolean(opts["dry-run"]);
  const slug = opts["create-worktree"] !== undefined ? validateWorktreeSlug(requireOpt(opts, "create-worktree")) : null;

  const baseGit = await inspectGitRepo(repo);
  if (slug && !baseGit.is_git) {
    throw new BridgeError("--create-worktree requires --repo to be a git repository", EXIT_USAGE);
  }

  const projectSegment = sanitizePathSegment(projectTitle);
  const worktreePlan = slug
    ? {
        slug,
        path: join(runtimeHome(env), "worktrees", projectSegment, slug),
        branch: `dock/${slug}`,
      }
    : null;

  const detection = detectTechStack(repo);
  const recommendations = recommendTestCommands(detection);

  let targetDir = worktreePlan ? worktreePlan.path : repo;
  let gitInfo = worktreePlan
    ? { is_git: true, root: worktreePlan.path, branch: worktreePlan.branch, commit_sha: baseGit.commit_sha, short_sha: baseGit.short_sha }
    : baseGit;
  let worktree = worktreePlan ? { ...worktreePlan, created: false, planned: dryRun } : null;
  let project = { id: null, title: projectTitle, created: false };
  let binding = { local_path: targetDir, daemon_id: opts["daemon-id"] || null, execution_mode: "in_place", attached: false };
  let relayTeam = null;
  const actions = [];

  if (dryRun) {
    actions.push("dry-run: no worktree created and no API requests sent");
  } else {
    await ensureWorkspace(client);
    const existingProject = findProject(await listProjects(client), projectTitle);
    const existingResources = existingProject
      ? list((await client.get(`/api/projects/${enc(existingProject.id)}/resources`))?.resources)
      : [];
    const wantPath = realOrResolved(targetDir);
    const preAttached = existingResources.find(
      (r) => r.resource_type === "local_directory" && r.resource_ref?.local_path && realOrResolved(r.resource_ref.local_path) === wantPath,
    );

    // Resolve the target daemon before creating a worktree or project so an
    // ambiguous daemon list never leaves behind partial state.
    const daemonId = preAttached ? preAttached.resource_ref?.daemon_id || null : pickDaemonId(list(await client.get("/api/runtimes?owner=me")), opts["daemon-id"]);

    if (worktreePlan) {
      const wt = await ensureGitWorktree({ repoDir: repo, worktreePath: worktreePlan.path, branch: worktreePlan.branch });
      targetDir = wt.path;
      gitInfo = { is_git: true, root: wt.path, branch: wt.branch, commit_sha: wt.commit_sha, short_sha: wt.short_sha };
      worktree = { slug, path: wt.path, branch: wt.branch, created: wt.created, planned: false };
      actions.push(wt.created ? `created worktree ${wt.path} (branch ${wt.branch})` : `reused worktree ${wt.path} (branch ${wt.branch})`);
    }

    if (existingProject) {
      project = { id: existingProject.id, title: existingProject.title, created: false };
      actions.push(`project '${existingProject.title}' already exists (${existingProject.id})`);
    } else {
      const created = await client.post("/api/projects", {
        title: projectTitle,
        description: `Onboarded repository (${detection.kind}) for the 8+2 relay.`,
      });
      project = { id: created.id, title: created.title, created: true };
      actions.push(`created project '${created.title}' (${created.id})`);
    }

    const resources = existingProject ? existingResources : [];
    const attached = resources.find(
      (r) => r.resource_type === "local_directory" && r.resource_ref?.local_path && realOrResolved(r.resource_ref.local_path) === targetDir,
    );
    if (attached) {
      binding = {
        id: attached.id ?? null,
        local_path: targetDir,
        daemon_id: attached.resource_ref?.daemon_id ?? daemonId,
        execution_mode: attached.resource_ref?.execution_mode ?? "in_place",
        attached: false,
      };
      actions.push(`directory ${targetDir} is already attached`);
    } else {
      const createdRes = await client.post(`/api/projects/${enc(project.id)}/resources`, {
        resource_type: "local_directory",
        resource_ref: { local_path: targetDir, daemon_id: daemonId, execution_mode: "in_place" },
        label: basename(targetDir),
      });
      binding = {
        id: createdRes?.id ?? null,
        local_path: targetDir,
        daemon_id: daemonId,
        execution_mode: "in_place",
        attached: true,
      };
      actions.push(`attached directory ${targetDir} (daemon=${daemonId}, mode=in_place)`);
    }

    relayTeam = evaluateRelayTeam(list(await client.get("/api/agents")));
    if (relayTeam.ready) {
      actions.push("relay team ready");
    } else {
      const parts = [];
      if (relayTeam.missing.length) parts.push(`missing ${relayTeam.missing.join(", ")}`);
      if (relayTeam.unbound.length) parts.push(`unbound runtime: ${relayTeam.unbound.join(", ")}`);
      actions.push(`relay team not ready (${parts.join("; ")})`);
    }
  }

  const { brief, ask_command: askCommand } = renderOnboardBrief({
    projectTitle: project.title,
    targetDir,
    baseRepo: repo,
    isWorktree: Boolean(worktree),
    branch: gitInfo.branch,
    commitSha: gitInfo.commit_sha,
    detection,
    recommendations,
    relayTeam,
  });

  const payload = {
    dry_run: dryRun,
    project,
    repo,
    target_dir: targetDir,
    worktree,
    git: gitInfo,
    detection,
    recommendations,
    binding,
    relay_team: relayTeam,
    actions,
    brief,
    ask_command: askCommand,
  };

  if (opts.json) {
    printJson(payload);
    return;
  }

  print(`# Dock Onboard${dryRun ? " (dry-run)" : ""}: ${project.title}`);
  print(`Repo: ${repo}`);
  if (worktree) print(`Worktree: ${worktree.path} (branch ${worktree.branch}${worktree.planned ? ", planned" : ""})`);
  print(`Git: ${gitInfo.is_git ? `branch=${gitInfo.branch || "?"} sha=${gitInfo.short_sha || "?"}` : "not a git repository"}`);
  print(`Stack: ${detection.kind}${detection.stacks.length ? ` [${detection.stacks.join(", ")}]` : ""}${detection.package_manager ? ` (pm=${detection.package_manager})` : ""}`);
  print(`focused_test_cmd: ${recommendations.focused_test_cmd || "(none detected)"}`);
  print(`full_test_cmd: ${recommendations.full_test_cmd || "(none detected)"}`);
  for (const note of recommendations.notes) print(`note: ${note}`);
  if (actions.length) {
    print("");
    for (const action of actions) print(`- ${action}`);
  }
  print("");
  print("## 6-Section Task Brief Template");
  print(brief);
  print("");
  print("## Quick Dispatch Command");
  print(askCommand);
}

// ----------------------------------------------------------------- rebind ---

async function cmdRebind({ client, opts }) {
  const projectRef = requireOpt(opts, "project");
  const repoInput = requireOpt(opts, "repo");
  const executionMode = opts["execution-mode"] === undefined ? "in_place" : opts["execution-mode"].trim();
  if (!EXECUTION_MODES.has(executionMode)) {
    throw new BridgeError("--execution-mode must be 'in_place' or 'worktree'", EXIT_USAGE);
  }
  const isRemote = Boolean(opts.remote);
  const replaceAll = Boolean(opts["replace-all"]);
  let repo;
  let label;
  if (isRemote) {
    // Remote paths belong to another host, so never resolve against local cwd or stat them here.
    repo = repoInput.trim();
    if (!repo || !posix.isAbsolute(repo)) {
      throw new BridgeError(`--repo ${repoInput} must be an absolute path when --remote is set`, EXIT_USAGE);
    }
    label = posix.basename(repo) || repo;
  } else {
    repo = realOrResolved(repoInput);
    if (!existsSync(repo) || !statSync(repo).isDirectory()) {
      throw new BridgeError(`--repo ${repoInput} is not a directory`);
    }
    label = basename(repo);
  }

  await ensureWorkspace(client);
  const project = findProject(await listProjects(client), projectRef);
  if (!project) throw new BridgeError(`no project matches '${projectRef}'`);

  // Resolve the target daemon before removing any existing bindings so an
  // ambiguous or missing daemon never leaves the project detached.
  const daemonId = pickDaemonId(list(await client.get("/api/runtimes?owner=me")), opts["daemon-id"]);
  const resources = list((await client.get(`/api/projects/${enc(project.id)}/resources`))?.resources);
  const localDirs = resources.filter((r) => r.resource_type === "local_directory");
  const toRemove = replaceAll ? localDirs : localDirs.filter((r) => r.resource_ref?.daemon_id === daemonId);

  const removed = [];
  for (const r of toRemove) {
    if (!r.id) throw new BridgeError("existing local_directory resource is missing its id");
    await client.del(`/api/projects/${enc(project.id)}/resources/${enc(r.id)}`);
    removed.push({ id: r.id, local_path: r.resource_ref?.local_path ?? null, daemon_id: r.resource_ref?.daemon_id ?? null });
  }

  const created = await client.post(`/api/projects/${enc(project.id)}/resources`, {
    resource_type: "local_directory",
    resource_ref: { local_path: repo, daemon_id: daemonId, execution_mode: executionMode },
    label,
  });

  const bound = {
    id: created?.id ?? null,
    local_path: repo,
    daemon_id: daemonId,
    execution_mode: executionMode,
    label,
  };
  if (opts.json) {
    printJson({ project: { id: project.id, title: project.title }, removed, bound });
    return;
  }
  print(`project '${project.title}' (${project.id}): removed ${removed.length} local director${removed.length === 1 ? "y" : "ies"}`);
  for (const r of removed) print(`  removed ${r.local_path || shortId(r.id)} (${shortId(r.id)})`);
  print(`  bound ${bound.local_path} (daemon=${bound.daemon_id}, mode=${bound.execution_mode})`);
}

// -------------------------------------------------------------------- ask ---

// The server wakes an agent from a mention link, not from its plain name, so a
// reply to an existing issue has to carry one. Brackets are dropped from the
// label because they would end the link text early.
function mentionOf(agent) {
  return `[@${String(agent.name).replace(/[[\]]/g, "")}](mention://agent/${agent.id})`;
}

function titleFrom(body) {
  const line = body.split("\n").find((l) => l.trim()) || "Request";
  return line.trim().slice(0, 80);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// A run answers this question when its trigger or a coalesced comment is the one
// just written. A new id alone is not enough: an issue under an active relay
// dispatches other agents' runs in the same window, and waiting on those would
// finish early or run to the timeout on work this question never caused.
function runAnswers(task, commentId, agentId) {
  if (task.agent_id !== agentId) return false;
  // An issue opened for the question has no earlier run at all, so the agent's
  // own run on it is the answer; an existing issue names the comment instead.
  if (!commentId) return true;
  return task.trigger_comment_id === commentId || list(task.coalesced_comment_ids).includes(commentId);
}

async function waitForRuns(client, issueId, commentId, agentId, { timeoutMs, pollMs }) {
  const startedAt = Date.now();
  const graceMs = Math.min(timeoutMs, NO_RUN_GRACE_MS);
  let seen = [];
  for (;;) {
    seen = list(await client.get(`/api/issues/${enc(issueId)}/task-runs`)).filter((t) => runAnswers(t, commentId, agentId));
    if (seen.length > 0 && seen.every((t) => !LIVE_TASK_STATUSES.has(t.status))) return { state: "finished", tasks: seen };
    const elapsed = Date.now() - startedAt;
    if (seen.length === 0 && elapsed >= graceMs) return { state: "no_run", tasks: seen };
    if (elapsed >= timeoutMs) return { state: "timeout", tasks: seen };
    await sleep(Math.min(pollMs, Math.max(timeoutMs - elapsed, 1)));
  }
}

function commentInThread(comment, rootCommentId, byId) {
  let cursor = comment.parent_id;
  const visited = new Set([comment.id]);
  while (cursor) {
    if (cursor === rootCommentId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) return false;
    cursor = parent.parent_id;
  }
  return false;
}

// The reply must come from the target agent and belong to the run or comment
// thread of this question so concurrent runs on other threads never leak in.
function repliesForQuestion(comments, agent, runIds, commentId, baselineComments) {
  const all = list(comments);
  const byId = new Map(all.map((c) => [c.id, c]));
  return all.filter((c) => {
    if (c.author_type !== "agent" || c.author_id !== agent.id) return false;
    if (c.id === commentId || baselineComments.has(c.id)) return false;
    if (c.source_task_id) return runIds.has(c.source_task_id);
    if (commentId && c.parent_id) return commentInThread(c, commentId, byId);
    return true;
  });
}

async function cmdAsk({ client, opts }) {
  const to = requireOpt(opts, "to");
  if ((opts.body === undefined) === (opts["body-file"] === undefined)) {
    throw new BridgeError("give exactly one of --body or --body-file", EXIT_USAGE);
  }
  if (opts.issue && opts.project) throw new BridgeError("--project applies to a new issue; it cannot be combined with --issue", EXIT_USAGE);
  const body = (opts.body ?? readFileSync(opts["body-file"] === "-" ? 0 : opts["body-file"], "utf8")).trim();
  if (!body) throw new BridgeError("the message body is empty", EXIT_USAGE);
  const timeoutMs = positiveSeconds(opts.timeout, "timeout", DEFAULT_WAIT_SECONDS) * 1000;
  const pollMs = positiveSeconds(opts["poll-interval"], "poll-interval", 2) * 1000;

  await ensureWorkspace(client);
  const agent = findAgent(list(await client.get("/api/agents")), to);
  if (agent.runtime_bound === false) throw new BridgeError(`${agent.name} has no runtime, so it cannot run; bind one first`);

  let issue;
  let commentId = null;
  // A new issue assigns the agent, so its first run needs no comment to identify
  // it; an existing issue's reply is narrowed by the comments that existed
  // before the question.
  let triggerCommentId = null;
  const baselineComments = new Set();
  if (opts.issue) {
    const ref = enc(opts.issue.trim());
    if (opts.wait) {
      for (const c of list(await client.get(`/api/issues/${ref}/comments`))) baselineComments.add(c.id);
    }
    const comment = await client.post(`/api/issues/${ref}/comments`, { content: `${mentionOf(agent)} ${body}` });
    issue = { id: comment.issue_id || opts.issue.trim(), identifier: opts.issue.trim() };
    commentId = comment.id;
    triggerCommentId = comment.id;
  } else {
    const payload = { title: opts.title?.trim() || titleFrom(body), description: body, assignee_type: "agent", assignee_id: agent.id };
    if (opts.project) {
      const project = findProject(await listProjects(client), opts.project.trim());
      if (!project) throw new BridgeError(`no project matches '${opts.project}'; run bootstrap`);
      if (agent.runtime_id && !opts["allow-cross-daemon"]) {
        const resources = list((await client.get(`/api/projects/${enc(project.id)}/resources`))?.resources);
        const projectDaemonIds = [
          ...new Set(
            resources
              .filter((r) => r.resource_type === "local_directory" && r.resource_ref?.daemon_id)
              .map((r) => r.resource_ref.daemon_id),
          ),
        ];
        if (projectDaemonIds.length > 0) {
          const runtimes = list(await client.get("/api/runtimes"));
          const runtime = runtimes.find((r) => r.id === agent.runtime_id);
          const agentDaemonId = runtime?.daemon_id || null;
          if (agentDaemonId && !projectDaemonIds.includes(agentDaemonId)) {
            throw new BridgeError(
              `cross-daemon --project mismatch: agent '${agent.name}' uses daemon '${agentDaemonId}' (${runtimeDisplayLabel(runtime)}), but project '${project.title}' is only bound to daemon(s) ${projectDaemonIds.join(", ")}; pass --allow-cross-daemon to override`,
            );
          }
        }
      }
      payload.project_id = project.id;
    }
    const created = await client.post("/api/issues", payload);
    issue = { id: created.id, identifier: created.identifier };
  }

  const result = { agent: { id: agent.id, name: agent.name }, issue, comment_id: commentId };
  let wait = null;
  let replies = [];
  if (opts.wait) {
    wait = await waitForRuns(client, issue.id, triggerCommentId, agent.id, { timeoutMs, pollMs });
    const runIds = new Set(wait.tasks.map((t) => t.id));
    const fetched = list(await client.get(`/api/issues/${enc(issue.id)}/comments`));
    replies = repliesForQuestion(fetched, agent, runIds, commentId, baselineComments);
  }

  const failedRun = wait?.tasks.find((t) => t.status === "failed");
  if (opts.json) {
    printJson({
      ...result,
      wait: wait && { state: wait.state, runs: wait.tasks.map((t) => ({ id: t.id, status: t.status, error: t.error ?? null })) },
      replies: replies.map((c) => ({ id: c.id, author_id: c.author_id, content: c.content, created_at: c.created_at })),
    });
  } else {
    print(commentId ? `asked ${agent.name} on ${issue.identifier} (comment ${commentId})` : `asked ${agent.name} through new issue ${issue.identifier || issue.id}`);
    for (const t of wait?.tasks ?? []) print(`run ${shortId(t.id)} ${t.status}${t.error ? `: ${t.error}` : ""}`);
    for (const c of replies) print(`\n${agent.name} replied:\n${c.content}`);
  }

  if (failedRun) throw new BridgeError(`run ${shortId(failedRun.id)} failed`, EXIT_FAILURE);
  if (wait && wait.state !== "finished") {
    throw new BridgeError(wait.state === "no_run" ? "no run started after the question; check that the agent's runtime is online" : "timed out before the run finished", EXIT_NO_RESULT);
  }
}

// ----------------------------------------------------------------- relays ---

function describeOptions(decision) {
  return list(decision?.options)
    .map((o) => `${o.id}) ${o.label}${o.recommended ? " (recommended)" : ""}`)
    .join("; ");
}

async function cmdRelays({ client, opts }) {
  if (opts.stage && !RELAY_STAGES.includes(opts.stage)) {
    throw new BridgeError(`unknown stage '${opts.stage}'; use one of ${RELAY_STAGES.join(", ")}`, EXIT_USAGE);
  }
  const workspace = await ensureWorkspace(client);
  const query = opts.stage ? `?stage=${enc(opts.stage)}` : "";
  const relays = list((await client.get(`/api/workspaces/${enc(workspace.id)}/relays${query}`))?.relays);

  if (opts.json) {
    printJson({ relays });
    return;
  }
  if (relays.length === 0) {
    print(opts.stage ? `no relay in stage ${opts.stage}` : "no relay runs");
    return;
  }
  for (const r of relays) {
    print(`${r.issue_identifier}  ${r.stage}  round ${r.round}/${r.max_total_rounds}  ${r.issue_title}`);
    if (r.blocked_reason) print(`  blocked: ${r.blocked_reason}`);
    if (r.pending_b2_decision) {
      const d = r.pending_b2_decision;
      print(`  B2 ${d.id}  ${d.title}`);
      if (d.context_summary) print(`     ${d.context_summary}`);
      const options = describeOptions(d);
      if (options) print(`     options: ${options}`);
    }
    const b1 = list(r.b1_decisions);
    if (b1.length) print(`  B1 decisions on record: ${b1.length}`);
  }
}

// ------------------------------------------------------------------ watch ---

function parseIssueRefs(raw) {
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const seen = new Set();
  const refs = [];
  for (const entry of values) {
    for (const part of String(entry).split(",")) {
      const ref = part.trim();
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      refs.push(ref);
    }
  }
  if (refs.length === 0) throw new BridgeError("--issue is required", EXIT_USAGE);
  return refs;
}

function summarizeWatchState(refs, states) {
  return refs.map((ref) => {
    const s = states.get(ref);
    return {
      issue: ref,
      stage: s.stage,
      round: s.round,
      max_total_rounds: s.maxTotalRounds,
      active_task_id: s.activeTaskId,
      blocked_reason: s.blockedReason,
      pending_decisions: s.pendingDecisions.length,
    };
  });
}

function serializeB2Decision(d) {
  return {
    id: d.id,
    title: d.title,
    context_summary: d.context_summary ?? null,
    options: list(d.options).map((o) => ({ id: o.id, label: o.label, recommended: Boolean(o.recommended) })),
  };
}

function validateWebhookUrl(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BridgeError("webhook URL must be a valid http:// or https:// URL", EXIT_USAGE);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeError("webhook URL must start with http:// or https://", EXIT_USAGE);
  }
  return trimmed;
}

// Pass title and message through argv into AppleScript's `on run argv` so
// untrusted issue reasons or titles are never interpolated into script source
// or parsed by a shell.
function sendMacosNotification(title, text) {
  if (process.platform !== "darwin") {
    warn("dock-bridge: --notify-macos is only supported on macOS; skipping notification");
    return Promise.resolve();
  }
  const script = "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run";
  const safeMessage = redact(text);
  const safeTitle = redact(title);
  return new Promise((resolve) => {
    execFile("osascript", ["-e", script, safeMessage, safeTitle], { timeout: MACOS_NOTIFY_TIMEOUT_MS }, (error) => {
      if (error) {
        const detail = error.code === "ENOENT" ? "osascript not found" : error.message || error.code;
        warn(`dock-bridge: macOS notification failed: ${detail}`);
      }
      resolve();
    });
  });
}

async function sendWebhookNotification(webhookUrl, payload) {
  const safePayload = redactValue({
    ...payload,
    msg_type: "text",
    content: { text: payload.text },
  });
  let response;
  try {
    response = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(safePayload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch (error) {
    warn(`dock-bridge: webhook notification failed (${error.cause?.code || error.name})`);
    return;
  }
  if (!response.ok) {
    warn(`dock-bridge: webhook notification failed (HTTP ${response.status})`);
  }
}

async function sendWatchNotifications({ notifyMacos, webhookUrl, event, title, summary, text, issues }) {
  const tasks = [];
  if (notifyMacos) {
    tasks.push(sendMacosNotification(title, summary));
  }
  if (webhookUrl) {
    tasks.push(
      sendWebhookNotification(webhookUrl, {
        event,
        title,
        text,
        summary,
        issues,
      }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

async function cmdWatch({ client, opts, env }) {
  const refs = parseIssueRefs(opts.issue);
  const intervalMs = positiveSeconds(opts.interval, "interval", DEFAULT_WATCH_INTERVAL_SECONDS) * 1000;
  const orphanGraceMs = positiveSeconds(opts["orphan-grace"], "orphan-grace", DEFAULT_ORPHAN_GRACE_SECONDS) * 1000;
  const timeoutMs = opts.timeout === undefined ? null : positiveSeconds(opts.timeout, "timeout", 0) * 1000;
  const notifyMacos = Boolean(opts["notify-macos"]);
  const webhookUrl = validateWebhookUrl(opts["webhook-url"] ?? env?.DOCK_WEBHOOK_URL);

  await ensureWorkspace(client);
  const states = new Map(
    refs.map((ref) => [
      ref,
      {
        stage: null,
        round: null,
        maxTotalRounds: 0,
        activeTaskId: null,
        blockedReason: null,
        pendingDecisions: [],
        orphanSince: null,
      },
    ]),
  );
  const events = [];
  const startedAt = Date.now();

  for (;;) {
    for (const ref of refs) {
      const payload = await client.get(`/api/issues/${enc(ref)}/relay`);
      const run = payload?.run ?? null;
      const decisions = list(payload?.decisions);
      const pendingDecisions = decisions.filter((d) => d.status === "pending");
      const pendingB2 = pendingDecisions.filter((d) => d.category === "b2");

      const stage = run ? String(run.stage || "unknown") : "none";
      const round = run ? (run.round ?? 0) : 0;
      const maxTotalRounds = run ? (run.max_total_rounds ?? 0) : 0;
      const activeTaskId = run ? (run.active_task_id ?? null) : null;
      const blockedReason = run ? (run.blocked_reason || run.last_summary || null) : null;

      const s = states.get(ref);
      const changed = s.stage !== stage || s.round !== round;
      s.stage = stage;
      s.round = round;
      s.maxTotalRounds = maxTotalRounds;
      s.activeTaskId = activeTaskId;
      s.blockedReason = blockedReason;
      s.pendingDecisions = pendingDecisions;

      if (changed) {
        const at = new Date().toISOString();
        events.push({
          at,
          issue: ref,
          stage,
          round,
          max_total_rounds: maxTotalRounds,
          active_task_id: activeTaskId,
          pending_decisions: pendingDecisions.length,
        });
        if (!opts.json) {
          const roundLabel = run ? `round ${round}/${maxTotalRounds}` : "no relay";
          const taskLabel = activeTaskId ? `  task=${shortId(activeTaskId)}` : "";
          const reasonLabel = blockedReason ? `  reason: ${blockedReason}` : "";
          print(`[${at}] ${ref}  ${stage}  ${roundLabel}${taskLabel}${reasonLabel}`);
        }
      }

      if (BLOCKED_OR_FAILED_STAGES.has(stage)) {
        const reasonText = blockedReason || "(no reason recorded)";
        const issuesSummary = summarizeWatchState(refs, states);
        if (opts.json) {
          printJson({
            ok: false,
            status: stage,
            issue: ref,
            blocked_reason: blockedReason,
            pending_b2: pendingB2.map(serializeB2Decision),
            issues: issuesSummary,
            events,
          });
        } else {
          print(`${ref} entered ${stage}: ${reasonText}`);
          for (const d of pendingB2) {
            print(`  B2 ${d.id}  ${d.title}`);
            if (d.context_summary) print(`     ${d.context_summary}`);
            const options = describeOptions(d);
            if (options) print(`     options: ${options}`);
          }
        }
        const summary = `${ref} entered ${stage}: ${reasonText}`;
        const textLines = [summary];
        for (const d of pendingB2) {
          textLines.push(`B2 ${d.id}: ${d.title}`);
        }
        await sendWatchNotifications({
          notifyMacos,
          webhookUrl,
          event: stage,
          title: `AgentRelayDock: ${ref} ${stage}`,
          summary,
          text: textLines.join("\n"),
          issues: issuesSummary,
        });
        throw new BridgeError(`${ref} stopped in ${stage}: ${reasonText}`, EXIT_FAILURE);
      }

      const now = Date.now();
      if (WORKING_RELAY_STAGES.has(stage) && !activeTaskId && pendingDecisions.length === 0) {
        if (s.orphanSince === null) {
          s.orphanSince = now;
        } else if (now - s.orphanSince >= orphanGraceMs) {
          const orphanSeconds = Math.round(((now - s.orphanSince) / 1000) * 10) / 10;
          const issuesSummary = summarizeWatchState(refs, states);
          if (opts.json) {
            printJson({
              ok: false,
              status: "orphaned",
              issue: ref,
              stage,
              round,
              orphan_seconds: orphanSeconds,
              issues: issuesSummary,
              events,
            });
          } else {
            print(`${ref} is orphaned in ${stage} (round ${round}/${maxTotalRounds}): no active task or pending decision for ${orphanSeconds}s`);
          }
          const summary = `${ref} orphaned in ${stage} round ${round}: no active task or pending decision for ${orphanSeconds}s`;
          await sendWatchNotifications({
            notifyMacos,
            webhookUrl,
            event: "orphaned",
            title: `AgentRelayDock: ${ref} orphaned`,
            summary,
            text: summary,
            issues: issuesSummary,
          });
          throw new BridgeError(
            `${ref} is orphaned in ${stage} round ${round}: no active task or pending decision for ${orphanSeconds}s`,
            EXIT_FAILURE,
          );
        }
      } else {
        s.orphanSince = null;
      }
    }

    if (refs.every((ref) => states.get(ref).stage === "approved")) {
      const issuesSummary = summarizeWatchState(refs, states);
      if (opts.json) {
        printJson({
          ok: true,
          status: "approved",
          issues: issuesSummary,
          events,
        });
      } else {
        print(`all watched issues approved: ${refs.join(", ")}`);
      }
      const summary = `all watched issues approved: ${refs.join(", ")}`;
      await sendWatchNotifications({
        notifyMacos,
        webhookUrl,
        event: "approved",
        title: "AgentRelayDock: relays approved",
        summary,
        text: summary,
        issues: issuesSummary,
      });
      return;
    }

    const elapsed = Date.now() - startedAt;
    if (timeoutMs !== null && elapsed >= timeoutMs) {
      if (opts.json) {
        printJson({
          ok: false,
          status: "timeout",
          issues: summarizeWatchState(refs, states),
          events,
        });
      }
      throw new BridgeError("timed out waiting for watched relays to approve", EXIT_NO_RESULT);
    }

    const sleepMs = timeoutMs === null ? intervalMs : Math.min(intervalMs, Math.max(timeoutMs - elapsed, 1));
    await sleep(sleepMs);
  }
}

// ----------------------------------------------------------------- digest ---

const DURATION_UNITS_MS = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseSinceDuration(raw) {
  const spec = (raw === undefined ? DEFAULT_DIGEST_SINCE : String(raw)).trim();
  const match = /^(\d+(?:\.\d+)?)([mhd])$/i.exec(spec);
  if (!match) {
    throw new BridgeError("--since must be a positive duration like 30m, 12h, or 2d", EXIT_USAGE);
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BridgeError("--since must be a positive duration like 30m, 12h, or 2d", EXIT_USAGE);
  }
  return { spec: `${match[1]}${unit}`, ms: amount * DURATION_UNITS_MS[unit] };
}

function relayTimestamp(relay) {
  return relay.updated_at || relay.delivery?.delivered_at || relay.created_at || null;
}

function formatCost(ticks) {
  return `$${((ticks ?? 0) / 1e10).toFixed(2)}`;
}

async function cmdDigest({ client, opts }) {
  const { spec: sinceSpec, ms: sinceMs } = parseSinceDuration(opts.since);
  const workspace = await ensureWorkspace(client);
  const [relaysPayload, metricsPayload] = await Promise.all([
    client.get(`/api/workspaces/${enc(workspace.id)}/relays`),
    client.get(`/api/workspaces/${enc(workspace.id)}/relays/metrics`),
  ]);
  const allRelays = list(relaysPayload?.relays);
  const metrics = metricsPayload?.metrics ?? {};

  const nowMs = Date.now();
  const cutoffMs = nowMs - sinceMs;
  const inWindow = allRelays.filter((r) => {
    const rawTs = relayTimestamp(r);
    if (!rawTs) return false;
    const ms = Date.parse(rawTs);
    return Number.isFinite(ms) && ms >= cutoffMs;
  });

  const approved = inWindow
    .filter((r) => r.stage === "approved")
    .map((r) => ({
      issue_identifier: r.issue_identifier,
      issue_title: r.issue_title,
      round: r.round ?? 0,
      max_total_rounds: r.max_total_rounds ?? 0,
      updated_at: relayTimestamp(r),
      delivery_status: r.delivery?.status ?? null,
      commit_sha: r.delivery?.commit_sha ?? null,
      branch: r.delivery?.branch ?? null,
    }));

  const pendingB2 = inWindow
    .filter((r) => (r.pending_b2_count ?? 0) > 0 || r.stage === "b2_blocked" || Boolean(r.pending_b2_decision))
    .map((r) => ({
      issue_identifier: r.issue_identifier,
      issue_title: r.issue_title,
      stage: r.stage,
      round: r.round ?? 0,
      max_total_rounds: r.max_total_rounds ?? 0,
      updated_at: relayTimestamp(r),
      blocked_reason: r.blocked_reason ?? null,
      decision_id: r.pending_b2_decision?.id ?? null,
      decision_title: r.pending_b2_decision?.title ?? null,
      options: list(r.pending_b2_decision?.options).map((o) => ({
        id: o.id,
        label: o.label,
        recommended: Boolean(o.recommended),
      })),
    }));

  const pendingDeliveries = inWindow
    .filter((r) => r.delivery?.status === "pending_review")
    .map((r) => ({
      issue_identifier: r.issue_identifier,
      issue_title: r.issue_title,
      round: r.round ?? 0,
      updated_at: relayTimestamp(r),
      commit_sha: r.delivery?.commit_sha ?? null,
      branch: r.delivery?.branch ?? null,
      test_summary: r.delivery?.test_summary ?? null,
    }));

  const alerts = inWindow
    .filter((r) => r.stage === "failed" || r.stage === "paused")
    .map((r) => ({
      issue_identifier: r.issue_identifier,
      issue_title: r.issue_title,
      stage: r.stage,
      round: r.round ?? 0,
      max_total_rounds: r.max_total_rounds ?? 0,
      updated_at: relayTimestamp(r),
      blocked_reason: r.blocked_reason || r.last_summary || null,
    }));

  const summary = {
    total_in_window: inWindow.length,
    approved_count: approved.length,
    pending_b2_count: pendingB2.length,
    pending_delivery_count: pendingDeliveries.length,
    alert_count: alerts.length,
    failed_count: alerts.filter((a) => a.stage === "failed").length,
    paused_count: alerts.filter((a) => a.stage === "paused").length,
  };

  const avgCostUsdTicks =
    summary.approved_count > 0 ? (metrics.total_cost_usd_ticks ?? 0) / summary.approved_count : null;

  const windowStart = new Date(cutoffMs).toISOString();
  const windowEnd = new Date(nowMs).toISOString();

  if (opts.json) {
    printJson({
      since: sinceSpec,
      since_ms: sinceMs,
      window_start: windowStart,
      window_end: windowEnd,
      summary,
      avg_cost_usd_ticks: avgCostUsdTicks,
      approved,
      pending_b2: pendingB2,
      pending_deliveries: pendingDeliveries,
      alerts,
      metrics,
    });
    return;
  }

  print(`# Relay Digest (last ${sinceSpec})`);
  print(`Window: ${windowStart} -> ${windowEnd}`);
  print(
    `Summary: ${summary.approved_count} approved · ${summary.pending_b2_count} pending B2 · ${summary.pending_delivery_count} pending delivery · ${summary.alert_count} alert (${summary.failed_count} failed, ${summary.paused_count} paused)`,
  );

  print("");
  print(`## Pending B2 (${pendingB2.length})`);
  if (pendingB2.length === 0) {
    print("- none");
  } else {
    for (const item of pendingB2) {
      const b2Tag = item.decision_id ? `  B2 ${item.decision_id} ${item.decision_title || ""}`.trimEnd() : "";
      print(`- ${item.issue_identifier}  round ${item.round}/${item.max_total_rounds}  ${item.issue_title}${b2Tag}`);
      const optsText = describeOptions(item);
      if (optsText) print(`  options: ${optsText}`);
    }
  }

  print("");
  print(`## Alerts: Failed / Paused (${alerts.length})`);
  if (alerts.length === 0) {
    print("- none");
  } else {
    for (const item of alerts) {
      const reason = item.blocked_reason ? `  ${item.blocked_reason}` : "";
      print(`- ${item.issue_identifier}  ${item.stage}  round ${item.round}/${item.max_total_rounds}${reason}`);
    }
  }

  print("");
  print(`## Pending Delivery (${pendingDeliveries.length})`);
  if (pendingDeliveries.length === 0) {
    print("- none");
  } else {
    for (const item of pendingDeliveries) {
      const branch = item.branch ? `  branch ${item.branch}` : "";
      const commit = item.commit_sha ? `  commit ${shortId(item.commit_sha)}` : "";
      print(`- ${item.issue_identifier}  round ${item.round}${branch}${commit}  ${item.issue_title}`);
    }
  }

  print("");
  print(`## Approved (${approved.length})`);
  if (approved.length === 0) {
    print("- none");
  } else {
    for (const item of approved) {
      const delivery = item.delivery_status ? `  [${item.delivery_status}]` : "";
      print(`- ${item.issue_identifier}  round ${item.round}/${item.max_total_rounds}${delivery}  ${item.issue_title}`);
    }
  }

  print("");
  print("## Workspace Totals (cost & tokens)");
  print(`- Cost: ${formatCost(metrics.total_cost_usd_ticks)} · Duration: ${describeDuration(metrics.total_duration_seconds ?? 0)}`);
  print(`- Avg cost/approved run: ${avgCostUsdTicks !== null ? formatCost(avgCostUsdTicks) : "—"}`);
  print(
    `- Tokens: in ${metrics.total_input_tokens ?? 0} / out ${metrics.total_output_tokens ?? 0} · cache read ${metrics.total_cache_read_tokens ?? 0} / write ${metrics.total_cache_write_tokens ?? 0}`,
  );
  print(
    `- Runs: ${metrics.total_runs ?? 0} total (${metrics.active_runs ?? 0} active, ${metrics.approved_runs ?? 0} approved, ${metrics.failed_runs ?? 0} failed)`,
  );
}

// ---------------------------------------------------------- release-notes ---

function parseReleaseNoteOption(raw, allowed, name, fallback) {
  const value = (raw === undefined ? fallback : String(raw)).trim().toLowerCase();
  if (!allowed.has(value)) {
    throw new BridgeError(`--${name} must be one of ${[...allowed].join(", ")}`, EXIT_USAGE);
  }
  return value;
}

function normalizeReleaseNoteEntry(relay) {
  const delivery = relay?.delivery && typeof relay.delivery === "object" ? relay.delivery : null;
  const commitSha = typeof delivery?.commit_sha === "string" ? delivery.commit_sha.trim() : "";
  const branch = typeof delivery?.branch === "string" ? delivery.branch.trim() : "";
  const diffStat = typeof delivery?.diff_stat === "string" ? delivery.diff_stat.trim() : "";
  const testSummary = typeof delivery?.test_summary === "string" ? delivery.test_summary.trim() : "";
  const dirtyFiles = list(delivery?.dirty_files).map((file) => String(file));
  const summary = String(relay?.last_summary || delivery?.note || "").trim();
  const deliveryStatus = typeof delivery?.status === "string" ? delivery.status : null;
  return redactValue({
    issue_identifier: relay?.issue_identifier || shortId(relay?.issue_id || relay?.id),
    issue_title: relay?.issue_title || "",
    round: relay?.round ?? 0,
    max_total_rounds: relay?.max_total_rounds ?? 0,
    updated_at: relayTimestamp(relay),
    delivery_status: deliveryStatus,
    commit_sha: commitSha || null,
    short_sha: commitSha ? shortId(commitSha) : null,
    branch: branch || null,
    summary: summary || null,
    diff_stat: diffStat || null,
    test_summary: testSummary || null,
    dirty_files: dirtyFiles,
    has_delivery_card: Boolean(delivery),
  });
}

function diffStatSummaryLine(diffStat) {
  if (!diffStat) return null;
  const lines = diffStat
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  return lines[lines.length - 1];
}

function deliveryStatusLabel(status, isZh) {
  if (status === "delivered") return isZh ? "已签收" : "delivered";
  if (status === "pending_review") return isZh ? "待签收" : "pending_review";
  if (status === "dismissed") return isZh ? "已忽略" : "dismissed";
  return isZh ? "无交付卡" : "no delivery card";
}

const RELEASE_NOTE_ZERO_FAILURE_RE = /\b0\s+(?:fail(?:ed|ures?|s)?|errors?)\b/gi;
const RELEASE_NOTE_FAILURE_MARKER_RE = /\b(?:fail|failed|failure|errors?|env_blocked)\b|失败|未通过/i;

function collapseNoteText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function isMrTestSummaryPassing(testSummary) {
  const collapsed = collapseNoteText(testSummary);
  if (!collapsed) return false;
  const cleaned = collapsed.replace(RELEASE_NOTE_ZERO_FAILURE_RE, "");
  return !RELEASE_NOTE_FAILURE_MARKER_RE.test(cleaned);
}

function renderMrReleaseNotes({ items, windowStart, windowEnd, isZh }) {
  const lines = [
    isZh
      ? "### MR 描述（Why / What & How / Impact / Verification）"
      : "### MR Description (Why / What & How / Impact / Verification)",
    isZh
      ? `统计窗口：${windowStart} -> ${windowEnd} · 已通过交付：${items.length}`
      : `Window: ${windowStart} -> ${windowEnd} · Approved deliveries: ${items.length}`,
  ];

  if (items.length === 0) {
    lines.push(
      isZh
        ? "- **Why**：窗口内暂无已通过的接力交付，暂无可描述的变更背景。"
        : "- **Why**: No approved relay deliveries in this window, so there is no change background to describe yet.",
      isZh
        ? "- **What & How**：窗口内暂无已通过的接力交付。"
        : "- **What & How**: No approved relay deliveries in this window.",
      isZh
        ? "- **Impact**：窗口内暂无已通过的接力交付，无涉及分支与变更统计。"
        : "- **Impact**: No approved relay deliveries in this window; no branches or diff stats to report.",
      isZh ? "- **Verification**：" : "- **Verification**:",
      isZh
        ? "  - [ ] 窗口内暂无待验证的交付"
        : "  - [ ] No deliveries to verify in this window",
    );
    return redact(lines.join("\n"));
  }

  const branches = [...new Set(items.map((item) => item.branch).filter(Boolean))];
  const dirtyItems = items.filter((item) => item.dirty_files.length > 0);
  const totalDirty = items.reduce((sum, item) => sum + item.dirty_files.length, 0);
  const firstPass = items.filter((item) => item.round <= 1).length;
  const reworked = items.length - firstPass;
  const avgRounds = (
    items.reduce((sum, item) => sum + (Number(item.round) || 0), 0) / items.length
  )
    .toFixed(1)
    .replace(/\.0$/, "");
  const issueRefs = items
    .map((item) =>
      isZh
        ? `**${item.issue_identifier}**（${collapseNoteText(item.issue_title)}）`
        : `**${item.issue_identifier}** (${collapseNoteText(item.issue_title)})`,
    )
    .join(isZh ? "、" : ", ");

  lines.push(
    isZh
      ? `- **Why**：本批交付涵盖 ${issueRefs}；请补充业务背景、触发原因与目标；若为生产 cherry-pick，注明来源（如 \`Cherry-pick from <short_sha> / test MR !<id>\`）。`
      : `- **Why**: This batch delivers ${issueRefs}; replace with the business background, trigger, and goal; for a production cherry-pick, note the source (e.g. \`Cherry-pick from <short_sha> / test MR !<id>\`).`,
  );

  lines.push(isZh ? "- **What & How**：" : "- **What & How**:");
  for (const item of items) {
    const parts = [
      `**${item.issue_identifier}** ${collapseNoteText(item.issue_title)} (R${item.round}/${item.max_total_rounds})`,
      item.short_sha ? `\`${item.short_sha}\`` : isZh ? "无提交" : "no-commit",
    ];
    if (item.branch) parts.push(`\`${item.branch}\``);
    lines.push(`  - ${parts.join(" · ")}`);
    if (item.summary) {
      lines.push(
        isZh
          ? `    - 摘要：${collapseNoteText(item.summary)}`
          : `    - Summary: ${collapseNoteText(item.summary)}`,
      );
    }
    const statLine = diffStatSummaryLine(item.diff_stat);
    if (statLine) {
      lines.push(isZh ? `    - 变更统计：${statLine}` : `    - Diff stat: ${statLine}`);
    }
  }

  lines.push(isZh ? "- **Impact**：" : "- **Impact**:");
  lines.push(
    isZh
      ? `  - 涉及分支：${branches.length ? branches.map((b) => `\`${b}\``).join("、") : "—"}`
      : `  - Branches: ${branches.length ? branches.map((b) => `\`${b}\``).join(", ") : "—"}`,
  );
  lines.push(
    isZh
      ? `  - 轮次统计：共 ${items.length} 单 · 首轮通过 ${firstPass} · 返工 (R>1) ${reworked} · 平均 ${avgRounds} 轮`
      : `  - Round stats: ${items.length} approved · ${firstPass} first-pass · ${reworked} reworked (R>1) · avg ${avgRounds} rounds`,
  );
  for (const item of items) {
    const statLine = diffStatSummaryLine(item.diff_stat);
    lines.push(
      isZh
        ? `  - **${item.issue_identifier}** 变更统计：${statLine || "无变更统计"}`
        : `  - **${item.issue_identifier}** Diff stat: ${statLine || "no diff stat"}`,
    );
  }
  if (totalDirty > 0) {
    const dirtyDetail = dirtyItems
      .map((item) =>
        isZh
          ? `**${item.issue_identifier}**（${item.dirty_files.length} 项：${item.dirty_files.join(", ")}）`
          : `**${item.issue_identifier}** (${item.dirty_files.length} file(s): ${item.dirty_files.join(", ")})`,
      )
      .join(isZh ? "；" : "; ");
    lines.push(
      isZh
        ? `  - 未提交文件警告：共 ${totalDirty} 项未提交（${dirtyDetail}），合并前请清理。`
        : `  - Uncommitted files warning: ${totalDirty} uncommitted file(s) (${dirtyDetail}); clean before merge.`,
    );
  } else {
    lines.push(
      isZh
        ? "  - 可按需补充配置 / DB 迁移 / 接口兼容性与测试关注点。"
        : "  - Add config / DB migration / API compatibility notes and test focus points as needed.",
    );
  }

  lines.push(isZh ? "- **Verification**：" : "- **Verification**:");
  for (const item of items) {
    const testNote = collapseNoteText(item.test_summary);
    if (!testNote) {
      lines.push(
        isZh
          ? `  - [ ] **${item.issue_identifier}** — 未上报测试摘要`
          : `  - [ ] **${item.issue_identifier}** — No test summary reported`,
      );
    } else {
      lines.push(
        `  - [${isMrTestSummaryPassing(testNote) ? "x" : " "}] **${item.issue_identifier}** — ${testNote}`,
      );
    }
  }
  lines.push(
    totalDirty > 0
      ? isZh
        ? `  - [ ] 工作区存在未提交文件（共 ${totalDirty} 项），合并前请清理`
        : `  - [ ] Uncommitted files remaining (${totalDirty}); clean before merge`
      : isZh
        ? "  - [x] 工作区干净（无未提交文件）"
        : "  - [x] Clean working tree (no uncommitted files)",
  );
  for (const item of items) {
    const signedOff = item.delivery_status === "delivered";
    lines.push(
      isZh
        ? `  - [${signedOff ? "x" : " "}] **${item.issue_identifier}** ${
            signedOff
              ? "交付卡已人工签收"
              : `交付状态：${deliveryStatusLabel(item.delivery_status, true)}`
          }`
        : `  - [${signedOff ? "x" : " "}] **${item.issue_identifier}** ${
            signedOff
              ? "Delivery signed off"
              : `Delivery status: ${deliveryStatusLabel(item.delivery_status, false)}`
          }`,
    );
  }

  return redact(lines.join("\n"));
}

function renderReleaseNotes({ items, since, windowStart, windowEnd, lang = "zh", format = "changelog" }) {
  const isZh = lang === "zh";
  if (format === "mr") {
    return renderMrReleaseNotes({ items, windowStart, windowEnd, isZh });
  }
  const isPr = format === "pr";
  const lines = [];

  if (isPr) {
    lines.push(isZh ? `## 变更说明（近 ${since}）` : `## Release Summary (last ${since})`);
  } else {
    lines.push(isZh ? `# Changelog（近 ${since}）` : `# Changelog (last ${since})`);
  }
  lines.push(isZh ? `统计窗口：${windowStart} -> ${windowEnd}` : `Window: ${windowStart} -> ${windowEnd}`);
  lines.push("");

  if (items.length === 0) {
    lines.push(isZh ? "### 改动摘要" : "### Changes");
    lines.push(isZh ? "- 窗口内无已通过的接力交付。" : "- No approved relay deliveries in this window.");
    lines.push("");
    lines.push(isZh ? "### 验证清单" : "### Verification Checklist");
    lines.push(isZh ? "- [ ] 无待验证交付项" : "- [ ] No deliveries to verify");
    return redact(lines.join("\n"));
  }

  lines.push(isZh ? `### 改动摘要（${items.length} 项）` : `### Changes (${items.length})`);
  for (const item of items) {
    const shaText = item.short_sha
      ? item.commit_sha && item.commit_sha !== item.short_sha
        ? `\`${item.short_sha}\` (\`${item.commit_sha}\`)`
        : `\`${item.short_sha}\``
      : isZh
        ? "无提交"
        : "no commit";
    const branchText = item.branch ? `\`${item.branch}\`` : "—";
    const statusText = deliveryStatusLabel(item.delivery_status, isZh);
    lines.push(
      `- **${item.issue_identifier}** ${item.issue_title} (R${item.round}/${item.max_total_rounds}) · ${shaText} · ${branchText} · ${statusText}`,
    );
    if (item.summary) {
      lines.push(isZh ? `  - 摘要：${item.summary}` : `  - Summary: ${item.summary}`);
    }
    const statLine = diffStatSummaryLine(item.diff_stat);
    if (statLine) {
      lines.push(isZh ? `  - 变更统计：${statLine}` : `  - Diff stat: ${statLine}`);
    }
    if (item.dirty_files.length > 0) {
      lines.push(
        isZh
          ? `  - 未提交文件（${item.dirty_files.length}）：${item.dirty_files.join(", ")}`
          : `  - Uncommitted files (${item.dirty_files.length}): ${item.dirty_files.join(", ")}`,
      );
    }
  }

  lines.push("");
  lines.push(isZh ? "### 验证清单" : "### Verification Checklist");
  for (const item of items) {
    const testPassed = Boolean(item.test_summary);
    const cleanTree = item.dirty_files.length === 0;
    const signedOff = item.delivery_status === "delivered";
    const testNote = item.test_summary
      ? item.test_summary.replace(/\s+/g, " ").trim()
      : isZh
        ? "未上报测试摘要"
        : "no test summary reported";
    if (isPr) {
      lines.push(`- [${testPassed ? "x" : " "}] **${item.issue_identifier}** ${isZh ? "测试" : "Tests"}: ${testNote}`);
      lines.push(
        `- [${cleanTree ? "x" : " "}] **${item.issue_identifier}** ${
          cleanTree
            ? isZh
              ? "工作区干净（无未提交文件）"
              : "Clean working tree (no uncommitted files)"
            : isZh
              ? `存在 ${item.dirty_files.length} 个未提交文件`
              : `${item.dirty_files.length} uncommitted file(s)`
        }`,
      );
      lines.push(
        `- [${signedOff ? "x" : " "}] **${item.issue_identifier}** ${
          signedOff
            ? isZh
              ? "交付卡已人工签收"
              : "Delivery signed off"
            : isZh
              ? `交付状态：${deliveryStatusLabel(item.delivery_status, true)}`
              : `Delivery status: ${deliveryStatusLabel(item.delivery_status, false)}`
        }`,
      );
    } else {
      const cleanLabel = cleanTree
        ? isZh
          ? "工作区干净"
          : "clean tree"
        : isZh
          ? `${item.dirty_files.length} 个未提交文件`
          : `${item.dirty_files.length} dirty`;
      lines.push(`- [${testPassed && cleanTree ? "x" : " "}] **${item.issue_identifier}** ${testNote} (${cleanLabel})`);
    }
  }

  if (isPr) {
    const branches = [...new Set(items.map((item) => item.branch).filter(Boolean))];
    const shas = [...new Set(items.map((item) => item.short_sha).filter(Boolean))];
    lines.push("");
    lines.push(isZh ? "### 提交与分支" : "### Commits & Branches");
    lines.push(isZh ? `- 分支：${branches.length ? branches.map((b) => `\`${b}\``).join(", ") : "—"}` : `- Branches: ${branches.length ? branches.map((b) => `\`${b}\``).join(", ") : "—"}`);
    lines.push(isZh ? `- 提交：${shas.length ? shas.map((s) => `\`${s}\``).join(", ") : "—"}` : `- Commits: ${shas.length ? shas.map((s) => `\`${s}\``).join(", ") : "—"}`);
  }

  return redact(lines.join("\n"));
}

async function cmdReleaseNotes({ client, opts }) {
  const { spec: sinceSpec, ms: sinceMs } = parseSinceDuration(opts.since);
  const lang = parseReleaseNoteOption(opts.lang, RELEASE_NOTE_LANGS, "lang", "zh");
  const format = parseReleaseNoteOption(opts.format, RELEASE_NOTE_FORMATS, "format", "changelog");

  const workspace = await ensureWorkspace(client);
  const relaysPayload = await client.get(`/api/workspaces/${enc(workspace.id)}/relays`);
  const allRelays = list(relaysPayload?.relays);

  const nowMs = Date.now();
  const cutoffMs = nowMs - sinceMs;
  const approvedInWindow = allRelays
    .filter((r) => {
      if (r.stage !== "approved") return false;
      const rawTs = relayTimestamp(r);
      if (!rawTs) return false;
      const ms = Date.parse(rawTs);
      return Number.isFinite(ms) && ms >= cutoffMs;
    })
    .sort((a, b) => {
      const tb = Date.parse(relayTimestamp(b) || "") || 0;
      const ta = Date.parse(relayTimestamp(a) || "") || 0;
      if (tb !== ta) return tb - ta;
      return String(a.issue_identifier || "").localeCompare(String(b.issue_identifier || ""), undefined, {
        numeric: true,
        sensitivity: "base",
      });
    });

  const items = approvedInWindow.map(normalizeReleaseNoteEntry);
  const windowStart = new Date(cutoffMs).toISOString();
  const windowEnd = new Date(nowMs).toISOString();
  const markdown = renderReleaseNotes({
    items,
    since: sinceSpec,
    windowStart,
    windowEnd,
    lang,
    format,
  });

  if (opts.json) {
    printJson({
      since: sinceSpec,
      since_ms: sinceMs,
      lang,
      format,
      window_start: windowStart,
      window_end: windowEnd,
      count: items.length,
      items,
      markdown,
    });
    return;
  }
  print(markdown);
}

// ---------------------------------------------------------------- metrics ---

const percent = (part, total) => (total > 0 ? `${Math.round((part / total) * 100)}%` : "—");

function describeDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

async function cmdMetrics({ client, opts }) {
  const workspace = await ensureWorkspace(client);
  const metrics = (await client.get(`/api/workspaces/${enc(workspace.id)}/relays/metrics`))?.metrics ?? {};

  if (opts.json) {
    printJson({ metrics });
    return;
  }
  print(
    `runs ${metrics.total_runs ?? 0} (${metrics.active_runs ?? 0} active, ${metrics.approved_runs ?? 0} approved, ${metrics.failed_runs ?? 0} failed)`,
  );
  print(
    `B2 ${metrics.b2_pending ?? 0} pending of ${metrics.b2_total ?? 0} · B1 overridden ${metrics.b1_overridden ?? 0}/${metrics.b1_total ?? 0}`,
  );
  print(
    `first pass ${percent(metrics.first_pass_approved_runs ?? 0, metrics.approved_runs ?? 0)} · R9 rescue ${percent(metrics.round_nine_rescue_runs ?? 0, metrics.approved_runs ?? 0)} · avg approved rounds ${metrics.avg_approved_rounds ?? 0}`,
  );
  print(
    `submissions ${metrics.structured_submissions ?? 0} (reviewing ${metrics.structured_submissions_reviewing ?? 0}, b1_pending ${metrics.structured_submissions_b1_pending ?? 0}, full_testing ${metrics.structured_submissions_full_testing ?? 0})`,
  );
  print(
    `tasks ${metrics.completed_relay_tasks ?? 0}/${metrics.total_relay_tasks ?? 0} completed · duration ${describeDuration(metrics.total_duration_seconds ?? 0)}`,
  );
  print(
    `tokens in ${metrics.total_input_tokens ?? 0} / out ${metrics.total_output_tokens ?? 0} · cache read ${metrics.total_cache_read_tokens ?? 0} / write ${metrics.total_cache_write_tokens ?? 0} · cost $${((metrics.total_cost_usd_ticks ?? 0) / 1e10).toFixed(2)}`,
  );
}

// ------------------------------------------------------------- resolve-b2 ---

async function cmdResolveB2({ client, opts }) {
  const issue = requireOpt(opts, "issue");
  const decisionId = requireOpt(opts, "decision");
  const choice = requireOpt(opts, "choice");

  await ensureWorkspace(client);
  const relay = await client.get(`/api/issues/${enc(issue)}/relay`);
  const decision = list(relay?.decisions).find((d) => d.id === decisionId);
  if (!decision) throw new BridgeError(`decision ${decisionId} does not belong to the relay on ${issue}`);
  if (decision.category !== "b2") throw new BridgeError(`decision ${decisionId} is a ${decision.category} decision; only B2 red lines are resolved here`);
  if (decision.status !== "pending") throw new BridgeError(`decision ${decisionId} is already ${decision.status}`);

  const optionIds = list(decision.options).map((o) => o.id);
  const acceptsAsIs = ACCEPT_AS_IS_CHOICES.includes(choice);
  if (!acceptsAsIs && optionIds.length > 0 && !optionIds.includes(choice)) {
    throw new BridgeError(`'${choice}' is not an option of this decision; use one of ${optionIds.join(", ")} or ${ACCEPT_AS_IS_CHOICES[0]}`, EXIT_USAGE);
  }

  const payload = acceptsAsIs ? { accept_approved: true } : { chosen_option: choice };
  if (opts.instruction) payload.resolution_note = opts.instruction;
  const resolved = await client.post(`/api/issues/${enc(issue)}/relay/decisions/${enc(decisionId)}/resolve`, payload);

  const run = resolved?.run;
  if (opts.json) printJson({ resolved: true, decision_id: decisionId, choice, stage: run?.stage ?? null, round: run?.round ?? null });
  else print(`resolved ${decisionId} with ${choice}${run?.stage ? `; relay is now ${run.stage}, round ${run.round}` : ""}`);
}

// ------------------------------------------------------------ ssh-runtime ---

function validateSshHost(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new BridgeError("--host is required", EXIT_USAGE);
  }
  const host = raw.trim();
  // Reject leading '-' to block ssh option injection (e.g. -oProxyCommand=...),
  // and reject '.' / '..' so the host maps safely to a direct child directory.
  if (raw !== host || host.startsWith("-") || host === "." || host === ".." || !SSH_HOST_RE.test(host)) {
    throw new BridgeError(
      `invalid --host '${raw}'; expected [A-Za-z0-9._@-]+ without leading '-', '.', '..', or whitespace`,
      EXIT_USAGE,
    );
  }
  return host;
}

function validatePort(raw, name = "port") {
  if (raw === undefined) return DEFAULT_SSH_RUNTIME_PORT;
  const text = String(raw);
  if (!/^[0-9]+$/.test(text)) {
    throw new BridgeError(`--${name} must be an integer between 1 and 65535`, EXIT_USAGE);
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new BridgeError(`--${name} must be an integer between 1 and 65535`, EXIT_USAGE);
  }
  return value;
}

function resolveSshPlatform(raw) {
  if (raw === undefined) return process.platform === "darwin" ? "darwin" : "linux";
  if (typeof raw !== "string" || !SSH_RUNTIME_PLATFORMS.has(raw)) {
    throw new BridgeError(`invalid --platform '${raw}'; expected darwin or linux`, EXIT_USAGE);
  }
  return raw;
}

function resolveSshRuntimeHome(opts, env) {
  const override = opts["runtime-home"];
  if (override !== undefined) {
    if (typeof override !== "string" || override.trim() === "") {
      throw new BridgeError("--runtime-home must not be empty", EXIT_USAGE);
    }
    return resolve(override.trim());
  }
  return resolve(runtimeHome(env));
}

function sshRuntimeHostDir(rootDir, host) {
  const safeHost = validateSshHost(host);
  const resolvedRoot = resolve(rootDir);
  const targetDir = resolve(resolvedRoot, safeHost);
  if (dirname(targetDir) !== resolvedRoot || basename(targetDir) !== safeHost) {
    throw new BridgeError(`refusing unsafe ssh-runtime target path for host '${safeHost}'`, EXIT_USAGE);
  }
  return { safeHost, targetDir };
}

function buildSshTunnelArgs({ host, localPort, remotePort }) {
  return [
    "-NT",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "TCPKeepAlive=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-R",
    `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`,
    host,
  ];
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderLaunchAgentPlist({ label, sshArgs, logDir }) {
  const args = ["/usr/bin/ssh", ...sshArgs];
  const programArgsXml = args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${escapeXml(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    programArgsXml,
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>5</integer>`,
  ];
  if (logDir) {
    lines.push(
      `  <key>StandardOutPath</key>`,
      `  <string>${escapeXml(join(logDir, "tunnel.out.log"))}</string>`,
      `  <key>StandardErrorPath</key>`,
      `  <string>${escapeXml(join(logDir, "tunnel.err.log"))}</string>`,
    );
  }
  lines.push(`</dict>`, `</plist>`, "");
  return lines.join("\n");
}

function renderSystemdUnit({ host, sshArgs }) {
  const execStart = ["/usr/bin/ssh", ...sshArgs].join(" ");
  return [
    "[Unit]",
    `Description=AgentRelayDock SSH reverse tunnel for ${host}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    'Environment="AUTOSSH_GATETIME=0"',
    `ExecStart=${execStart}`,
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function renderManageScript({ host, localPort, remotePort, platform, label, serviceFile }) {
  return `#!/usr/bin/env bash
set -euo pipefail

HOST='${host}'
LOCAL_PORT='${localPort}'
REMOTE_PORT='${remotePort}'
PLATFORM='${platform}'
SERVICE_LABEL='${label}'
SERVICE_FILE='${serviceFile}'
REMOTE_UNIT="\${REMOTE_UNIT:-agentrelaydock-daemon.service}"
REMOTE_STATE_DIR="\${REMOTE_STATE_DIR:-}"
REMOTE_DAEMON_CMD="\${REMOTE_DAEMON_CMD:-multica daemon start}"
REMOTE_DAEMON_LOG="\${REMOTE_DAEMON_LOG:-}"
REMOTE_DAEMON_PID="\${REMOTE_DAEMON_PID:-}"

ssh_retry() {
  local remote_script="$1"
  shift
  local quoted_args=()
  local arg
  for arg in "$@"; do
    quoted_args+=("\$(printf '%q' "$arg")")
  done
  local max_attempts=5
  local attempt=1
  while true; do
    # Replay the buffered script on a fresh pipe per attempt; bash 5.1+ backs
    # small heredocs with pipes, so retrying a raw heredoc would feed EOF.
    if printf '%s' "$remote_script" | ssh \\
      -o ConnectTimeout=10 \\
      -o BatchMode=yes \\
      -o ControlMaster=no \\
      -o ControlPath=none \\
      -o ControlPersist=no \\
      -- "$HOST" bash -s -- \${quoted_args[@]+"\${quoted_args[@]}"}; then
      return 0
    fi
    if [[ "$attempt" -ge "$max_attempts" ]]; then
      echo "ssh_retry: command failed after \${max_attempts} attempts" >&2
      return 1
    fi
    sleep "$attempt"
    attempt=$((attempt + 1))
  done
}

local_status() {
  if [[ "$PLATFORM" == "darwin" ]]; then
    if command -v launchctl >/dev/null 2>&1; then
      launchctl print "gui/\$(id -u)/\$SERVICE_LABEL" 2>/dev/null || echo "launchd service not loaded: \$SERVICE_LABEL"
    else
      echo "launchctl unavailable"
    fi
  else
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user status "\$SERVICE_FILE" --no-pager || true
    else
      echo "systemctl unavailable"
    fi
  fi
}

cmd_status() {
  echo "=== local tunnel (\$PLATFORM: \$SERVICE_LABEL) ==="
  local_status
  echo "=== remote runtime (\$HOST) ==="
  local script
  IFS= read -r -d '' script <<'EOF' || true
set -euo pipefail
unit="$1"
state_dir="\${2:-\$HOME/.local/share/agentrelaydock/ssh-runtime-remote}"
pid_file="\${3:-\$state_dir/daemon.pid}"
# show-environment probes the user bus even when the manager state is degraded.
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  echo "mode=systemd-user"
  systemctl --user status "$unit" --no-pager || true
else
  echo "mode=container-fallback"
  if [[ -f "$pid_file" ]]; then
    pid="$(cat "$pid_file")"
    if kill -0 "$pid" 2>/dev/null; then
      echo "running pid=$pid"
    else
      echo "stale pid=$pid"
    fi
  else
    echo "stopped (no pid file)"
  fi
fi
EOF
  ssh_retry "$script" "\$REMOTE_UNIT" "\$REMOTE_STATE_DIR" "\$REMOTE_DAEMON_PID"
}

cmd_verify() {
  echo "Verifying remote loopback forward 127.0.0.1:\${REMOTE_PORT} -> local 127.0.0.1:\${LOCAL_PORT} on \${HOST}..."
  local script
  IFS= read -r -d '' script <<'EOF' || true
set -euo pipefail
port="$1"
if command -v curl >/dev/null 2>&1; then
  curl -fsS --max-time 5 "http://127.0.0.1:\${port}/health" >/dev/null
  echo "ok (curl /health on 127.0.0.1:\${port})"
elif command -v python3 >/dev/null 2>&1; then
  python3 -c 'import sys, urllib.request; urllib.request.urlopen("http://127.0.0.1:" + sys.argv[1] + "/health", timeout=5).read()' "$port" >/dev/null
  echo "ok (python3 /health on 127.0.0.1:\${port})"
else
  echo "neither curl nor python3 available on remote host" >&2
  exit 1
fi
EOF
  ssh_retry "$script" "\$REMOTE_PORT"
}

cmd_start_remote() {
  local script
  IFS= read -r -d '' script <<'EOF' || true
set -euo pipefail
unit="$1"
state_dir="\${2:-\$HOME/.local/share/agentrelaydock/ssh-runtime-remote}"
daemon_cmd="$3"
log_file="\${4:-\$state_dir/daemon.log}"
pid_file="\${5:-\$state_dir/daemon.pid}"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user enable --now "$unit"
  echo "started via systemd --user: $unit"
else
  mkdir -p "$state_dir"
  if [[ -f "$pid_file" ]]; then
    old_pid="$(cat "$pid_file")"
    if kill -0 "$old_pid" 2>/dev/null; then
      echo "already running pid=$old_pid"
      exit 0
    fi
  fi
  setsid sh -c "$daemon_cmd" </dev/null >"$log_file" 2>&1 &
  echo $! >"$pid_file"
  echo "started via setsid fallback pid=$(cat "$pid_file") log=$log_file"
fi
EOF
  ssh_retry "$script" "\$REMOTE_UNIT" "\$REMOTE_STATE_DIR" "\$REMOTE_DAEMON_CMD" "\$REMOTE_DAEMON_LOG" "\$REMOTE_DAEMON_PID"
}

cmd_stop_remote() {
  local script
  IFS= read -r -d '' script <<'EOF' || true
set -euo pipefail
unit="$1"
state_dir="\${2:-\$HOME/.local/share/agentrelaydock/ssh-runtime-remote}"
pid_file="\${3:-\$state_dir/daemon.pid}"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user stop "$unit" || true
  echo "stopped via systemd --user: $unit"
else
  if [[ -f "$pid_file" ]]; then
    pid="$(cat "$pid_file")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" || true
      echo "stopped pid=$pid"
    else
      echo "not running (stale pid=$pid)"
    fi
    rm -f "$pid_file"
  else
    echo "already stopped (no pid file)"
  fi
fi
EOF
  ssh_retry "$script" "\$REMOTE_UNIT" "\$REMOTE_STATE_DIR" "\$REMOTE_DAEMON_PID"
}

case "\${1:-}" in
  status) cmd_status ;;
  verify) cmd_verify ;;
  start-remote) cmd_start_remote ;;
  stop-remote) cmd_stop_remote ;;
  *)
    echo "Usage: \$0 {status|verify|start-remote|stop-remote}" >&2
    exit 2
    ;;
esac
`;
}

function renderSshRuntimeArtifacts({
  host,
  localPort = DEFAULT_SSH_RUNTIME_PORT,
  remotePort = DEFAULT_SSH_RUNTIME_PORT,
  platform,
  logDir = null,
} = {}) {
  const safeHost = validateSshHost(host);
  const resolvedLocalPort = validatePort(localPort, "local-port");
  const resolvedRemotePort = validatePort(remotePort, "remote-port");
  const resolvedPlatform = resolveSshPlatform(platform);
  const labelSuffix = safeHost.replace(/@/g, "-");
  const label = `com.agentrelaydock.ssh-runtime.${labelSuffix}`;
  const serviceFile =
    resolvedPlatform === "darwin"
      ? `${label}.plist`
      : `agentrelaydock-ssh-runtime-${labelSuffix}.service`;
  const sshArgs = buildSshTunnelArgs({
    host: safeHost,
    localPort: resolvedLocalPort,
    remotePort: resolvedRemotePort,
  });
  const serviceContent =
    resolvedPlatform === "darwin"
      ? renderLaunchAgentPlist({ label, sshArgs, logDir })
      : renderSystemdUnit({ host: safeHost, sshArgs });
  const manageScript = renderManageScript({
    host: safeHost,
    localPort: resolvedLocalPort,
    remotePort: resolvedRemotePort,
    platform: resolvedPlatform,
    label,
    serviceFile,
  });
  const config = {
    schema_version: 1,
    host: safeHost,
    local_port: resolvedLocalPort,
    remote_port: resolvedRemotePort,
    platform: resolvedPlatform,
    service_label: label,
    service_file: serviceFile,
    manage_script: "manage.sh",
    ssh_args: sshArgs,
  };
  return {
    host: safeHost,
    local_port: resolvedLocalPort,
    remote_port: resolvedRemotePort,
    platform: resolvedPlatform,
    service_label: label,
    service_file: serviceFile,
    service_content: serviceContent,
    manage_script: manageScript,
    config,
  };
}

function buildSshRuntimeNextSteps({ platform, servicePath, managePath, serviceFile }) {
  if (platform === "darwin") {
    return [
      `mkdir -p "$HOME/Library/LaunchAgents" && cp "${servicePath}" "$HOME/Library/LaunchAgents/${serviceFile}"`,
      `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/${serviceFile}"`,
      `"${managePath}" status`,
      `"${managePath}" verify`,
    ];
  }
  return [
    `mkdir -p "$HOME/.config/systemd/user" && cp "${servicePath}" "$HOME/.config/systemd/user/${serviceFile}"`,
    `systemctl --user daemon-reload && systemctl --user enable --now "${serviceFile}"`,
    `"${managePath}" status`,
    `"${managePath}" verify`,
  ];
}

function readSshRuntimeMeta(hostName, dirPath) {
  const configPath = join(dirPath, "config.json");
  let parsed = null;
  if (existsSync(configPath)) {
    try {
      parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      parsed = null;
    }
  }
  return {
    host: typeof parsed?.host === "string" ? parsed.host : hostName,
    dir: dirPath,
    local_port: typeof parsed?.local_port === "number" ? parsed.local_port : null,
    remote_port: typeof parsed?.remote_port === "number" ? parsed.remote_port : null,
    platform: typeof parsed?.platform === "string" ? parsed.platform : null,
    service_label: typeof parsed?.service_label === "string" ? parsed.service_label : null,
    service_file: typeof parsed?.service_file === "string" ? parsed.service_file : null,
    manage_script: typeof parsed?.manage_script === "string" ? parsed.manage_script : null,
    created_at: typeof parsed?.created_at === "string" ? parsed.created_at : null,
  };
}

async function cmdSshRuntime({ opts, env, action }) {
  // Register DOCK_TOKEN so redact() guards any echoed output even on offline paths.
  const envToken = typeof env?.DOCK_TOKEN === "string" ? env.DOCK_TOKEN.trim() : "";
  if (envToken) secrets.add(envToken);

  const rootDir = join(resolveSshRuntimeHome(opts, env), "ssh-runtimes");

  if (action === "render") {
    const artifacts = renderSshRuntimeArtifacts({
      host: opts.host,
      localPort: opts["local-port"],
      remotePort: opts["remote-port"],
      platform: opts.platform,
    });
    if (opts.json) {
      printJson(redactValue(artifacts));
      return;
    }
    print(`# ${artifacts.platform}: ${artifacts.service_file}`);
    print(artifacts.service_content.trimEnd());
    print("");
    print("# manage.sh");
    print(artifacts.manage_script.trimEnd());
    return;
  }

  if (action === "init") {
    const safeHost = validateSshHost(opts.host);
    const { targetDir } = sshRuntimeHostDir(rootDir, safeHost);
    const artifacts = renderSshRuntimeArtifacts({
      host: safeHost,
      localPort: opts["local-port"],
      remotePort: opts["remote-port"],
      platform: opts.platform,
      logDir: targetDir,
    });

    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    chmodSync(rootDir, 0o700);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    chmodSync(targetDir, 0o700);

    const servicePath = join(targetDir, artifacts.service_file);
    const managePath = join(targetDir, "manage.sh");
    const configPath = join(targetDir, "config.json");
    const configPayload = { ...artifacts.config, created_at: new Date().toISOString() };

    writeFileSync(servicePath, artifacts.service_content, { encoding: "utf8", mode: 0o600 });
    chmodSync(servicePath, 0o600);
    writeFileSync(managePath, artifacts.manage_script, { encoding: "utf8", mode: 0o755 });
    chmodSync(managePath, 0o755);
    writeFileSync(configPath, `${JSON.stringify(configPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(configPath, 0o600);

    const nextSteps = buildSshRuntimeNextSteps({
      platform: artifacts.platform,
      servicePath,
      managePath,
      serviceFile: artifacts.service_file,
    });
    const result = {
      initialized: true,
      dir: targetDir,
      files: {
        service: servicePath,
        manage_script: managePath,
        config: configPath,
      },
      config: configPayload,
      next_steps: nextSteps,
    };
    if (opts.json) {
      printJson(redactValue(result));
      return;
    }
    print(`Initialized SSH runtime bridge for ${safeHost} in ${targetDir}`);
    print(`  service: ${servicePath}`);
    print(`  manage:  ${managePath}`);
    print(`  config:  ${configPath}`);
    print("Next steps:");
    for (const step of nextSteps) print(`  ${step}`);
    return;
  }

  if (action === "list") {
    const runtimes = [];
    if (existsSync(rootDir)) {
      const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        runtimes.push(readSshRuntimeMeta(entry.name, join(rootDir, entry.name)));
      }
    }
    if (opts.json) {
      printJson(redactValue({ root_dir: rootDir, runtimes }));
      return;
    }
    if (runtimes.length === 0) {
      print("No SSH runtime bridges configured.");
      return;
    }
    for (const rt of runtimes) {
      const ports = rt.local_port && rt.remote_port ? `${rt.remote_port}->${rt.local_port}` : "unknown-ports";
      print(`${rt.host}\t${rt.platform ?? "unknown"}\t${ports}\t${rt.dir}`);
    }
    return;
  }

  if (action === "remove") {
    const { safeHost, targetDir } = sshRuntimeHostDir(rootDir, opts.host);
    if (!existsSync(targetDir)) {
      const missing = { removed: false, host: safeHost, dir: targetDir, message: `No ssh-runtime config found for '${safeHost}'` };
      if (opts.json) printJson(redactValue(missing));
      else print(missing.message);
      return;
    }
    rmSync(targetDir, { recursive: true, force: false });
    const removed = { removed: true, host: safeHost, dir: targetDir };
    if (opts.json) printJson(redactValue(removed));
    else print(`Removed SSH runtime bridge for ${safeHost} (${targetDir})`);
    return;
  }

  throw new BridgeError(`unknown ssh-runtime action '${action}'`, EXIT_USAGE);
}

// ------------------------------------------------------------------- main ---

const HANDLERS = {
  doctor: cmdDoctor,
  bootstrap: cmdBootstrap,
  onboard: cmdOnboard,
  rebind: cmdRebind,
  ask: cmdAsk,
  relays: cmdRelays,
  watch: cmdWatch,
  digest: cmdDigest,
  "release-notes": cmdReleaseNotes,
  metrics: cmdMetrics,
  "resolve-b2": cmdResolveB2,
  "ssh-runtime": cmdSshRuntime,
};

async function main(argv, env) {
  const { command, opts, positionals } = parseCli(argv);
  if (command === "help" || opts.help) {
    print(USAGE.trimEnd());
    return;
  }
  if (command === "ssh-runtime") {
    await cmdSshRuntime({ opts, env, action: positionals[0] });
    return;
  }
  // The refusal comes before any credential is read or any request is made:
  // a human approval is a decision a person took, never a default of a script.
  if (command === "resolve-b2" && !opts["confirm-human-approval"]) {
    throw new BridgeError(
      "refusing to resolve a B2 red line without --confirm-human-approval. A B2 decision is a human approval; pass the flag only when a person has chosen the option.",
      EXIT_USAGE,
    );
  }
  if (command === "onboard" && opts["dry-run"]) {
    await cmdOnboard({ client: null, opts, env });
    return;
  }
  const client = createClient(resolveConnection(opts, env));
  await HANDLERS[command]({ client, opts, env });
}

const isDirectRun = Boolean(process.argv[1]) && realOrResolved(process.argv[1]) === realOrResolved(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main(process.argv.slice(2), process.env).catch((error) => {
    warn(`dock-bridge: ${error?.message ?? error}`);
    process.exitCode = error instanceof BridgeError ? error.code : EXIT_FAILURE;
  });
}

export {
  detectTechStack,
  normalizeReleaseNoteEntry,
  recommendTestCommands,
  renderOnboardBrief,
  renderReleaseNotes,
  renderSshRuntimeArtifacts,
  validatePort,
  validateSshHost,
};

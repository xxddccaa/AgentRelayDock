#!/usr/bin/env node
// Conversation bridge between an outside controller (a terminal, or another
// coding agent) and the Management AI of a running AgentRelayDock:
//
//   node scripts/dock-bridge.mjs doctor
//   node scripts/dock-bridge.mjs bootstrap [--project TITLE] [--repo DIR]
//   node scripts/dock-bridge.mjs rebind --project TITLE --repo DIR [--daemon-id ID] [--execution-mode in_place|worktree]
//   node scripts/dock-bridge.mjs ask --to AGENT --body TEXT [--issue REF] [--wait]
//   node scripts/dock-bridge.mjs relays [--stage STAGE]
//   node scripts/dock-bridge.mjs watch --issue REF [--issue REF2 ...] [--interval SEC] [--timeout SEC] [--orphan-grace SEC] [--notify-macos] [--webhook-url URL]
//   node scripts/dock-bridge.mjs digest [--since 12h] [--json]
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
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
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
  rebind      Replace all local_directory resources on a project with a new repo path
  ask         Send a question or task to an agent, optionally waiting for its run
  relays      List 8+2 relay runs, with pending red-line (B2) decisions
  watch       Poll one or more relay issues until approved, blocked, failed, or orphaned
  digest      Summarize recent relay activity, alerts, pending B2/deliveries and totals
  metrics     Show workspace-wide 8+2 observability totals
  resolve-b2  Record a human decision on a pending B2 red line

Options accepted by every command (give them after the command):
  --profile NAME       Profile under <runtime home>/profiles (default: the stable environment's)
  --api-url URL        Server address; overrides the profile
  --token-file PATH    File holding only the access token (mode 600)
  --workspace ID       Workspace id; overrides the profile
  --json               Print machine-readable JSON
  -h, --help           Show this text

doctor      [--project TITLE]
bootstrap   [--project TITLE] [--repo DIR] [--daemon-id ID]
rebind      --project TITLE --repo DIR [--daemon-id ID] [--execution-mode in_place|worktree] [--json]
ask         --to AGENT (--body TEXT | --body-file PATH)
            [--issue REF | --project TITLE_OR_ID] [--title TEXT]
            [--wait] [--timeout SEC] [--poll-interval SEC]
relays      [--stage ${RELAY_STAGES.join("|")}]
watch       --issue REF [--issue REF2 ...] [--interval SEC] [--timeout SEC]
            [--orphan-grace SEC] [--notify-macos] [--webhook-url URL] [--json]
digest      [--since 12h] [--json]
metrics     [--json]
resolve-b2  --issue REF --decision ID --choice OPTION_ID|${ACCEPT_AS_IS_CHOICES[0]} [--instruction TEXT]
            --confirm-human-approval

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
  rebind: { project: STRING, repo: STRING, "daemon-id": STRING, "execution-mode": STRING },
  ask: {
    to: STRING,
    issue: STRING,
    project: STRING,
    title: STRING,
    body: STRING,
    "body-file": STRING,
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
  metrics: {},
  "resolve-b2": {
    issue: STRING,
    decision: STRING,
    choice: STRING,
    instruction: STRING,
    "confirm-human-approval": FLAG,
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
    if (positionals.length > 0) throw new BridgeError(`unexpected argument '${positionals[0]}'`, EXIT_USAGE);
    return { command, opts: values };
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

// ----------------------------------------------------------------- doctor ---

async function cmdDoctor({ client, opts }) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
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
      return online.length
        ? ["ok", `${online.length} of ${runtimes.length} online`]
        : ["warn", `none of ${runtimes.length} runtimes is online; start the daemon`];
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
    const [status, detail] = await run();
    add(name, status, detail);
  } catch (error) {
    add(name, "warn", error.message);
  }
}

// -------------------------------------------------------------- bootstrap ---

function pickDaemonId(runtimes, explicit) {
  if (explicit) return explicit;
  const ids = [...new Set(runtimes.filter((r) => r.status === "online" && r.daemon_id).map((r) => r.daemon_id))];
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) throw new BridgeError("no online runtime reports a daemon id; start the daemon or pass --daemon-id");
  throw new BridgeError(`${ids.length} daemons are online (${ids.join(", ")}); pass --daemon-id`);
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

// ----------------------------------------------------------------- rebind ---

async function cmdRebind({ client, opts }) {
  const projectRef = requireOpt(opts, "project");
  const repoInput = requireOpt(opts, "repo");
  const executionMode = opts["execution-mode"] === undefined ? "in_place" : opts["execution-mode"].trim();
  if (!EXECUTION_MODES.has(executionMode)) {
    throw new BridgeError("--execution-mode must be 'in_place' or 'worktree'", EXIT_USAGE);
  }
  const repo = realOrResolved(repoInput);
  if (!existsSync(repo) || !statSync(repo).isDirectory()) {
    throw new BridgeError(`--repo ${repoInput} is not a directory`);
  }

  await ensureWorkspace(client);
  const project = findProject(await listProjects(client), projectRef);
  if (!project) throw new BridgeError(`no project matches '${projectRef}'`);

  // Resolve the target daemon before removing any existing bindings so an
  // ambiguous or missing daemon never leaves the project detached.
  const daemonId = pickDaemonId(list(await client.get("/api/runtimes?owner=me")), opts["daemon-id"]);
  const resources = list((await client.get(`/api/projects/${enc(project.id)}/resources`))?.resources);
  const localDirs = resources.filter((r) => r.resource_type === "local_directory");

  const removed = [];
  for (const r of localDirs) {
    if (!r.id) throw new BridgeError("existing local_directory resource is missing its id");
    await client.del(`/api/projects/${enc(project.id)}/resources/${enc(r.id)}`);
    removed.push({ id: r.id, local_path: r.resource_ref?.local_path ?? null, daemon_id: r.resource_ref?.daemon_id ?? null });
  }

  const label = basename(repo);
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

  const windowStart = new Date(cutoffMs).toISOString();
  const windowEnd = new Date(nowMs).toISOString();

  if (opts.json) {
    printJson({
      since: sinceSpec,
      since_ms: sinceMs,
      window_start: windowStart,
      window_end: windowEnd,
      summary,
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
  print(
    `- Tokens: in ${metrics.total_input_tokens ?? 0} / out ${metrics.total_output_tokens ?? 0} · cache read ${metrics.total_cache_read_tokens ?? 0} / write ${metrics.total_cache_write_tokens ?? 0}`,
  );
  print(
    `- Runs: ${metrics.total_runs ?? 0} total (${metrics.active_runs ?? 0} active, ${metrics.approved_runs ?? 0} approved, ${metrics.failed_runs ?? 0} failed)`,
  );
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

// ------------------------------------------------------------------- main ---

const HANDLERS = {
  doctor: cmdDoctor,
  bootstrap: cmdBootstrap,
  rebind: cmdRebind,
  ask: cmdAsk,
  relays: cmdRelays,
  watch: cmdWatch,
  digest: cmdDigest,
  metrics: cmdMetrics,
  "resolve-b2": cmdResolveB2,
};

async function main(argv, env) {
  const { command, opts } = parseCli(argv);
  if (command === "help" || opts.help) {
    print(USAGE.trimEnd());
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
  const client = createClient(resolveConnection(opts, env));
  await HANDLERS[command]({ client, opts, env });
}

main(process.argv.slice(2), process.env).catch((error) => {
  warn(`dock-bridge: ${error?.message ?? error}`);
  process.exitCode = error instanceof BridgeError ? error.code : EXIT_FAILURE;
});

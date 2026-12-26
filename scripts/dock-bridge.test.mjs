// The bridge runs as a child process against a node:http mock of the server, so
// every assertion covers what a real controller would see: the requests it
// sends, the text it prints, and its exit status. Nothing here reads the real
// runtime home or contacts a running environment: HOME and DOCK_RUNTIME_HOME
// point at a temporary directory and every address is a loopback mock.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { detectTechStack, recommendTestCommands, renderOnboardBrief, renderSshRuntimeArtifacts, validatePort, validateSshHost } from "./dock-bridge.mjs";

const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), "dock-bridge.mjs");
const TOKEN = "tok_test_7f3a9c2e51d84b60";
const DB_URL = "postgres://fixture_user:fixture_pw@db.invalid:5432/fixture_db";

const WS = { id: "11111111-1111-4111-8111-111111111111", slug: "acme", name: "Acme" };
const OTHER_WS = { id: "22222222-2222-4222-8222-222222222222", slug: "beta", name: "Beta" };
const PROJECT = { id: "33333333-3333-4333-8333-333333333333", title: "AgentRelayDock-SelfDev" };
const MANAGER = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Relay Manager", system_key: "relay_manager", runtime_bound: true };
const CODER = { id: "aaaaaaaa-0000-4000-8000-000000000002", name: "Relay Coder", system_key: "relay_coder", runtime_bound: true };
const REVIEWER = { id: "aaaaaaaa-0000-4000-8000-000000000003", name: "Relay Reviewer", system_key: "relay_reviewer", runtime_bound: true };
const LEAD = { id: "aaaaaaaa-0000-4000-8000-000000000004", name: "Relay Lead", system_key: "relay_lead", runtime_bound: true };
const TEAM = [MANAGER, CODER, REVIEWER, LEAD];
const RUNTIME = { id: "bbbbbbbb-0000-4000-8000-000000000001", status: "online", daemon_id: "daemon-1", metadata: { cli_version: "0.3.0" } };
const B2_ID = "cccccccc-0000-4000-8000-000000000001";
const B1_ID = "cccccccc-0000-4000-8000-000000000002";

let sandbox;
let tokenFile;
let homeDir;
let runtimeHome;

before(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "dock-bridge-test-")));
  homeDir = join(sandbox, "home");
  runtimeHome = join(sandbox, "runtime");
  mkdirSync(homeDir);
  mkdirSync(runtimeHome);
  tokenFile = join(sandbox, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
});

after(() => rmSync(sandbox, { recursive: true, force: true }));

// ------------------------------------------------------------------ mock ---

// A route value is a body, or a function returning [status, body]. Routes match
// on "METHOD /pathname"; the query string stays visible in the recorded url.
async function withMock(routes, body) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://mock");
      const record = { method: req.method, url: req.url, path: url.pathname, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      requests.push(record);
      const route = routes[`${req.method} ${url.pathname}`];
      let status = 404;
      let payload = { error: "no such route" };
      if (route !== undefined) {
        const result = typeof route === "function" ? route(record) : route;
        if (Array.isArray(result) && typeof result[0] === "number") [status, payload] = result;
        else [status, payload] = [200, result];
      }
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const mock = {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    writes: () => requests.filter((r) => r.method !== "GET"),
    seen: (method, path) => requests.filter((r) => r.method === method && r.path === path),
  };
  try {
    return await body(mock);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function healthyRoutes(overrides = {}) {
  return {
    "GET /health": { status: "ok", pid: 4242, commit: "abc1234", started_at: "2026-01-01T00:00:00Z" },
    "GET /api/me": { id: "dddddddd-0000-4000-8000-000000000001", name: "Fixture Owner" },
    "GET /api/workspaces": [WS],
    "GET /api/runtimes": [RUNTIME],
    "GET /api/agents": TEAM,
    "GET /api/projects": { projects: [PROJECT], total: 1, has_more: false },
    [`GET /api/projects/${PROJECT.id}/resources`]: {
      resources: [{ resource_type: "local_directory", resource_ref: { local_path: "/srv/repo", daemon_id: "daemon-1" } }],
      total: 1,
    },
    [`GET /api/workspaces/${WS.id}/relays`]: { relays: [] },
    ...overrides,
  };
}

// ---------------------------------------------------------------- runner ---

function cleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: homeDir,
    DOCK_RUNTIME_HOME: runtimeHome,
    NO_PROXY: "127.0.0.1,localhost",
    ...extra,
  };
}

// Asynchronous on purpose: the mock server lives in this process, and a
// synchronous spawn would block the event loop that has to answer the child.
function runBridge(args, { env = cleanEnv() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, all: stdout + stderr }));
  });
}

const connect = (mock, extra = ["--workspace", WS.id]) => ["--api-url", mock.url, "--token-file", tokenFile, ...extra];
const bridge = (mock, command, args = [], extra) => runBridge([command, ...connect(mock, extra), ...args]);

// ----------------------------------------------------------------- tests ---

describe("usage", () => {
  it("prints help and exits 0", async () => {
    const result = await runBridge(["--help"]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /resolve-b2/);
    assert.match(result.stdout, /--confirm-human-approval/);
  });

  it("rejects an unknown command and an unknown option with exit 2", async () => {
    const unknown = await runBridge(["frobnicate"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /unknown command 'frobnicate'/);

    const option = await runBridge(["relays", "--no-such-option"]);
    assert.equal(option.code, 2);
  });

  it("reports a missing connection instead of guessing the stable environment", async () => {
    const result = await runBridge(["relays"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no stable environment is registered/);
  });
});

describe("doctor", () => {
  it("passes against a healthy environment and sends the token only to authenticated routes", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const result = await bridge(mock, "doctor");
      assert.equal(result.code, 0, result.all);
      for (const name of ["health", "auth", "workspace", "runtimes", "relay team", "project", "relays"]) {
        assert.match(result.stdout, new RegExp(`\\[ok\\s*\\] ${name}`), `${name} line in\n${result.stdout}`);
      }
      assert.equal(mock.seen("GET", "/health")[0].headers.authorization, undefined);
      for (const request of mock.requests.filter((r) => r.path !== "/health")) {
        assert.equal(request.headers.authorization, `Bearer ${TOKEN}`, request.path);
      }
      assert.equal(mock.seen("GET", "/api/agents")[0].headers["x-workspace-id"], WS.id);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("stops before any authenticated request when the health check fails", async () => {
    await withMock(healthyRoutes({ "GET /health": [503, { error: "starting" }] }), async (mock) => {
      const result = await bridge(mock, "doctor");
      assert.equal(result.code, 1);
      assert.match(result.stdout, /\[fail\] health/);
      assert.equal(mock.requests.length, 1);
    });
  });

  it("names a rejected token", async () => {
    await withMock(healthyRoutes({ "GET /api/me": [401, { error: "unauthorized" }] }), async (mock) => {
      const result = await bridge(mock, "doctor");
      assert.equal(result.code, 1);
      assert.match(result.stdout, /token was rejected/);
    });
  });

  it("warns, without failing, about a missing relay team and project", async () => {
    const routes = healthyRoutes({
      "GET /api/agents": [MANAGER],
      "GET /api/projects": { projects: [], total: 0, has_more: false },
      "GET /api/runtimes": [{ ...RUNTIME, status: "offline" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "doctor", ["--json"]);
      assert.equal(result.code, 0, result.all);
      const report = JSON.parse(result.stdout);
      assert.equal(report.ok, true);
      const status = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
      assert.equal(status["relay team"], "warn");
      assert.equal(status.project, "warn");
      assert.equal(status.runtimes, "warn");
      assert.deepEqual(report.checks.find((c) => c.name === "runtimes").cli_versions, []);
    });
  });

  it("accepts valid semver and git-describe cli_version values on online local runtimes", async () => {
    for (const version of ["0.3.0", "v0.5.0-68-gae72a6a"]) {
      const routes = healthyRoutes({
        "GET /api/runtimes": [{ ...RUNTIME, name: "mac-local", runtime_mode: "local", provider: "claude", metadata: { cli_version: version } }],
      });
      await withMock(routes, async (mock) => {
        const result = await bridge(mock, "doctor", ["--json"]);
        assert.equal(result.code, 0, result.all);
        const report = JSON.parse(result.stdout);
        const rtCheck = report.checks.find((c) => c.name === "runtimes");
        assert.equal(rtCheck.status, "ok", version);
        assert.equal(rtCheck.detail, `1 of 1 online (cli ${version})`, version);
        assert.deepEqual(rtCheck.cli_versions, [version], version);
      });
    }
  });

  it("deduplicates trimmed cli_version values across online runtimes in text and json output", async () => {
    const routes = healthyRoutes({
      "GET /api/runtimes": [
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000011", name: "rt-1", metadata: { cli_version: "v0.5.0-87-g1b8842c" } },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000012", name: "rt-2", metadata: { cli_version: " v0.5.0-87-g1b8842c " } },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000013", name: "rt-3", metadata: { cli_version: "0.3.0" } },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000014", name: "rt-offline", status: "offline", metadata: { cli_version: "0.9.9" } },
      ],
    });
    await withMock(routes, async (mock) => {
      const jsonResult = await bridge(mock, "doctor", ["--json"]);
      assert.equal(jsonResult.code, 0, jsonResult.all);
      const report = JSON.parse(jsonResult.stdout);
      const rtCheck = report.checks.find((c) => c.name === "runtimes");
      assert.equal(rtCheck.status, "ok");
      assert.equal(rtCheck.detail, "3 of 4 online (cli v0.5.0-87-g1b8842c, 0.3.0)");
      assert.deepEqual(rtCheck.cli_versions, ["v0.5.0-87-g1b8842c", "0.3.0"]);

      const textResult = await bridge(mock, "doctor");
      assert.equal(textResult.code, 0, textResult.all);
      assert.match(textResult.stdout, /\[ok\s*\] runtimes\s+3 of 4 online \(cli v0\.5\.0-87-g1b8842c, 0\.3\.0\)/);
    });
  });

  it("warns without blocking later checks when an online local runtime reports a bare commit SHA", async () => {
    const routes = healthyRoutes({
      "GET /api/runtimes": [{ ...RUNTIME, name: "mac-local", runtime_mode: "local", provider: "claude", metadata: { cli_version: "474e42c" } }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "doctor", ["--json"]);
      assert.equal(result.code, 0, result.all);
      const report = JSON.parse(result.stdout);
      assert.equal(report.ok, true);
      const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
      assert.equal(byName.runtimes.status, "warn");
      assert.deepEqual(byName.runtimes.cli_versions, ["474e42c"]);
      assert.match(byName.runtimes.detail, /mac-local/);
      assert.match(byName.runtimes.detail, /474e42c/);
      assert.match(byName.runtimes.detail, /bare commit SHA/i);
      assert.match(byName.runtimes.detail, /git tags|0\.2\.21/i);
      for (const name of ["relay team", "project", "relays"]) {
        assert.equal(byName[name].status, "ok", `${name} should still run and pass`);
      }
    });
  });

  it("warns when an online local runtime reports an outdated cli_version below 0.2.21", async () => {
    const routes = healthyRoutes({
      "GET /api/runtimes": [{ ...RUNTIME, name: "old-daemon", metadata: { cli_version: "0.2.18" } }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "doctor", ["--json"]);
      assert.equal(result.code, 0, result.all);
      const report = JSON.parse(result.stdout);
      const rtCheck = report.checks.find((c) => c.name === "runtimes");
      assert.equal(rtCheck.status, "warn");
      assert.match(rtCheck.detail, /old-daemon/);
      assert.match(rtCheck.detail, /0\.2\.18/);
      assert.match(rtCheck.detail, /0\.2\.21/);
    });
  });

  it("warns when an online local runtime is missing metadata.cli_version", async () => {
    for (const metadata of [undefined, {}, { cli_version: "" }]) {
      const rt = { ...RUNTIME, name: "no-ver-rt" };
      if (metadata === undefined) delete rt.metadata;
      else rt.metadata = metadata;
      await withMock(healthyRoutes({ "GET /api/runtimes": [rt] }), async (mock) => {
        const result = await bridge(mock, "doctor", ["--json"]);
        assert.equal(result.code, 0, result.all);
        const report = JSON.parse(result.stdout);
        const rtCheck = report.checks.find((c) => c.name === "runtimes");
        assert.equal(rtCheck.status, "warn");
        assert.match(rtCheck.detail, /no-ver-rt/);
        assert.match(rtCheck.detail, /missing/);
        assert.match(rtCheck.detail, /0\.2\.21/);
      });
    }
  });

  it("skips cli_version guard for non-local and qoder runtimes", async () => {
    const routes = healthyRoutes({
      "GET /api/runtimes": [
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", runtime_mode: "cloud", provider: "claude", metadata: {} },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000003", runtime_mode: "local", provider: "qoder", metadata: {} },
      ],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "doctor", ["--json"]);
      assert.equal(result.code, 0, result.all);
      const report = JSON.parse(result.stdout);
      const rtCheck = report.checks.find((c) => c.name === "runtimes");
      assert.equal(rtCheck.status, "ok");
      assert.equal(rtCheck.detail, "2 of 2 online");
      assert.deepEqual(rtCheck.cli_versions, []);
    });
  });

  it("selects the only workspace on its own and refuses to pick between several", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const result = await bridge(mock, "doctor", [], []);
      assert.equal(result.code, 0, result.all);
      assert.equal(mock.seen("GET", "/api/agents")[0].headers["x-workspace-id"], WS.id);
    });
    await withMock(healthyRoutes({ "GET /api/workspaces": [WS, OTHER_WS] }), async (mock) => {
      const result = await bridge(mock, "doctor", [], []);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /reaches 2 workspaces \(acme, beta\); pass --workspace/);
    });
  });
});

describe("bootstrap", () => {
  const noProject = { "GET /api/projects": { projects: [], total: 0, has_more: false } };

  it("creates the project and attaches the repository through the only online daemon", async () => {
    const repo = join(sandbox, "repo");
    mkdirSync(repo);
    const routes = healthyRoutes({
      ...noProject,
      "POST /api/projects": (req) => [201, { id: PROJECT.id, title: req.body.title }],
      [`GET /api/projects/${PROJECT.id}/resources`]: { resources: [], total: 0 },
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "r1" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "bootstrap", ["--repo", repo]);
      assert.equal(result.code, 0, result.all);
      assert.equal(mock.seen("POST", "/api/projects")[0].body.title, "AgentRelayDock-SelfDev");
      const attach = mock.seen("POST", `/api/projects/${PROJECT.id}/resources`)[0].body;
      assert.equal(attach.resource_type, "local_directory");
      assert.deepEqual(attach.resource_ref, { local_path: repo, daemon_id: "daemon-1" });
      assert.match(result.stdout, /relay team complete/);
    });
  });

  it("writes nothing when the project and repository already exist", async () => {
    const repo = join(sandbox, "repo-existing");
    mkdirSync(repo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [{ resource_type: "local_directory", resource_ref: { local_path: repo, daemon_id: "daemon-1" } }],
        total: 1,
      },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "bootstrap", ["--repo", repo]);
      assert.equal(result.code, 0, result.all);
      assert.deepEqual(mock.writes(), []);
      assert.match(result.stdout, /already exists/);
      assert.match(result.stdout, /already attached/);
    });
  });

  it("refuses to guess between several online daemons", async () => {
    const repo = join(sandbox, "repo-ambiguous");
    mkdirSync(repo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: { resources: [], total: 0 },
      "GET /api/runtimes": [RUNTIME, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", daemon_id: "daemon-2" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "bootstrap", ["--repo", repo]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /2 daemons are online \(daemon-1, daemon-2\); pass --daemon-id/);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("lists online runtime names per daemon when multiple daemons are online", async () => {
    const repo = join(sandbox, "repo-ambiguous-named");
    mkdirSync(repo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: { resources: [], total: 0 },
      "GET /api/runtimes": [
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000011", daemon_id: "daemon-mac", name: "mac-claude" },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000012", daemon_id: "daemon-mac", custom_name: "mac-codex" },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000013", daemon_id: "daemon-mac", name: "mac-claude" },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000014", daemon_id: "daemon-mac", name: "mac-offline", status: "offline" },
        { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000015", daemon_id: "daemon-cloud", name: "aliyun-claude" },
      ],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "bootstrap", ["--repo", repo]);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /2 daemons are online \(daemon-mac \(mac-claude, mac-codex\), daemon-cloud \(aliyun-claude\)\); pass --daemon-id/,
      );
      assert.doesNotMatch(result.stderr, /mac-offline/);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("rejects a repository path that is not a directory before writing", async () => {
    await withMock(healthyRoutes(noProject), async (mock) => {
      const result = await bridge(mock, "bootstrap", ["--repo", join(sandbox, "missing")]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /is not a directory/);
      assert.equal(mock.requests.length, 0);
    });
  });

  it("reports an incomplete relay team", async () => {
    await withMock(healthyRoutes({ "GET /api/agents": [MANAGER, CODER] }), async (mock) => {
      const result = await bridge(mock, "bootstrap");
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /missing relay_reviewer, relay_lead/);
    });
  });
});

describe("ask", () => {
  it("opens an issue assigned to the Management AI, found by its system key", async () => {
    const routes = healthyRoutes({
      "POST /api/issues": [201, { id: "eeeeeeee-0000-4000-8000-000000000001", identifier: "MUL-7" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Plan the engine rollout\nwith detail", "--project", PROJECT.title]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /through new issue MUL-7/);
      const created = mock.seen("POST", "/api/issues")[0].body;
      assert.equal(created.title, "Plan the engine rollout");
      assert.equal(created.description, "Plan the engine rollout\nwith detail");
      assert.equal(created.assignee_type, "agent");
      assert.equal(created.assignee_id, MANAGER.id);
      assert.equal(created.project_id, PROJECT.id);
    });
  });

  it("blocks cross-daemon --project dispatch before creating an issue unless --allow-cross-daemon is passed", async () => {
    const macRuntime = { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000021", daemon_id: "daemon-mac", name: "mac-coder" };
    const macManager = { ...MANAGER, runtime_id: macRuntime.id };
    const cloudOnlyRoutes = healthyRoutes({
      "GET /api/agents": [macManager, CODER, REVIEWER, LEAD],
      "GET /api/runtimes": [macRuntime, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000022", daemon_id: "daemon-cloud", name: "aliyun-coder" }],
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [{ id: "res-cloud", resource_type: "local_directory", resource_ref: { local_path: "/root/repo", daemon_id: "daemon-cloud" } }],
        total: 1,
      },
      "POST /api/issues": [201, { id: "eeeeeeee-0000-4000-8000-000000000099", identifier: "MUL-99" }],
    });
    await withMock(cloudOnlyRoutes, async (mock) => {
      const blocked = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Run task", "--project", PROJECT.title]);
      assert.equal(blocked.code, 1);
      assert.match(blocked.stderr, /cross-daemon --project mismatch/);
      assert.match(blocked.stderr, /daemon-mac/);
      assert.match(blocked.stderr, /daemon-cloud/);
      assert.match(blocked.stderr, /--allow-cross-daemon/);
      assert.equal(mock.seen("POST", "/api/issues").length, 0);

      const allowed = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Run task", "--project", PROJECT.title, "--allow-cross-daemon"]);
      assert.equal(allowed.code, 0, allowed.all);
      assert.equal(mock.seen("POST", "/api/issues").length, 1);
    });

    // Intersection across multi-daemon bindings and projects without local_directory both pass.
    const multiDaemonRoutes = healthyRoutes({
      "GET /api/agents": [macManager, CODER, REVIEWER, LEAD],
      "GET /api/runtimes": [macRuntime],
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [
          { id: "res-cloud", resource_type: "local_directory", resource_ref: { local_path: "/root/repo", daemon_id: "daemon-cloud" } },
          { id: "res-mac", resource_type: "local_directory", resource_ref: { local_path: "/Users/dev/repo", daemon_id: "daemon-mac" } },
        ],
        total: 2,
      },
      "POST /api/issues": [201, { id: "eeeeeeee-0000-4000-8000-000000000100", identifier: "MUL-100" }],
    });
    await withMock(multiDaemonRoutes, async (mock) => {
      const ok = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Run task", "--project", PROJECT.title]);
      assert.equal(ok.code, 0, ok.all);
      assert.equal(mock.seen("POST", "/api/issues").length, 1);
    });

    const noLocalDirRoutes = healthyRoutes({
      "GET /api/agents": [macManager, CODER, REVIEWER, LEAD],
      "GET /api/runtimes": [macRuntime],
      [`GET /api/projects/${PROJECT.id}/resources`]: { resources: [], total: 0 },
      "POST /api/issues": [201, { id: "eeeeeeee-0000-4000-8000-000000000101", identifier: "MUL-101" }],
    });
    await withMock(noLocalDirRoutes, async (mock) => {
      const ok = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Run task", "--project", PROJECT.title]);
      assert.equal(ok.code, 0, ok.all);
      assert.equal(mock.seen("POST", "/api/issues").length, 1);
    });
  });

  it("comments on an existing issue with a mention link the server can parse", async () => {
    const routes = healthyRoutes({
      "POST /api/issues/MUL-7/comments": [201, { id: "ffffffff-0000-4000-8000-000000000001", issue_id: "eeeeeeee-0000-4000-8000-000000000001" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "Relay Manager", "--issue", "MUL-7", "--body", "Status?"]);
      assert.equal(result.code, 0, result.all);
      const comment = mock.seen("POST", "/api/issues/MUL-7/comments")[0].body;
      assert.equal(comment.content, `[@Relay Manager](mention://agent/${MANAGER.id}) Status?`);
    });
  });

  it("waits for the new run only and prints the agent's reply", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const commentId = "ffffffff-0000-4000-8000-000000000001";
    const old = { id: "t-old", status: "completed" };
    const state = { commented: false, polls: 0 };
    const routes = healthyRoutes({
      "POST /api/issues/MUL-7/comments": () => {
        state.commented = true;
        return [201, { id: commentId, issue_id: issueId }];
      },
      "GET /api/issues/MUL-7/task-runs": () => (!state.commented ? [old] : [old, { id: "t-new", agent_id: MANAGER.id, status: ++state.polls < 2 ? "running" : "completed", trigger_comment_id: commentId }]),
      "GET /api/issues/MUL-7/comments": () =>
        state.commented
          ? [
              { id: "c-old", author_type: "agent", author_id: MANAGER.id, content: "earlier answer" },
              { id: commentId, author_type: "member", content: "asked" },
              { id: "c-reply", author_type: "agent", author_id: MANAGER.id, content: "Rollout plan: build, promote, verify." },
            ]
          : [{ id: "c-old", author_type: "agent", author_id: MANAGER.id, content: "earlier answer" }],
      [`GET /api/issues/${issueId}/task-runs`]: () => [old, { id: "t-new", agent_id: MANAGER.id, status: ++state.polls < 2 ? "running" : "completed", trigger_comment_id: commentId }],
      [`GET /api/issues/${issueId}/comments`]: () => [
        { id: "c-old", author_type: "agent", author_id: MANAGER.id, content: "earlier answer" },
        { id: commentId, author_type: "member", content: "asked" },
        { id: "c-reply", author_type: "agent", author_id: MANAGER.id, content: "Rollout plan: build, promote, verify." },
      ],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--issue", "MUL-7", "--body", "Plan it", "--wait", "--poll-interval", "0.05", "--timeout", "10"]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /Relay Manager replied:\nRollout plan: build, promote, verify\./);
      assert.doesNotMatch(result.stdout, /earlier answer/);
      assert.match(result.stdout, /run t-new\s+completed/);
    });
  });

  it("waits only for the run its comment triggered, not another agent's run", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const commentId = "ffffffff-0000-4000-8000-000000000002";
    const routes = healthyRoutes({
      "POST /api/issues/MUL-7/comments": [201, { id: commentId, issue_id: issueId }],
      "GET /api/issues/MUL-7/comments": [{ id: "c-old", author_type: "agent", author_id: MANAGER.id, content: "old" }],
      [`GET /api/issues/${issueId}/task-runs`]: [
        // The relay's own run for another agent: it never finishes here and
        // must not keep this question waiting.
        { id: "t-relay", agent_id: REVIEWER.id, status: "running", trigger_comment_id: "c-relay" },
        { id: "t-mine", agent_id: MANAGER.id, status: "completed", trigger_comment_id: commentId, coalesced_comment_ids: ["c-earlier"] },
      ],
      [`GET /api/issues/${issueId}/comments`]: [
        { id: commentId, author_type: "member", author_id: "u1", content: "asked" },
        { id: "c-other", author_type: "agent", author_id: REVIEWER.id, content: "reviewer answered first" },
        { id: "c-mine", author_type: "agent", author_id: MANAGER.id, content: "manager's answer" },
      ],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--issue", "MUL-7", "--body", "Plan it", "--wait", "--poll-interval", "0.05", "--timeout", "5"]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /manager's answer/);
      assert.doesNotMatch(result.stdout, /reviewer answered first/);
      assert.doesNotMatch(result.stdout, /run t-relay/);
    });
  });

  it("ignores another agent's run triggered by the same multi-mention comment and comments from other threads", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const commentId = "ffffffff-0000-4000-8000-000000000003";
    const routes = healthyRoutes({
      "POST /api/issues/MUL-7/comments": [201, { id: commentId, issue_id: issueId }],
      "GET /api/issues/MUL-7/comments": [],
      [`GET /api/issues/${issueId}/task-runs`]: [
        { id: "t-reviewer-same-comment", agent_id: REVIEWER.id, status: "running", trigger_comment_id: commentId },
        { id: "t-manager-mine", agent_id: MANAGER.id, status: "completed", trigger_comment_id: commentId },
      ],
      [`GET /api/issues/${issueId}/comments`]: [
        { id: "c-other-root", author_type: "member", author_id: "u1", content: "other thread" },
        { id: commentId, author_type: "member", author_id: "u1", content: "asked both" },
        { id: "c-other-task", author_type: "agent", author_id: MANAGER.id, source_task_id: "t-manager-older", content: "answer from another task" },
        { id: "c-other-thread", author_type: "agent", author_id: MANAGER.id, parent_id: "c-other-root", content: "answer on another thread" },
        { id: "c-mine", author_type: "agent", author_id: MANAGER.id, source_task_id: "t-manager-mine", parent_id: commentId, content: "only my run reply" },
      ],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--issue", "MUL-7", "--body", "Check", "--wait", "--poll-interval", "0.05", "--timeout", "1"]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /only my run reply/);
      assert.doesNotMatch(result.stdout, /answer from another task/);
      assert.doesNotMatch(result.stdout, /answer on another thread/);
      assert.doesNotMatch(result.stdout, /t-reviewer-same-comment/);
    });
  });

  it("does not treat another agent's run as the answer when the comment triggers none", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const routes = healthyRoutes({
      "POST /api/issues": [201, { id: issueId, identifier: "MUL-10" }],
      [`GET /api/issues/${issueId}/task-runs`]: [{ id: "t-relay", agent_id: REVIEWER.id, status: "completed" }],
      [`GET /api/issues/${issueId}/comments`]: [],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Go", "--wait", "--poll-interval", "0.05", "--timeout", "0.4"]);
      assert.equal(result.code, 3, result.all);
      assert.match(result.stderr, /no run started/);
    });
  });

  it("exits 1 when the run it waited for failed", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const routes = healthyRoutes({
      "POST /api/issues": [201, { id: issueId, identifier: "MUL-8" }],
      [`GET /api/issues/${issueId}/task-runs`]: [{ id: "t-1", agent_id: MANAGER.id, status: "failed", error: "agent crashed" }],
      [`GET /api/issues/${issueId}/comments`]: [],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Go", "--wait", "--poll-interval", "0.05", "--timeout", "5"]);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /run t-1\s+failed: agent crashed/);
    });
  });

  it("exits 3 when no run starts, and when a run outlasts the timeout", async () => {
    const issueId = "eeeeeeee-0000-4000-8000-000000000001";
    const create = { "POST /api/issues": [201, { id: issueId, identifier: "MUL-9" }], [`GET /api/issues/${issueId}/comments`]: [] };
    const args = ["--to", "relay_manager", "--body", "Go", "--wait", "--poll-interval", "0.05", "--timeout", "0.4"];

    await withMock(healthyRoutes({ ...create, [`GET /api/issues/${issueId}/task-runs`]: [] }), async (mock) => {
      const result = await bridge(mock, "ask", args);
      assert.equal(result.code, 3);
      assert.match(result.stderr, /no run started/);
    });
    await withMock(healthyRoutes({ ...create, [`GET /api/issues/${issueId}/task-runs`]: [{ id: "t-1", agent_id: MANAGER.id, status: "running" }] }), async (mock) => {
      const result = await bridge(mock, "ask", args);
      assert.equal(result.code, 3);
      assert.match(result.stderr, /timed out/);
    });
  });

  it("refuses an agent without a runtime and an unknown agent, without writing", async () => {
    const routes = healthyRoutes({ "GET /api/agents": [{ ...MANAGER, runtime_bound: false }, CODER] });
    await withMock(routes, async (mock) => {
      const unbound = await bridge(mock, "ask", ["--to", "relay_manager", "--body", "Hi"]);
      assert.equal(unbound.code, 1);
      assert.match(unbound.stderr, /has no runtime/);

      const unknown = await bridge(mock, "ask", ["--to", "nobody", "--body", "Hi"]);
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /no agent matches 'nobody' \(available: Relay Manager, Relay Coder\)/);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("validates usage before any request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      for (const args of [
        ["--body", "x"],
        ["--to", "relay_manager"],
        ["--to", "relay_manager", "--body", "x", "--body-file", "y"],
        ["--to", "relay_manager", "--body", "x", "--issue", "MUL-1", "--project", "p"],
        ["--to", "relay_manager", "--body", "x", "--wait", "--timeout", "0"],
      ]) {
        const result = await bridge(mock, "ask", args);
        assert.equal(result.code, 2, `${args.join(" ")}\n${result.all}`);
      }
      assert.equal(mock.requests.length, 0);
    });
  });
});

describe("relays", () => {
  const b2 = {
    id: B2_ID,
    category: "b2",
    status: "pending",
    title: "Public contract change",
    context_summary: "The review asks for a new response field.",
    options: [
      { id: "keep", label: "Keep the contract", recommended: true },
      { id: "extend", label: "Extend the contract", recommended: false },
    ],
  };
  const summary = {
    id: "run-1",
    issue_identifier: "MUL-12",
    issue_title: "Self-development engine",
    stage: "b2_blocked",
    round: 3,
    max_total_rounds: 10,
    blocked_reason: "waiting on a red line",
    pending_b2_count: 1,
    pending_b2_decision: b2,
    b1_decisions: [{ id: B1_ID }],
  };

  it("lists runs with the pending B2 decision and its options", async () => {
    await withMock(healthyRoutes({ [`GET /api/workspaces/${WS.id}/relays`]: { relays: [summary] } }), async (mock) => {
      const result = await bridge(mock, "relays");
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /MUL-12 {2}b2_blocked {2}round 3\/10 {2}Self-development engine/);
      assert.match(result.stdout, new RegExp(`B2 ${B2_ID} {2}Public contract change`));
      assert.match(result.stdout, /options: keep\) Keep the contract \(recommended\); extend\) Extend the contract/);
      assert.match(result.stdout, /B1 decisions on record: 1/);
    });
  });

  it("filters by stage and emits JSON on request", async () => {
    await withMock(healthyRoutes({ [`GET /api/workspaces/${WS.id}/relays`]: { relays: [summary] } }), async (mock) => {
      const result = await bridge(mock, "relays", ["--stage", "b2_blocked", "--json"]);
      assert.equal(result.code, 0, result.all);
      assert.equal(JSON.parse(result.stdout).relays[0].issue_identifier, "MUL-12");
      assert.equal(mock.seen("GET", `/api/workspaces/${WS.id}/relays`)[0].url, `/api/workspaces/${WS.id}/relays?stage=b2_blocked`);
    });
  });

  it("accepts the queued_dependency stage", async () => {
    const queued = { ...summary, stage: "queued_dependency", paused_from_stage: null, blocked_reason: "Waiting for prerequisites: MUL-9 (todo)" };
    await withMock(healthyRoutes({ [`GET /api/workspaces/${WS.id}/relays`]: { relays: [queued] } }), async (mock) => {
      const result = await bridge(mock, "relays", ["--stage", "queued_dependency", "--json"]);
      assert.equal(result.code, 0, result.all);
      assert.equal(JSON.parse(result.stdout).relays[0].stage, "queued_dependency");
      assert.equal(mock.seen("GET", `/api/workspaces/${WS.id}/relays`)[0].url, `/api/workspaces/${WS.id}/relays?stage=queued_dependency`);
    });
  });

  it("rejects an unknown stage before any request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const result = await bridge(mock, "relays", ["--stage", "limbo"]);
      assert.equal(result.code, 2);
      assert.equal(mock.requests.length, 0);
    });
  });
});

describe("metrics", () => {
  const metrics = {
    total_runs: 7,
    active_runs: 2,
    approved_runs: 3,
    failed_runs: 1,
    b2_total: 2,
    b2_pending: 1,
    b1_total: 5,
    b1_overridden: 1,
    first_pass_approved_runs: 1,
    round_nine_rescue_runs: 1,
    avg_approved_rounds: 4.5,
    structured_submissions: 9,
    structured_submissions_reviewing: 4,
    structured_submissions_b1_pending: 2,
    structured_submissions_full_testing: 3,
    total_relay_tasks: 12,
    completed_relay_tasks: 10,
    total_duration_seconds: 3660,
    total_input_tokens: 1500,
    total_output_tokens: 500,
    total_cache_read_tokens: 100,
    total_cache_write_tokens: 50,
    total_cost_usd_ticks: 1_250_000_000,
  };
  const metricsPath = `/api/workspaces/${WS.id}/relays/metrics`;

  it("prints the workspace observability totals", async () => {
    await withMock(healthyRoutes({ [`GET ${metricsPath}`]: { metrics } }), async (mock) => {
      const result = await bridge(mock, "metrics");
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /runs 7 \(2 active, 3 approved, 1 failed\)/);
      assert.match(result.stdout, /first pass 33% · R9 rescue 33%/);
      assert.match(result.stdout, /tasks 10\/12 completed · duration 1h 1m/);
      assert.equal(mock.seen("GET", metricsPath).length, 1);
    });
  });

  it("prints the raw metrics as JSON", async () => {
    await withMock(healthyRoutes({ [`GET ${metricsPath}`]: { metrics } }), async (mock) => {
      const result = await bridge(mock, "metrics", ["--json"]);
      assert.equal(result.code, 0, result.all);
      assert.equal(JSON.parse(result.stdout).metrics.total_runs, 7);
    });
  });
});

describe("closed stdout", () => {
  it("exits quietly when the reader of a pipe goes away", async () => {
    const metricsPath = `/api/workspaces/${WS.id}/relays/metrics`;
    await withMock(healthyRoutes({ [`GET ${metricsPath}`]: { metrics: { total_runs: 1 } } }), async (mock) => {
      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BRIDGE, "metrics", ...connect(mock)], {
          env: cleanEnv(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stdout.destroy();
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject);
        child.on("close", (exit) => resolve({ exit, stderr }));
      });
      assert.equal(code.exit, 0, code.stderr);
      assert.doesNotMatch(code.stderr, /EPIPE/);
    });
  });
});

describe("resolve-b2", () => {
  const decision = (overrides = {}) => ({
    id: B2_ID,
    category: "b2",
    status: "pending",
    options: [
      { id: "keep", label: "Keep the contract", recommended: true },
      { id: "extend", label: "Extend the contract", recommended: false },
    ],
    ...overrides,
  });
  const relay = (decisions) => ({ run: { id: "run-1", stage: "b2_blocked", round: 3 }, decisions });
  const resolvePath = `/api/issues/MUL-12/relay/decisions/${B2_ID}/resolve`;
  const baseArgs = ["--issue", "MUL-12", "--decision", B2_ID];

  it("refuses without --confirm-human-approval before reading any credential or sending any request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const result = await bridge(mock, "resolve-b2", [...baseArgs, "--choice", "keep"]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /refusing to resolve a B2 red line without --confirm-human-approval/);
      assert.equal(mock.requests.length, 0);
    });
    const unreadable = await runBridge(["resolve-b2", "--token-file", join(sandbox, "no-such-token"), ...baseArgs, "--choice", "keep"]);
    assert.equal(unreadable.code, 2);
    assert.match(unreadable.stderr, /--confirm-human-approval/);
  });

  it("records the chosen option and the instruction once a person confirmed", async () => {
    const routes = healthyRoutes({
      "GET /api/issues/MUL-12/relay": relay([decision()]),
      [`POST ${resolvePath}`]: { run: { id: "run-1", stage: "coding", round: 4 }, decisions: [] },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "resolve-b2", [...baseArgs, "--choice", "extend", "--instruction", "Add it behind a default", "--confirm-human-approval"]);
      assert.equal(result.code, 0, result.all);
      assert.deepEqual(mock.seen("POST", resolvePath)[0].body, { chosen_option: "extend", resolution_note: "Add it behind a default" });
      assert.match(result.stdout, /relay is now coding, round 4/);
    });
  });

  it("accepts the run as it stands with accept_approved", async () => {
    const routes = healthyRoutes({
      "GET /api/issues/MUL-12/relay": relay([decision()]),
      [`POST ${resolvePath}`]: { run: { id: "run-1", stage: "approved", round: 3 }, decisions: [] },
    });
    await withMock(routes, async (mock) => {
      for (const choice of ["accept_approved", "approve_as_is"]) {
        const result = await bridge(mock, "resolve-b2", [...baseArgs, "--choice", choice, "--confirm-human-approval"]);
        assert.equal(result.code, 0, result.all);
      }
      assert.deepEqual(
        mock.seen("POST", resolvePath).map((r) => r.body),
        [{ accept_approved: true }, { accept_approved: true }],
      );
    });
  });

  it("does not post when the decision cannot be resolved this way", async () => {
    const cases = [
      ["an unknown decision", relay([]), "does not belong to the relay"],
      ["a B1 decision", relay([decision({ category: "b1" })]), "only B2 red lines are resolved here"],
      ["a settled decision", relay([decision({ status: "resolved" })]), "already resolved"],
    ];
    for (const [name, payload, message] of cases) {
      await withMock(healthyRoutes({ "GET /api/issues/MUL-12/relay": payload }), async (mock) => {
        const result = await bridge(mock, "resolve-b2", [...baseArgs, "--choice", "keep", "--confirm-human-approval"]);
        assert.equal(result.code, 1, name);
        assert.match(result.stderr, new RegExp(message), name);
        assert.deepEqual(mock.writes(), [], name);
      });
    }
  });

  it("rejects a choice that is not one of the decision's options", async () => {
    await withMock(healthyRoutes({ "GET /api/issues/MUL-12/relay": relay([decision()]) }), async (mock) => {
      const result = await bridge(mock, "resolve-b2", [...baseArgs, "--choice", "improvise", "--confirm-human-approval"]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /use one of keep, extend or accept_approved/);
      assert.deepEqual(mock.writes(), []);
    });
  });
});

describe("secrets", () => {
  it("never prints the token or a database URL, even when the server echoes them back", async () => {
    const routes = healthyRoutes({
      "GET /api/me": [500, { error: `failed for Bearer ${TOKEN} using ${DB_URL} with token ${TOKEN}` }],
    });
    await withMock(routes, async (mock) => {
      for (const args of [[], ["--json"]]) {
        const result = await bridge(mock, "doctor", args);
        assert.equal(result.code, 1);
        assert.doesNotMatch(result.all, new RegExp(TOKEN));
        assert.doesNotMatch(result.all, /fixture_pw|fixture_user/);
        assert.match(result.all, /\[redacted\]/);
      }
    });
  });

  it("redacts a token pasted into --api-url, before the address is rejected", async () => {
    const result = await runBridge(["relays", "--api-url", `http://${TOKEN}:1`, "--token-file", tokenFile]);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.all, new RegExp(TOKEN));
    assert.match(result.all, /\[redacted\]|must start with/);
  });

  it("redacts a profile token pasted into server_url without an http scheme", async () => {
    const dir = join(runtimeHome, "profiles", "dev-bad-url");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ server_url: TOKEN, token: TOKEN, workspace_id: WS.id }));
    chmodSync(path, 0o600);
    const result = await runBridge(["relays", "--profile", "dev-bad-url"]);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.all, new RegExp(TOKEN));
    assert.match(result.stderr, /must start with http/);
  });

  it("rejects a non-regular FIFO token file immediately without blocking", async () => {
    if (process.platform === "win32") return;
    const fifo = join(sandbox, "token.fifo");
    execFileSync("mkfifo", [fifo]);
    chmodSync(fifo, 0o600);
    const started = Date.now();
    const result = await runBridge(["relays", "--api-url", "http://127.0.0.1:9", "--token-file", fifo]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /is not a regular file/);
    assert.ok(Date.now() - started < 3000, "opening FIFO should not block");
  });

  it("refuses a token file other users can read, without printing its content", async () => {
    const loose = join(sandbox, "loose-token");
    writeFileSync(loose, TOKEN);
    chmodSync(loose, 0o644);
    const result = await runBridge(["relays", "--api-url", "http://127.0.0.1:9", "--token-file", loose]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /accessible to other users/);
    assert.doesNotMatch(result.all, new RegExp(TOKEN));
  });

  it("never sends the token anywhere but the address it was given", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      await bridge(mock, "doctor");
      for (const request of mock.requests) {
        assert.equal(request.headers.host, new URL(mock.url).host);
      }
    });
  });
});

describe("connection sources", () => {
  function writeProfile(name, config, mode = 0o600) {
    const dir = join(runtimeHome, "profiles", name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(config));
    chmodSync(path, mode);
  }

  it("reads the address, token and workspace from a named profile", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      writeProfile("dev-fixture-1", { server_url: mock.url, token: TOKEN, workspace_id: WS.id });
      const result = await runBridge(["doctor", "--profile", "dev-fixture-1"]);
      assert.equal(result.code, 0, result.all);
      assert.equal(mock.seen("GET", "/api/me")[0].headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(mock.seen("GET", "/api/agents")[0].headers["x-workspace-id"], WS.id);
    });
  });

  it("finds the stable environment's profile through the registry manifest", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const configDir = join(runtimeHome, "config");
      mkdirSync(configDir, { recursive: true });
      const envFile = join(configDir, "development.env");
      writeFileSync(envFile, "");
      const manifestDir = join(runtimeHome, "dev", "envs", "stable-fixture");
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(join(manifestDir, "manifest.env"), `NAME=stable-fixture\nDIR=${join(sandbox, "stable-dir")}\nENV_FILE=${envFile}\nPROFILE=dev-stable-fixture-2\n`);
      writeProfile("dev-stable-fixture-2", { server_url: mock.url, token: TOKEN, workspace_id: WS.id });
      const result = await runBridge(["relays"]);
      assert.equal(result.code, 0, result.all);
      assert.equal(mock.seen("GET", `/api/workspaces/${WS.id}/relays`).length, 1);
    });
  });

  it("refuses a profile file other users can read", async () => {
    writeProfile("dev-loose-3", { server_url: "http://127.0.0.1:9", token: TOKEN, workspace_id: WS.id }, 0o644);
    const result = await runBridge(["relays", "--profile", "dev-loose-3"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /accessible to other users/);
    assert.doesNotMatch(result.all, new RegExp(TOKEN));
  });

  it("rejects a profile that is replaced by a link to another user's file", async () => {
    const { symlinkSync } = await import("node:fs");
    const loose = join(runtimeHome, "profiles", "loose-source.json");
    writeFileSync(loose, JSON.stringify({ server_url: "http://127.0.0.1:9", token: TOKEN, workspace_id: WS.id }));
    chmodSync(loose, 0o644);
    const dir = join(runtimeHome, "profiles", "dev-linked-4");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.json");
    try {
      symlinkSync(loose, path);
    } catch {
      return;
    }
    const result = await runBridge(["relays", "--profile", "dev-linked-4"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /accessible to other users/);
    assert.doesNotMatch(result.all, new RegExp(TOKEN));
  });

  it("rejects a profile name that would leave the profiles directory", async () => {
    const result = await runBridge(["relays", "--profile", "../../etc"]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /invalid profile name/);
  });

  it("takes the address and token from the environment without touching the runtime home", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const env = cleanEnv({ DOCK_API_URL: mock.url, DOCK_TOKEN: TOKEN, DOCK_WORKSPACE_ID: WS.id, DOCK_RUNTIME_HOME: join(sandbox, "does-not-exist") });
      const result = await runBridge(["relays"], { env });
      assert.equal(result.code, 0, result.all);
      assert.equal(mock.seen("GET", `/api/workspaces/${WS.id}/relays`)[0].headers.authorization, `Bearer ${TOKEN}`);
    });
  });
});

describe("rebind", () => {
  it("replaces only local_directory resources matching the target daemon by default and preserves other daemons", async () => {
    const newRepo = join(sandbox, "rebind-repo");
    mkdirSync(newRepo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [
          { id: "res-local-same", resource_type: "local_directory", resource_ref: { local_path: "/old/mac", daemon_id: "daemon-1" } },
          { id: "res-local-other", resource_type: "local_directory", resource_ref: { local_path: "/root/cloud", daemon_id: "daemon-other" } },
          { id: "res-git-1", resource_type: "github_repo", resource_ref: { url: "https://github.com/org/repo.git" } },
        ],
        total: 3,
      },
      [`DELETE /api/projects/${PROJECT.id}/resources/res-local-same`]: [204, {}],
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "res-new-1" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", newRepo, "--json"]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.removed.length, 1);
      assert.equal(parsed.removed[0].id, "res-local-same");
      assert.equal(parsed.bound.id, "res-new-1");
      assert.equal(parsed.bound.local_path, newRepo);
      assert.equal(parsed.bound.daemon_id, "daemon-1");
      assert.equal(parsed.bound.execution_mode, "in_place");
      assert.deepEqual(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-git-1`), []);
      assert.deepEqual(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-other`), []);
      assert.equal(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-same`).length, 1);
      const post = mock.seen("POST", `/api/projects/${PROJECT.id}/resources`)[0].body;
      assert.deepEqual(post.resource_ref, { local_path: newRepo, daemon_id: "daemon-1", execution_mode: "in_place" });
    });
  });

  it("removes all local_directory resources across daemons when --replace-all is set", async () => {
    const newRepo = join(sandbox, "rebind-replace-all");
    mkdirSync(newRepo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [
          { id: "res-local-1", resource_type: "local_directory", resource_ref: { local_path: "/old/one", daemon_id: "daemon-1" } },
          { id: "res-local-2", resource_type: "local_directory", resource_ref: { local_path: "/root/cloud", daemon_id: "daemon-other" } },
          { id: "res-git-1", resource_type: "github_repo", resource_ref: { url: "https://github.com/org/repo.git" } },
        ],
        total: 3,
      },
      [`DELETE /api/projects/${PROJECT.id}/resources/res-local-1`]: [204, {}],
      [`DELETE /api/projects/${PROJECT.id}/resources/res-local-2`]: [204, {}],
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "res-new-2" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", newRepo, "--replace-all", "--json"]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.removed.length, 2);
      assert.deepEqual(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-git-1`), []);
      assert.equal(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-1`).length, 1);
      assert.equal(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-2`).length, 1);
    });
  });

  it("supports --remote absolute paths without local stat checks and derives label via posix.basename", async () => {
    const routes = healthyRoutes({
      "GET /api/runtimes": [RUNTIME, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", daemon_id: "daemon-cloud", name: "aliyun" }],
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [
          { id: "res-mac", resource_type: "local_directory", resource_ref: { local_path: "/Users/dev/app", daemon_id: "daemon-1" } },
          { id: "res-cloud-old", resource_type: "local_directory", resource_ref: { local_path: "/root/old-app", daemon_id: "daemon-cloud" } },
        ],
        total: 2,
      },
      [`DELETE /api/projects/${PROJECT.id}/resources/res-cloud-old`]: [204, {}],
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "res-cloud-new" }],
    });
    await withMock(routes, async (mock) => {
      const badRemote = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", "relative/path", "--remote", "--daemon-id", "daemon-cloud"]);
      assert.equal(badRemote.code, 2);
      assert.match(badRemote.stderr, /must be an absolute path/);
      assert.equal(mock.requests.length, 0);

      const result = await bridge(mock, "rebind", [
        "--project",
        PROJECT.title,
        "--repo",
        "/root/nonexistent-remote-app/",
        "--remote",
        "--daemon-id",
        "daemon-cloud",
        "--json",
      ]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.removed.length, 1);
      assert.equal(parsed.removed[0].id, "res-cloud-old");
      assert.equal(parsed.bound.local_path, "/root/nonexistent-remote-app/");
      assert.equal(parsed.bound.label, "nonexistent-remote-app");
      assert.deepEqual(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-mac`), []);
      const post = mock.seen("POST", `/api/projects/${PROJECT.id}/resources`)[0].body;
      assert.equal(post.label, "nonexistent-remote-app");
      assert.deepEqual(post.resource_ref, {
        local_path: "/root/nonexistent-remote-app/",
        daemon_id: "daemon-cloud",
        execution_mode: "in_place",
      });
    });
  });

  it("accepts explicit --daemon-id and --execution-mode worktree and prints text summary", async () => {
    const newRepo = join(sandbox, "rebind-worktree");
    mkdirSync(newRepo);
    const routes = healthyRoutes({
      "GET /api/runtimes": [RUNTIME, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", daemon_id: "daemon-2" }],
      [`GET /api/projects/${PROJECT.id}/resources`]: { resources: [], total: 0 },
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "res-wt-1" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "rebind", [
        "--project",
        PROJECT.title,
        "--repo",
        newRepo,
        "--daemon-id",
        "daemon-2",
        "--execution-mode",
        "worktree",
      ]);
      assert.equal(result.code, 0, result.all);
      const post = mock.seen("POST", `/api/projects/${PROJECT.id}/resources`)[0].body;
      assert.deepEqual(post.resource_ref, { local_path: newRepo, daemon_id: "daemon-2", execution_mode: "worktree" });
      assert.match(result.stdout, /mode=worktree/);
      assert.match(result.stdout, /daemon=daemon-2/);
    });
  });

  it("does not delete existing bindings when daemon selection is ambiguous", async () => {
    const newRepo = join(sandbox, "rebind-ambiguous");
    mkdirSync(newRepo);
    const routes = healthyRoutes({
      "GET /api/runtimes": [RUNTIME, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", daemon_id: "daemon-2" }],
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [{ id: "res-local-1", resource_type: "local_directory", resource_ref: { local_path: "/old/one", daemon_id: "daemon-1" } }],
        total: 1,
      },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", newRepo]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /2 daemons are online/);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("rejects invalid --repo and invalid --execution-mode before sending any request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      const badMode = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", sandbox, "--execution-mode", "copy"]);
      assert.equal(badMode.code, 2);
      assert.match(badMode.stderr, /execution-mode/);

      const badRepo = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", join(sandbox, "no-such-dir")]);
      assert.equal(badRepo.code, 1);
      assert.match(badRepo.stderr, /is not a directory/);
      assert.equal(mock.requests.length, 0);
    });
  });
});

describe("watch", () => {
  it("watches multiple issues (comma-separated and repeated) until all are approved", async () => {
    let pollsA = 0;
    let pollsB = 0;
    const routes = healthyRoutes({
      "GET /api/issues/AGEN-1/relay": () => {
        pollsA += 1;
        return {
          run: { stage: pollsA < 2 ? "coding" : "approved", round: pollsA < 2 ? 1 : 2, max_total_rounds: 10, active_task_id: pollsA < 2 ? "t-a" : null },
          decisions: [],
        };
      },
      "GET /api/issues/AGEN-2/relay": () => {
        pollsB += 1;
        return {
          run: { stage: pollsB < 2 ? "reviewing" : "approved", round: 1, max_total_rounds: 10, active_task_id: pollsB < 2 ? "t-b" : null },
          decisions: [],
        };
      },
      "GET /api/issues/AGEN-3/relay": {
        run: { stage: "approved", round: 1, max_total_rounds: 10, active_task_id: null },
        decisions: [],
      },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "watch", [
        "--issue",
        "AGEN-1,AGEN-2",
        "--issue",
        "AGEN-3",
        "--interval",
        "0.05",
        "--orphan-grace",
        "2",
        "--json",
      ]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.status, "approved");
      assert.equal(parsed.issues.length, 3);
      assert.ok(parsed.events.length >= 4);
    });
  });

  it("exits non-zero immediately with reason and pending B2 options on b2_blocked, failed, or paused", async () => {
    const b2 = {
      id: B2_ID,
      category: "b2",
      status: "pending",
      title: "Breaking API change",
      context_summary: "Needs human decision",
      options: [
        { id: "keep", label: "Keep API", recommended: true },
        { id: "break", label: "Allow break", recommended: false },
      ],
    };
    const cases = [
      ["b2_blocked", { run: { stage: "b2_blocked", round: 3, max_total_rounds: 10, blocked_reason: "B2 triggered" }, decisions: [b2] }, /B2 triggered/],
      ["failed", { run: { stage: "failed", round: 2, max_total_rounds: 10, blocked_reason: "task crashed" }, decisions: [] }, /task crashed/],
      ["paused", { run: { stage: "paused", round: 1, max_total_rounds: 10, blocked_reason: "operator pause" }, decisions: [] }, /operator pause/],
    ];
    for (const [stage, payload, expected] of cases) {
      await withMock(healthyRoutes({ "GET /api/issues/AGEN-9/relay": payload }), async (mock) => {
        const result = await bridge(mock, "watch", ["--issue", "AGEN-9", "--interval", "0.05"]);
        assert.equal(result.code, 1, stage);
        assert.match(result.stdout, expected, stage);
        if (stage === "b2_blocked") {
          assert.match(result.stdout, new RegExp(`B2 ${B2_ID}`));
          assert.match(result.stdout, /options: keep\) Keep API \(recommended\); break\) Allow break/);
        }
      });
    }
  });

  it("detects an orphaned working stage with no active task and no pending decisions after orphan-grace", async () => {
    const routes = healthyRoutes({
      "GET /api/issues/AGEN-7/relay": {
        run: { stage: "coding", round: 2, max_total_rounds: 10, active_task_id: null },
        decisions: [],
      },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "watch", [
        "--issue",
        "AGEN-7",
        "--interval",
        "0.05",
        "--orphan-grace",
        "0.12",
        "--timeout",
        "3",
        "--json",
      ]);
      assert.equal(result.code, 1, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, "orphaned");
      assert.equal(parsed.issue, "AGEN-7");
    });
  });

  it("does not trigger orphan detection when a pending decision is present", async () => {
    let polls = 0;
    const routes = healthyRoutes({
      "GET /api/issues/AGEN-8/relay": () => {
        polls += 1;
        return {
          run: { stage: polls < 4 ? "b1_pending" : "approved", round: 1, max_total_rounds: 10, active_task_id: null },
          decisions: polls < 4 ? [{ id: B1_ID, category: "b1", status: "pending" }] : [],
        };
      },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "watch", ["--issue", "AGEN-8", "--interval", "0.05", "--orphan-grace", "0.08"]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /all watched issues approved: AGEN-8/);
    });
  });

  it("exits 3 on timeout and exits 2 on invalid arguments", async () => {
    await withMock(
      healthyRoutes({
        "GET /api/issues/AGEN-6/relay": { run: { stage: "coding", round: 1, max_total_rounds: 10, active_task_id: "t-live" }, decisions: [] },
      }),
      async (mock) => {
        const timedOut = await bridge(mock, "watch", ["--issue", "AGEN-6", "--interval", "0.05", "--timeout", "0.18"]);
        assert.equal(timedOut.code, 3, timedOut.all);
        assert.match(timedOut.stderr, /timed out/);
      },
    );

    const bad = await runBridge(["watch"]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--issue is required/);

    const badGrace = await runBridge(["watch", "--issue", "AGEN-6", "--orphan-grace", "0"]);
    assert.equal(badGrace.code, 2);
    assert.match(badGrace.stderr, /orphan-grace/);
  });

  it("posts redacted webhook payloads without auth headers on terminal events and ignores timeout", async () => {
    const webhookHits = [];
    const hookRoutes = {
      "POST /hook": (req) => {
        webhookHits.push({ headers: req.headers, body: req.body });
        return [200, { ok: true }];
      },
    };
    await withMock(hookRoutes, async (hook) => {
      const b2 = {
        id: B2_ID,
        category: "b2",
        status: "pending",
        title: `Secret ${TOKEN}`,
        context_summary: `DB ${DB_URL}`,
        options: [{ id: "keep", label: "Keep", recommended: true }],
      };
      const cases = [
        ["approved", { run: { stage: "approved", round: 2, max_total_rounds: 10, active_task_id: null }, decisions: [] }, 0],
        [
          "b2_blocked",
          {
            run: { stage: "b2_blocked", round: 3, max_total_rounds: 10, blocked_reason: `leak Bearer ${TOKEN} and ${DB_URL}` },
            decisions: [b2],
          },
          1,
        ],
        ["failed", { run: { stage: "failed", round: 2, max_total_rounds: 10, blocked_reason: "task failed" }, decisions: [] }, 1],
        ["paused", { run: { stage: "paused", round: 1, max_total_rounds: 10, blocked_reason: "operator pause" }, decisions: [] }, 1],
      ];

      for (const [expectedEvent, payload, expectedCode] of cases) {
        webhookHits.length = 0;
        await withMock(healthyRoutes({ "GET /api/issues/AGEN-20/relay": payload }), async (mock) => {
          const result = await bridge(mock, "watch", [
            "--issue",
            "AGEN-20",
            "--interval",
            "0.05",
            "--webhook-url",
            `${hook.url}/hook`,
          ]);
          assert.equal(result.code, expectedCode, expectedEvent);
          assert.equal(webhookHits.length, 1, expectedEvent);
          const hit = webhookHits[0];
          assert.equal(hit.headers.authorization, undefined);
          assert.equal(hit.headers["x-workspace-id"], undefined);
          assert.equal(hit.body.event, expectedEvent);
          assert.equal(typeof hit.body.title, "string");
          assert.equal(typeof hit.body.text, "string");
          assert.equal(typeof hit.body.summary, "string");
          assert.ok(Array.isArray(hit.body.issues));
          assert.equal(hit.body.msg_type, "text");
          assert.equal(hit.body.content.text, hit.body.text);
          const rawBody = JSON.stringify(hit.body);
          assert.doesNotMatch(rawBody, new RegExp(TOKEN));
          assert.doesNotMatch(rawBody, /fixture_pw|fixture_user/);
          if (expectedEvent === "b2_blocked") {
            assert.match(rawBody, /\[redacted\]/);
          }
        });
      }

      // Orphaned triggers webhook.
      webhookHits.length = 0;
      await withMock(
        healthyRoutes({
          "GET /api/issues/AGEN-21/relay": { run: { stage: "coding", round: 1, max_total_rounds: 10, active_task_id: null }, decisions: [] },
        }),
        async (mock) => {
          const env = cleanEnv({ DOCK_WEBHOOK_URL: `${hook.url}/hook` });
          const result = await runBridge([
            "watch",
            ...connect(mock),
            "--issue",
            "AGEN-21",
            "--interval",
            "0.05",
            "--orphan-grace",
            "0.1",
            "--timeout",
            "3",
          ], { env });
          assert.equal(result.code, 1, result.all);
          assert.equal(webhookHits.length, 1);
          assert.equal(webhookHits[0].body.event, "orphaned");
        },
      );

      // Normal timeout does not trigger webhook.
      webhookHits.length = 0;
      await withMock(
        healthyRoutes({
          "GET /api/issues/AGEN-22/relay": { run: { stage: "coding", round: 1, max_total_rounds: 10, active_task_id: "t-live" }, decisions: [] },
        }),
        async (mock) => {
          const result = await bridge(mock, "watch", [
            "--issue",
            "AGEN-22",
            "--interval",
            "0.05",
            "--timeout",
            "0.15",
            "--webhook-url",
            `${hook.url}/hook`,
          ]);
          assert.equal(result.code, 3, result.all);
          assert.equal(webhookHits.length, 0);
        },
      );
    });
  });

  it("rejects non-http webhook URLs before polling and degrades gracefully when webhook fails", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      for (const badUrl of ["ftp://example.com/hook", "file:///tmp/hook", "not-a-url"]) {
        const result = await bridge(mock, "watch", ["--issue", "AGEN-23", "--webhook-url", badUrl]);
        assert.equal(result.code, 2, badUrl);
        assert.match(result.stderr, /webhook URL/);
      }
      assert.equal(mock.requests.length, 0);
    });

    await withMock({ "POST /fail": [500, { error: "down" }] }, async (hook) => {
      await withMock(
        healthyRoutes({
          "GET /api/issues/AGEN-24/relay": { run: { stage: "approved", round: 1, max_total_rounds: 10, active_task_id: null }, decisions: [] },
        }),
        async (mock) => {
          const result = await bridge(mock, "watch", [
            "--issue",
            "AGEN-24",
            "--interval",
            "0.05",
            "--webhook-url",
            `${hook.url}/fail?secret=hidden_hook_secret`,
          ]);
          assert.equal(result.code, 0, result.all);
          assert.match(result.stderr, /webhook notification failed \(HTTP 500\)/);
          assert.doesNotMatch(result.stderr, /hidden_hook_secret/);
        },
      );
    });

    await withMock(
      healthyRoutes({
        "GET /api/issues/AGEN-25/relay": { run: { stage: "failed", round: 1, max_total_rounds: 10, blocked_reason: "boom" }, decisions: [] },
      }),
      async (mock) => {
        const result = await bridge(mock, "watch", [
          "--issue",
          "AGEN-25",
          "--interval",
          "0.05",
          "--webhook-url",
          "http://127.0.0.1:9/unreachable",
        ]);
        assert.equal(result.code, 1, result.all);
        assert.match(result.stderr, /webhook notification failed/);
      },
    );
  });

  it("passes macOS notifications via osascript argv without injection and degrades cleanly on failure", async () => {
    const fakeBin = join(sandbox, "fake-osascript-bin");
    mkdirSync(fakeBin, { recursive: true });
    const captureFile = join(sandbox, "osascript-argv.json");
    const pwnedFile = join(sandbox, "pwned");
    const fakeOsascript = join(fakeBin, "osascript");
    writeFileSync(
      fakeOsascript,
      `#!${process.execPath}
const { writeFileSync } = require("node:fs");
if (process.env.FAKE_OSASCRIPT_FAIL === "1") {
  process.stderr.write("notification center unavailable\\n");
  process.exit(1);
}
writeFileSync(process.env.FAKE_OSASCRIPT_CAPTURE, JSON.stringify(process.argv.slice(2)));
`,
    );
    chmodSync(fakeOsascript, 0o755);

    const hostileReason = `"; do shell script "touch ${pwnedFile}"; -- $(touch ${pwnedFile}) \`touch ${pwnedFile}\` ${TOKEN} ${DB_URL}`;
    await withMock(
      healthyRoutes({
        "GET /api/issues/AGEN-26/relay": {
          run: { stage: "b2_blocked", round: 2, max_total_rounds: 10, blocked_reason: hostileReason },
          decisions: [],
        },
      }),
      async (mock) => {
        const env = cleanEnv({
          PATH: `${fakeBin}:${process.env.PATH}`,
          FAKE_OSASCRIPT_CAPTURE: captureFile,
        });
        const result = await runBridge(
          ["watch", ...connect(mock), "--issue", "AGEN-26", "--interval", "0.05", "--notify-macos"],
          { env },
        );
        assert.equal(result.code, 1, result.all);
        assert.equal(existsSync(pwnedFile), false, "shell/AppleScript injection must not execute");
        if (process.platform !== "darwin") {
          assert.match(result.stderr, /only supported on macOS/);
          return;
        }
        const argv = JSON.parse(readFileSync(captureFile, "utf8"));
        assert.equal(argv[0], "-e");
        assert.match(argv[1], /on run argv/);
        assert.doesNotMatch(argv[1], /touch|fixture_pw|tok_test/);
        assert.match(argv[2], /AGEN-26/);
        assert.doesNotMatch(argv[2], new RegExp(TOKEN));
        assert.doesNotMatch(argv[2], /fixture_pw|fixture_user/);
        assert.match(argv[2], /\[redacted\]/);
        assert.equal(argv[3], "AgentRelayDock: AGEN-26 b2_blocked");
      },
    );

    if (process.platform === "darwin") {
      await withMock(
        healthyRoutes({
          "GET /api/issues/AGEN-27/relay": { run: { stage: "approved", round: 1, max_total_rounds: 10, active_task_id: null }, decisions: [] },
        }),
        async (mock) => {
          const env = cleanEnv({
            PATH: `${fakeBin}:${process.env.PATH}`,
            FAKE_OSASCRIPT_FAIL: "1",
          });
          const result = await runBridge(
            ["watch", ...connect(mock), "--issue", "AGEN-27", "--interval", "0.05", "--notify-macos"],
            { env },
          );
          assert.equal(result.code, 0, result.all);
          assert.match(result.stderr, /macOS notification failed/);
        },
      );
    }
  });
});

describe("digest", () => {
  const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
  const hour = 3_600_000;
  const minute = 60_000;
  const metricsPath = `/api/workspaces/${WS.id}/relays/metrics`;
  const relaysPath = `/api/workspaces/${WS.id}/relays`;
  const sampleMetrics = {
    total_runs: 10,
    active_runs: 2,
    approved_runs: 5,
    failed_runs: 1,
    total_duration_seconds: 5400,
    total_input_tokens: 4200,
    total_output_tokens: 1300,
    total_cache_read_tokens: 600,
    total_cache_write_tokens: 100,
    total_cost_usd_ticks: 2_500_000_000,
  };

  function sampleRelays() {
    return [
      {
        id: "r-approved-pending",
        issue_identifier: "AGEN-31",
        issue_title: "Recent approved awaiting sign-off",
        stage: "approved",
        round: 2,
        max_total_rounds: 10,
        updated_at: isoAgo(2 * hour),
        pending_b2_count: 0,
        delivery: {
          status: "pending_review",
          commit_sha: "abc1234567890",
          branch: "selfdev/wave4",
          test_summary: "all passed",
        },
      },
      {
        id: "r-approved-old",
        issue_identifier: "AGEN-32",
        issue_title: "Old approved outside 12h",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(18 * hour),
        pending_b2_count: 0,
        delivery: { status: "delivered", commit_sha: "old123456", branch: "main" },
      },
      {
        id: "r-b2-recent",
        issue_identifier: "AGEN-33",
        issue_title: "Needs B2 decision",
        stage: "b2_blocked",
        round: 4,
        max_total_rounds: 10,
        updated_at: isoAgo(20 * minute),
        blocked_reason: "Schema contract change",
        pending_b2_count: 1,
        pending_b2_decision: {
          id: B2_ID,
          title: "Allow new field",
          options: [
            { id: "allow", label: "Allow", recommended: true },
            { id: "reject", label: "Reject", recommended: false },
          ],
        },
      },
      {
        id: "r-failed-recent",
        issue_identifier: "AGEN-34",
        issue_title: "Broken build",
        stage: "failed",
        round: 3,
        max_total_rounds: 10,
        updated_at: isoAgo(1 * hour),
        blocked_reason: "unit tests failed",
        pending_b2_count: 0,
      },
      {
        id: "r-paused-old",
        issue_identifier: "AGEN-35",
        issue_title: "Old paused run",
        stage: "paused",
        round: 2,
        max_total_rounds: 10,
        updated_at: isoAgo(30 * hour),
        blocked_reason: "operator pause",
        pending_b2_count: 0,
      },
    ];
  }

  it("filters relays by default 12h window and emits structured JSON", async () => {
    const routes = healthyRoutes({
      [`GET ${relaysPath}`]: { relays: sampleRelays() },
      [`GET ${metricsPath}`]: { metrics: sampleMetrics },
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "digest", ["--json"]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.since, "12h");
      assert.equal(parsed.since_ms, 12 * hour);
      assert.deepEqual(parsed.summary, {
        total_in_window: 3,
        approved_count: 1,
        pending_b2_count: 1,
        pending_delivery_count: 1,
        alert_count: 1,
        failed_count: 1,
        paused_count: 0,
      });
      assert.deepEqual(parsed.approved.map((x) => x.issue_identifier), ["AGEN-31"]);
      assert.deepEqual(parsed.pending_deliveries.map((x) => x.issue_identifier), ["AGEN-31"]);
      assert.deepEqual(parsed.pending_b2.map((x) => x.issue_identifier), ["AGEN-33"]);
      assert.deepEqual(parsed.alerts.map((x) => x.issue_identifier), ["AGEN-34"]);
      assert.equal(parsed.avg_cost_usd_ticks, 2_500_000_000);
      assert.equal(parsed.metrics.total_cost_usd_ticks, 2_500_000_000);
    });
  });

  it("supports Nm, Nh, Nd windows and prints a concise Markdown digest", async () => {
    const routes = healthyRoutes({
      [`GET ${relaysPath}`]: { relays: sampleRelays() },
      [`GET ${metricsPath}`]: { metrics: sampleMetrics },
    });
    await withMock(routes, async (mock) => {
      const short = await bridge(mock, "digest", ["--since", "30m", "--json"]);
      assert.equal(short.code, 0, short.all);
      assert.deepEqual(JSON.parse(short.stdout).pending_b2.map((x) => x.issue_identifier), ["AGEN-33"]);
      assert.equal(JSON.parse(short.stdout).summary.total_in_window, 1);
      assert.equal(JSON.parse(short.stdout).avg_cost_usd_ticks, null);

      const twoDays = await bridge(mock, "digest", ["--since", "2d", "--json"]);
      assert.equal(twoDays.code, 0, twoDays.all);
      assert.equal(JSON.parse(twoDays.stdout).summary.total_in_window, 5);
      assert.equal(JSON.parse(twoDays.stdout).summary.paused_count, 1);
      assert.equal(JSON.parse(twoDays.stdout).avg_cost_usd_ticks, 1_250_000_000);

      const shortText = await bridge(mock, "digest", ["--since", "30m"]);
      assert.equal(shortText.code, 0, shortText.all);
      assert.match(shortText.stdout, /- Avg cost\/approved run: —/);

      const text = await bridge(mock, "digest", ["--since", "12h"]);
      assert.equal(text.code, 0, text.all);
      assert.match(text.stdout, /# Relay Digest \(last 12h\)/);
      assert.match(text.stdout, /## Pending B2 \(1\)/);
      assert.match(text.stdout, /AGEN-33/);
      assert.match(text.stdout, /## Alerts: Failed \/ Paused \(1\)/);
      assert.match(text.stdout, /AGEN-34/);
      assert.match(text.stdout, /## Pending Delivery \(1\)/);
      assert.match(text.stdout, /AGEN-31.*commit abc12345/);
      assert.match(text.stdout, /## Approved \(1\)/);
      assert.match(text.stdout, /Cost: \$0\.25/);
      assert.match(text.stdout, /- Avg cost\/approved run: \$0\.25/);
      assert.match(text.stdout, /Tokens: in 4200 \/ out 1300/);
      assert.doesNotMatch(text.stdout, /AGEN-32|AGEN-35/);
    });
  });

  it("rejects invalid --since values before making any API request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      for (const bad of ["0h", "-1h", "abc", "12x", ""]) {
        const result = await bridge(mock, "digest", ["--since", bad]);
        assert.equal(result.code, 2, bad);
        assert.match(result.stderr, /--since/);
      }
      assert.equal(mock.requests.length, 0);
    });
  });
});

describe("onboard", () => {
  function makeFixture(name, files) {
    const dir = join(sandbox, `onboard-${name}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return dir;
  }

  function initGitRepo(dir, initialFiles = { "README.md": "# fixture\n" }) {
    mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(initialFiles)) {
      const full = join(dir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Fixture User"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "fixture@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
    return {
      branch: execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(),
      sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(),
    };
  }

  it("detects Go, Node (pnpm/yarn/npm), Python (pip/poetry/uv), Rust, Make, mixed, monorepo and unknown stacks", () => {
    const goDir = makeFixture("go", { "go.mod": "module example.com/app\n\ngo 1.23\n" });
    const goDet = detectTechStack(goDir);
    assert.equal(goDet.kind, "go");
    assert.deepEqual(goDet.stacks, ["go"]);
    assert.equal(goDet.is_monorepo, false);
    const goRec = recommendTestCommands(goDet);
    assert.equal(goRec.focused_test_cmd, "go test ./...");
    assert.equal(goRec.full_test_cmd, "go vet ./... && go test ./...");

    const pnpmDir = makeFixture("node-pnpm", {
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "package.json": JSON.stringify({
        name: "app",
        scripts: { typecheck: "tsc", lint: "eslint .", test: `SECRET=${TOKEN} vitest run`, build: "vite build" },
      }),
    });
    const pnpmDet = detectTechStack(pnpmDir);
    assert.equal(pnpmDet.kind, "node");
    assert.equal(pnpmDet.package_manager, "pnpm");
    // Script values must never leak into the detection payload.
    assert.doesNotMatch(JSON.stringify(pnpmDet), new RegExp(TOKEN));
    const pnpmRec = recommendTestCommands(pnpmDet);
    assert.equal(pnpmRec.focused_test_cmd, "pnpm test");
    assert.equal(pnpmRec.full_test_cmd, "pnpm run typecheck && pnpm run lint && pnpm test && pnpm run build");

    const yarnDir = makeFixture("node-yarn", {
      "yarn.lock": "",
      "package.json": JSON.stringify({ name: "yarn-app", packageManager: "yarn@4.1.0", scripts: { test: "jest" } }),
    });
    const yarnRec = recommendTestCommands(detectTechStack(yarnDir));
    assert.equal(yarnRec.focused_test_cmd, "yarn test");
    assert.equal(yarnRec.full_test_cmd, "yarn test");

    const npmBareDir = makeFixture("node-npm-bare", {
      "package-lock.json": "{}",
      "package.json": JSON.stringify({ name: "bare" }),
    });
    const npmBareRec = recommendTestCommands(detectTechStack(npmBareDir));
    assert.equal(npmBareRec.focused_test_cmd, "npm test");
    assert.ok(npmBareRec.notes.some((n) => /no test\/typecheck\/lint\/build script/.test(n)));

    const pyPoetryDir = makeFixture("py-poetry", {
      "pyproject.toml": "[tool.poetry]\nname = \"svc\"\n[tool.ruff]\nline-length = 100\n",
      "poetry.lock": "",
    });
    const pyPoetryDet = detectTechStack(pyPoetryDir);
    assert.equal(pyPoetryDet.kind, "python");
    const pyPoetryRec = recommendTestCommands(pyPoetryDet);
    assert.equal(pyPoetryRec.focused_test_cmd, "poetry run pytest");
    assert.equal(pyPoetryRec.full_test_cmd, "poetry run ruff check . && poetry run pytest");

    const pyUvDir = makeFixture("py-uv", {
      "pyproject.toml": "[project]\nname = \"uvsvc\"\n",
      "uv.lock": "",
    });
    const pyUvRec = recommendTestCommands(detectTechStack(pyUvDir));
    assert.equal(pyUvRec.focused_test_cmd, "uv run pytest");
    assert.equal(pyUvRec.full_test_cmd, "uv run pytest");

    const pyReqDir = makeFixture("py-req", {
      "requirements.txt": "pytest==8.0.0\n",
    });
    const pyReqRec = recommendTestCommands(detectTechStack(pyReqDir));
    assert.equal(pyReqRec.focused_test_cmd, "pytest");
    assert.equal(pyReqRec.full_test_cmd, "pytest");

    const rustDir = makeFixture("rust", {
      "Cargo.toml": "[package]\nname = \"cli\"\nversion = \"0.1.0\"\n",
    });
    const rustRec = recommendTestCommands(detectTechStack(rustDir));
    assert.equal(rustRec.focused_test_cmd, "cargo test");
    assert.equal(rustRec.full_test_cmd, "cargo check --all-targets && cargo test");

    const rustWsDir = makeFixture("rust-ws", {
      "Cargo.toml": "[workspace]\nmembers = [\"crates/a\"]\n",
    });
    const rustWsDet = detectTechStack(rustWsDir);
    assert.equal(rustWsDet.is_monorepo, true);
    const rustWsRec = recommendTestCommands(rustWsDet);
    assert.equal(rustWsRec.focused_test_cmd, "cargo test --workspace");
    assert.equal(rustWsRec.full_test_cmd, "cargo check --workspace --all-targets && cargo test --workspace");

    const makeDir = makeFixture("make", {
      Makefile: ".PHONY: test check build\n\ntest:\n\techo ok\ncheck:\n\techo check\nbuild:\n\techo build\n",
    });
    const makeDet = detectTechStack(makeDir);
    assert.equal(makeDet.kind, "make");
    assert.deepEqual(makeDet.makefile.targets, ["test", "check", "build"]);
    const makeRec = recommendTestCommands(makeDet);
    assert.equal(makeRec.focused_test_cmd, "make test");
    assert.equal(makeRec.full_test_cmd, "make check");

    const monoDir = makeFixture("monorepo", {
      "Makefile": ".PHONY: test check\ntest:\n\techo t\ncheck:\n\techo c\n",
      "server/go.mod": "module example.com/server\n",
      "web/pnpm-lock.yaml": "",
      "web/package.json": JSON.stringify({ name: "web", scripts: { test: "vitest", build: "next build" } }),
      "api/requirements.txt": "pytest\n",
      "node_modules/ignored/go.mod": "module ignored\n",
      ".hidden/Cargo.toml": "[package]\nname = \"hidden\"\n",
    });
    const monoDet = detectTechStack(monoDir);
    assert.equal(monoDet.kind, "mixed");
    assert.equal(monoDet.is_monorepo, true);
    assert.deepEqual(monoDet.stacks, ["python", "go", "node"]);
    const monoRec = recommendTestCommands(monoDet);
    assert.equal(monoRec.focused_test_cmd, "(cd api && pytest) && (cd server && go test ./...) && (cd web && pnpm test)");
    assert.equal(
      monoRec.full_test_cmd,
      "(cd api && pytest) && (cd server && go vet ./... && go test ./...) && (cd web && pnpm test && pnpm run build)",
    );
    assert.ok(monoRec.notes.some((n) => /Makefile also defines target\(s\): test, check/.test(n)));

    const unknownDir = makeFixture("unknown", { "README.md": "hello\n" });
    const unknownDet = detectTechStack(unknownDir);
    assert.equal(unknownDet.kind, "unknown");
    assert.deepEqual(unknownDet.stacks, []);
    const unknownRec = recommendTestCommands(unknownDet);
    assert.equal(unknownRec.focused_test_cmd, null);
    assert.equal(unknownRec.full_test_cmd, null);
    assert.ok(unknownRec.notes.length > 0);
  });

  it("renders a standard 6-section task brief template with ask dispatch example", () => {
    const detection = { kind: "go", stacks: ["go"], package_manager: null, entries: [{ stack: "go", path: ".", manifest: "go.mod" }] };
    const recommendations = { focused_test_cmd: "go test ./...", full_test_cmd: "go vet ./... && go test ./..." };
    const { brief, ask_command } = renderOnboardBrief({
      projectTitle: "My App",
      targetDir: "/srv/wt/my-app/feat",
      baseRepo: "/srv/my-app",
      isWorktree: true,
      branch: "dock/feat",
      commitSha: "0123456789abcdef",
      detection,
      recommendations,
      relayTeam: {
        agents: {
          relay_manager: MANAGER,
          relay_lead: LEAD,
          relay_coder: CODER,
          relay_reviewer: REVIEWER,
        },
      },
    });
    for (let i = 1; i <= 6; i++) {
      assert.match(brief, new RegExp(`^## ${i}\\. `, "m"));
    }
    assert.match(brief, /My App/);
    assert.match(brief, /\/srv\/wt\/my-app\/feat/);
    assert.match(brief, /主仓库 `\/srv\/my-app`/);
    assert.match(brief, /dock\/feat/);
    assert.match(brief, /01234567/);
    assert.match(brief, /go test \.\//);
    assert.match(brief, new RegExp(LEAD.id));
    assert.match(brief, new RegExp(CODER.id));
    assert.match(brief, new RegExp(REVIEWER.id));
    assert.match(ask_command, /^node scripts\/dock-bridge\.mjs ask /);
    assert.match(ask_command, new RegExp(`--to ${MANAGER.id}`));
    assert.match(ask_command, /--project 'My App'/);
  });

  it("supports --dry-run offline without credentials, writes, or worktree creation", async () => {
    const repo = join(sandbox, "onboard-dry-git");
    rmSync(repo, { recursive: true, force: true });
    const git = initGitRepo(repo, { "go.mod": "module example.com/dry\n" });

    const offline = await runBridge(["onboard", "--repo", repo, "--project", "DryProj", "--create-worktree", "wt-1", "--dry-run", "--json"]);
    assert.equal(offline.code, 0, offline.all);
    const parsed = JSON.parse(offline.stdout);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.project.title, "DryProj");
    assert.equal(parsed.detection.kind, "go");
    assert.equal(parsed.recommendations.focused_test_cmd, "go test ./...");
    assert.equal(parsed.worktree.planned, true);
    assert.equal(parsed.worktree.created, false);
    assert.equal(parsed.worktree.path, join(runtimeHome, "worktrees", "DryProj", "wt-1"));
    assert.equal(existsSync(parsed.worktree.path), false);
    assert.equal(parsed.git.short_sha, git.sha.slice(0, 8));
    assert.match(parsed.brief, /## 1\. 工作区与红线/);
    assert.match(parsed.brief, /## 6\. 测试与验收契约/);
    assert.match(parsed.ask_command, /dock-bridge\.mjs ask/);

    await withMock(healthyRoutes(), async (mock) => {
      const text = await bridge(mock, "onboard", ["--repo", repo, "--dry-run"]);
      assert.equal(text.code, 0, text.all);
      assert.equal(mock.requests.length, 0);
      assert.match(text.stdout, /# Dock Onboard \(dry-run\)/);
      assert.match(text.stdout, /## 6-Section Task Brief Template/);
      assert.match(text.stdout, /## Quick Dispatch Command/);
    });
  });

  it("creates an isolated git worktree, creates a project, binds in_place, and checks relay team readiness", async () => {
    const repo = join(sandbox, "onboard-live-git");
    rmSync(repo, { recursive: true, force: true });
    const git = initGitRepo(repo, {
      "pnpm-lock.yaml": "",
      "package.json": JSON.stringify({ name: "ext", scripts: { test: "vitest run", typecheck: "tsc" } }),
    });
    const expectedWorktree = join(runtimeHome, "worktrees", "ExtApp", "feat-1");
    const newProjectId = "55555555-5555-4555-8555-555555555555";
    const routes = healthyRoutes({
      "GET /api/projects": { projects: [], total: 0, has_more: false },
      "POST /api/projects": (req) => [201, { id: newProjectId, title: req.body.title }],
      [`POST /api/projects/${newProjectId}/resources`]: [201, { id: "res-ext-1" }],
      "GET /api/agents": [MANAGER, CODER, { ...REVIEWER, runtime_bound: false }],
    });

    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "onboard", [
        "--repo",
        repo,
        "--project",
        "ExtApp",
        "--create-worktree",
        "feat-1",
        "--json",
      ]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.dry_run, false);
      assert.equal(parsed.project.id, newProjectId);
      assert.equal(parsed.project.created, true);
      assert.equal(parsed.worktree.created, true);
      assert.equal(parsed.worktree.path, expectedWorktree);
      assert.equal(parsed.worktree.branch, "dock/feat-1");
      assert.equal(existsSync(expectedWorktree), true);

      // Original repo must remain untouched on main at its original commit.
      const mainBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const mainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const mainStatus = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim();
      assert.equal(mainBranch, git.branch);
      assert.equal(mainSha, git.sha);
      assert.equal(mainStatus, "");

      const resourcePost = mock.seen("POST", `/api/projects/${newProjectId}/resources`)[0].body;
      assert.equal(resourcePost.resource_type, "local_directory");
      assert.deepEqual(resourcePost.resource_ref, {
        local_path: expectedWorktree,
        daemon_id: "daemon-1",
        execution_mode: "in_place",
      });
      assert.equal(parsed.binding.attached, true);
      assert.equal(parsed.binding.execution_mode, "in_place");
      assert.equal(parsed.relay_team.ready, false);
      assert.deepEqual(parsed.relay_team.missing, ["relay_lead"]);
      assert.deepEqual(parsed.relay_team.unbound, ["relay_reviewer"]);
      assert.match(parsed.brief, new RegExp(CODER.id));
      assert.match(parsed.ask_command, new RegExp(`--to ${MANAGER.id}`));
      assert.doesNotMatch(result.all, new RegExp(TOKEN));
    });

    // Re-running is idempotent: reuses project, worktree, and existing attachment.
    const reuseRoutes = healthyRoutes({
      "GET /api/projects": { projects: [{ id: newProjectId, title: "ExtApp" }], total: 1, has_more: false },
      [`GET /api/projects/${newProjectId}/resources`]: {
        resources: [{ id: "res-ext-1", resource_type: "local_directory", resource_ref: { local_path: expectedWorktree, daemon_id: "daemon-1", execution_mode: "in_place" } }],
        total: 1,
      },
    });
    await withMock(reuseRoutes, async (mock) => {
      const result = await bridge(mock, "onboard", [
        "--repo",
        repo,
        "--project",
        "ExtApp",
        "--create-worktree",
        "feat-1",
        "--json",
      ]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.project.created, false);
      assert.equal(parsed.worktree.created, false);
      assert.equal(parsed.binding.attached, false);
      assert.equal(parsed.relay_team.ready, true);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("refuses invalid worktree slugs, non-git worktree requests, and ambiguous daemons before mutating state", async () => {
    const plainDir = makeFixture("not-git", { "go.mod": "module example.com/plain\n" });
    const gitRepo = join(sandbox, "onboard-guard-git");
    rmSync(gitRepo, { recursive: true, force: true });
    initGitRepo(gitRepo, { "go.mod": "module example.com/guard\n" });

    await withMock(healthyRoutes(), async (mock) => {
      for (const badSlug of ["../escape", "a/b", "..", ".hidden"]) {
        const res = await bridge(mock, "onboard", ["--repo", gitRepo, "--create-worktree", badSlug, "--dry-run"]);
        assert.equal(res.code, 2, badSlug);
        assert.match(res.stderr, /invalid --create-worktree slug/);
      }

      const nonGit = await bridge(mock, "onboard", ["--repo", plainDir, "--create-worktree", "wt-x", "--dry-run"]);
      assert.equal(nonGit.code, 2);
      assert.match(nonGit.stderr, /requires --repo to be a git repository/);

      const missingRepo = await bridge(mock, "onboard", ["--repo", join(sandbox, "does-not-exist"), "--dry-run"]);
      assert.equal(missingRepo.code, 1);
      assert.match(missingRepo.stderr, /is not a directory/);
      assert.equal(mock.requests.length, 0);
    });

    const ambiguousWt = join(runtimeHome, "worktrees", "GuardProj", "wt-ambig");
    const ambiguousRoutes = healthyRoutes({
      "GET /api/projects": { projects: [], total: 0, has_more: false },
      "GET /api/runtimes": [RUNTIME, { ...RUNTIME, id: "bbbbbbbb-0000-4000-8000-000000000002", daemon_id: "daemon-2" }],
    });
    await withMock(ambiguousRoutes, async (mock) => {
      const res = await bridge(mock, "onboard", ["--repo", gitRepo, "--project", "GuardProj", "--create-worktree", "wt-ambig"]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /2 daemons are online/);
      assert.equal(existsSync(ambiguousWt), false);
      assert.deepEqual(mock.writes(), []);
    });
  });

  it("redacts tokens and database URLs echoed by server errors during onboard", async () => {
    const repo = makeFixture("redact", { "go.mod": "module example.com/redact\n" });
    const routes = healthyRoutes({
      "GET /api/projects": [500, { error: `failed with Bearer ${TOKEN} and ${DB_URL}` }],
    });
    await withMock(routes, async (mock) => {
      const res = await bridge(mock, "onboard", ["--repo", repo, "--project", "RedactProj"]);
      assert.equal(res.code, 1);
      assert.doesNotMatch(res.all, new RegExp(TOKEN));
      assert.doesNotMatch(res.all, /fixture_pw|fixture_user/);
      assert.match(res.all, /\[redacted\]/);
    });
  });
});

describe("release-notes", () => {
  const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
  const hour = 3_600_000;
  const minute = 60_000;
  const relaysPath = `/api/workspaces/${WS.id}/relays`;

  function sampleRelays() {
    return [
      {
        id: "rn-1",
        issue_identifier: "AGEN-41",
        issue_title: "Add release notes generator",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(30 * minute),
        last_summary: "Implemented changelog and PR output.",
        delivery: {
          status: "delivered",
          commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
          branch: "selfdev/wave6-rn",
          diff_stat: "scripts/dock-bridge.mjs | 80 ++++\n1 file changed, 80 insertions(+)",
          test_summary: "node --test scripts/dock-bridge.test.mjs passed",
          dirty_files: [],
        },
      },
      {
        id: "rn-2",
        issue_identifier: "AGEN-42",
        issue_title: "Add Playwright visualization regressions",
        stage: "approved",
        round: 2,
        max_total_rounds: 10,
        updated_at: isoAgo(2 * hour),
        last_summary: "Covered DAG, queue, digest, analytics, and delivery card.",
        delivery: {
          status: "pending_review",
          commit_sha: "1234567890abcdef1234567890abcdef12345678",
          branch: "selfdev/wave6-e2e",
          diff_stat: "e2e/issue-relay-visualizations.spec.ts | 200 ++++++\n1 file changed, 200 insertions(+)",
          test_summary: "playwright --list passed",
          dirty_files: ["tmp/leftover.log"],
        },
      },
      {
        id: "rn-old",
        issue_identifier: "AGEN-10",
        issue_title: "Outside 12h window",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(20 * hour),
        delivery: {
          status: "delivered",
          commit_sha: "old0000011112222",
          branch: "main",
          test_summary: "ok",
          dirty_files: [],
        },
      },
      {
        id: "rn-coding",
        issue_identifier: "AGEN-43",
        issue_title: "Still coding, must be excluded",
        stage: "coding",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(10 * minute),
      },
      {
        id: "rn-no-delivery",
        issue_identifier: "AGEN-44",
        issue_title: "Approved without delivery metadata",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(45 * minute),
        delivery: null,
      },
    ];
  }

  it("generates Chinese changelog by default with --since filtering", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: sampleRelays() } }), async (mock) => {
      const result = await bridge(mock, "release-notes");
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /# Changelog（近 12h）/);
      assert.match(result.stdout, /### 改动摘要（3 项）/);
      assert.match(result.stdout, /AGEN-41/);
      assert.match(result.stdout, /abcdef12/);
      assert.match(result.stdout, /selfdev\/wave6-rn/);
      assert.match(result.stdout, /已签收/);
      assert.match(result.stdout, /AGEN-42/);
      assert.match(result.stdout, /未提交文件（1）：tmp\/leftover\.log/);
      assert.match(result.stdout, /AGEN-44/);
      assert.match(result.stdout, /无提交/);
      assert.match(result.stdout, /### 验证清单/);
      assert.match(result.stdout, /- \[x\] \*\*AGEN-41\*\*/);
      assert.match(result.stdout, /- \[ \] \*\*AGEN-42\*\*/);
      assert.doesNotMatch(result.stdout, /AGEN-10|AGEN-43/);
      assert.equal(mock.seen("GET", relaysPath).length, 1);
    });
  });

  it("supports English changelog and PR formats for zh and en", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: sampleRelays() } }), async (mock) => {
      const enChangelog = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "en", "--format", "changelog"]);
      assert.equal(enChangelog.code, 0, enChangelog.all);
      assert.match(enChangelog.stdout, /# Changelog \(last 12h\)/);
      assert.match(enChangelog.stdout, /### Changes \(3\)/);
      assert.match(enChangelog.stdout, /### Verification Checklist/);
      assert.match(enChangelog.stdout, /Summary: Implemented changelog and PR output\./);
      assert.match(enChangelog.stdout, /Uncommitted files \(1\): tmp\/leftover\.log/);

      const enPr = await bridge(mock, "release-notes", ["--since", "1h", "--lang", "en", "--format", "pr"]);
      assert.equal(enPr.code, 0, enPr.all);
      assert.match(enPr.stdout, /## Release Summary \(last 1h\)/);
      assert.match(enPr.stdout, /### Changes \(2\)/);
      assert.match(enPr.stdout, /### Commits & Branches/);
      assert.match(enPr.stdout, /Clean working tree/);
      assert.match(enPr.stdout, /Delivery signed off/);
      assert.doesNotMatch(enPr.stdout, /AGEN-42/);

      const zhPr = await bridge(mock, "release-notes", ["--since", "2d", "--lang", "zh", "--format", "pr"]);
      assert.equal(zhPr.code, 0, zhPr.all);
      assert.match(zhPr.stdout, /## 变更说明（近 2d）/);
      assert.match(zhPr.stdout, /### 改动摘要（4 项）/);
      assert.match(zhPr.stdout, /### 提交与分支/);
      assert.match(zhPr.stdout, /AGEN-10/);
      assert.doesNotMatch(zhPr.stdout, /AGEN-43/);
    });
  });

  it("emits structured JSON including redacted markdown", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: sampleRelays() } }), async (mock) => {
      const result = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "en", "--format", "pr", "--json"]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.since, "12h");
      assert.equal(parsed.since_ms, 12 * hour);
      assert.equal(parsed.lang, "en");
      assert.equal(parsed.format, "pr");
      assert.equal(parsed.count, 3);
      assert.deepEqual(
        parsed.items.map((item) => item.issue_identifier),
        ["AGEN-41", "AGEN-44", "AGEN-42"],
      );
      assert.equal(parsed.items[0].short_sha, "abcdef12");
      assert.equal(parsed.items[0].branch, "selfdev/wave6-rn");
      assert.equal(parsed.items[0].has_delivery_card, true);
      assert.equal(parsed.items[1].has_delivery_card, false);
      assert.match(parsed.markdown, /## Release Summary \(last 12h\)/);
    });
  });

  it("handles an empty approved list gracefully in text and JSON", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: [] } }), async (mock) => {
      const zh = await bridge(mock, "release-notes", ["--lang", "zh"]);
      assert.equal(zh.code, 0, zh.all);
      assert.match(zh.stdout, /窗口内无已通过的接力交付/);

      const en = await bridge(mock, "release-notes", ["--lang", "en", "--format", "pr"]);
      assert.equal(en.code, 0, en.all);
      assert.match(en.stdout, /No approved relay deliveries in this window/);

      const json = await bridge(mock, "release-notes", ["--json"]);
      assert.equal(json.code, 0, json.all);
      const parsed = JSON.parse(json.stdout);
      assert.equal(parsed.count, 0);
      assert.deepEqual(parsed.items, []);
    });
  });

  it("supports the mr format with the 4-section MR description in zh and en", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: sampleRelays() } }), async (mock) => {
      const zh = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "zh", "--format", "mr"]);
      assert.equal(zh.code, 0, zh.all);
      assert.match(zh.stdout, /^### MR 描述（Why \/ What & How \/ Impact \/ Verification）$/m);
      assert.match(zh.stdout, /统计窗口：\S+ -> \S+ · 已通过交付：3/);
      assert.match(
        zh.stdout,
        /- \*\*Why\*\*：本批交付涵盖 \*\*AGEN-41\*\*（Add release notes generator）、\*\*AGEN-44\*\*（Approved without delivery metadata）、\*\*AGEN-42\*\*（Add Playwright visualization regressions）/,
      );
      assert.match(zh.stdout, /\*\*AGEN-41\*\* Add release notes generator \(R1\/10\) · `abcdef12` · `selfdev\/wave6-rn`/);
      assert.match(zh.stdout, /- 摘要：Implemented changelog and PR output\./);
      assert.match(zh.stdout, /- 变更统计：1 file changed, 80 insertions\(\+\)/);
      assert.match(zh.stdout, /- \*\*Impact\*\*：/);
      assert.match(zh.stdout, /涉及分支：`selfdev\/wave6-rn`、`selfdev\/wave6-e2e`/);
      assert.match(zh.stdout, /轮次统计：共 3 单 · 首轮通过 2 · 返工 \(R>1\) 1 · 平均 1\.3 轮/);
      assert.match(zh.stdout, /未提交文件警告：共 1 项未提交（\*\*AGEN-42\*\*（1 项：tmp\/leftover\.log））/);
      assert.match(zh.stdout, /- \*\*Verification\*\*：/);
      assert.match(zh.stdout, /- \[x\] \*\*AGEN-41\*\* — node --test scripts\/dock-bridge\.test\.mjs passed/);
      assert.match(zh.stdout, /- \[ \] \*\*AGEN-44\*\* — 未上报测试摘要/);
      assert.match(zh.stdout, /- \[x\] \*\*AGEN-42\*\* — playwright --list passed/);
      assert.match(zh.stdout, /- \[ \] 工作区存在未提交文件（共 1 项）/);
      assert.match(zh.stdout, /- \[x\] \*\*AGEN-41\*\* 交付卡已人工签收/);
      assert.match(zh.stdout, /- \[ \] \*\*AGEN-44\*\* 交付状态：无交付卡/);
      assert.match(zh.stdout, /- \[ \] \*\*AGEN-42\*\* 交付状态：待签收/);
      assert.match(zh.stdout, /\*\*AGEN-44\*\* Approved without delivery metadata \(R1\/10\) · 无提交/);
      assert.doesNotMatch(zh.stdout, /AGEN-10|AGEN-43/);

      const en = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "en", "--format", "mr"]);
      assert.equal(en.code, 0, en.all);
      assert.match(en.stdout, /^### MR Description \(Why \/ What & How \/ Impact \/ Verification\)$/m);
      assert.match(en.stdout, /Window: \S+ -> \S+ · Approved deliveries: 3/);
      assert.match(en.stdout, /- \*\*Why\*\*: This batch delivers \*\*AGEN-41\*\* \(Add release notes generator\)/);
      assert.match(en.stdout, /- \*\*What & How\*\*:/);
      assert.match(en.stdout, /- Summary: Implemented changelog and PR output\./);
      assert.match(en.stdout, /- Diff stat: 1 file changed, 80 insertions\(\+\)/);
      assert.match(en.stdout, /- \*\*Impact\*\*:/);
      assert.match(en.stdout, /- Branches: `selfdev\/wave6-rn`, `selfdev\/wave6-e2e`/);
      assert.match(en.stdout, /- Round stats: 3 approved · 2 first-pass · 1 reworked \(R>1\) · avg 1\.3 rounds/);
      assert.match(en.stdout, /- \*\*AGEN-44\*\* Diff stat: no diff stat/);
      assert.match(
        en.stdout,
        /Uncommitted files warning: 1 uncommitted file\(s\) \(\*\*AGEN-42\*\* \(1 file\(s\): tmp\/leftover\.log\)\)/,
      );
      assert.match(en.stdout, /- \*\*Verification\*\*:/);
      assert.match(en.stdout, /- \[x\] \*\*AGEN-41\*\* — node --test scripts\/dock-bridge\.test\.mjs passed/);
      assert.match(en.stdout, /- \[ \] \*\*AGEN-44\*\* — No test summary reported/);
      assert.match(en.stdout, /- \[x\] \*\*AGEN-42\*\* — playwright --list passed/);
      assert.match(en.stdout, /- \[ \] Uncommitted files remaining \(1\)/);
      assert.match(en.stdout, /- \[x\] \*\*AGEN-41\*\* Delivery signed off/);
      assert.match(en.stdout, /- \[ \] \*\*AGEN-44\*\* Delivery status: no delivery card/);
      assert.match(en.stdout, /- \[ \] \*\*AGEN-42\*\* Delivery status: pending_review/);
      assert.match(en.stdout, /\*\*AGEN-44\*\* Approved without delivery metadata \(R1\/10\) · no-commit/);

      const json = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "zh", "--format", "mr", "--json"]);
      assert.equal(json.code, 0, json.all);
      const parsed = JSON.parse(json.stdout);
      assert.equal(parsed.format, "mr");
      assert.equal(parsed.count, 3);
      assert.match(parsed.markdown, /### MR 描述（Why \/ What & How \/ Impact \/ Verification）/);
    });
  });

  it("handles an empty mr window and reports format mr in JSON", async () => {
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: [] } }), async (mock) => {
      const zh = await bridge(mock, "release-notes", ["--lang", "zh", "--format", "mr", "--json"]);
      assert.equal(zh.code, 0, zh.all);
      const parsed = JSON.parse(zh.stdout);
      assert.equal(parsed.format, "mr");
      assert.equal(parsed.count, 0);
      assert.match(parsed.markdown, /### MR 描述（Why \/ What & How \/ Impact \/ Verification）/);
      assert.match(parsed.markdown, /已通过交付：0/);
      assert.match(parsed.markdown, /- \*\*Why\*\*：窗口内暂无已通过的接力交付/);
      assert.match(parsed.markdown, /- \*\*Verification\*\*：\n  - \[ \] 窗口内暂无待验证的交付/);

      const en = await bridge(mock, "release-notes", ["--lang", "en", "--format", "mr"]);
      assert.equal(en.code, 0, en.all);
      assert.match(en.stdout, /### MR Description \(Why \/ What & How \/ Impact \/ Verification\)/);
      assert.match(en.stdout, /No approved relay deliveries in this window/);
      assert.match(en.stdout, /- \[ \] No deliveries to verify in this window/);
    });
  });

  it("evaluates MR test summaries against failure markers while treating zero failures as passing", async () => {
    const relays = [
      {
        id: "mr-zero",
        issue_identifier: "AGEN-71",
        issue_title: "Zero failure run",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(10 * minute),
        delivery: {
          status: "delivered",
          commit_sha: "aaaaaaa11111111",
          branch: "feat/zero",
          diff_stat: "1 file changed, 1 insertion(+)",
          test_summary: "PASS (10 tests, 0 failed, 0 errors)",
          dirty_files: [],
        },
      },
      {
        id: "mr-env",
        issue_identifier: "AGEN-72",
        issue_title: "Blocked full test",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(20 * minute),
        delivery: {
          status: "delivered",
          commit_sha: "bbbbbbb22222222",
          branch: "feat/env",
          diff_stat: "1 file changed, 2 insertions(+)",
          test_summary: "FULL_TEST: ENV_BLOCKED",
          dirty_files: [],
        },
      },
      {
        id: "mr-failed",
        issue_identifier: "AGEN-73",
        issue_title: "Failing run",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(30 * minute),
        delivery: {
          status: "delivered",
          commit_sha: "ccccccc33333333",
          branch: "feat/fail",
          diff_stat: "1 file changed, 3 insertions(+)",
          test_summary: "2 failed",
          dirty_files: [],
        },
      },
      {
        id: "mr-error",
        issue_identifier: "AGEN-74",
        issue_title: "Single error run",
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(40 * minute),
        delivery: {
          status: "delivered",
          commit_sha: "ddddddd44444444",
          branch: "feat/error",
          diff_stat: "1 file changed, 4 insertions(+)",
          test_summary: "PASS (12 tests, 1 error)",
          dirty_files: [],
        },
      },
    ];
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays } }), async (mock) => {
      const result = await bridge(mock, "release-notes", ["--since", "12h", "--lang", "en", "--format", "mr"]);
      assert.equal(result.code, 0, result.all);
      assert.match(result.stdout, /- \[x\] \*\*AGEN-71\*\* — PASS \(10 tests, 0 failed, 0 errors\)/);
      assert.match(result.stdout, /- \[ \] \*\*AGEN-72\*\* — FULL_TEST: ENV_BLOCKED/);
      assert.match(result.stdout, /- \[ \] \*\*AGEN-73\*\* — 2 failed/);
      assert.match(result.stdout, /- \[ \] \*\*AGEN-74\*\* — PASS \(12 tests, 1 error\)/);
      assert.match(result.stdout, /- \[x\] Clean working tree \(no uncommitted files\)/);
    });
  });

  it("redacts tokens, Bearer headers, JSON secrets, and database URLs from text and JSON output", async () => {
    const leakyRelays = [
      {
        id: "rn-secret",
        issue_identifier: "AGEN-99",
        issue_title: `Leaky title ${TOKEN}`,
        stage: "approved",
        round: 1,
        max_total_rounds: 10,
        updated_at: isoAgo(5 * minute),
        last_summary: `Connected to ${DB_URL} with Bearer ${TOKEN}`,
        delivery: {
          status: "pending_review",
          commit_sha: "deadbeef12345678",
          branch: "feat/secret",
          diff_stat: `{"api_key":"super_secret_val"}\n1 file changed, 1 insertion(+)`,
          test_summary: `passed with ${DB_URL}`,
          dirty_files: [`leak-${TOKEN}.env`],
        },
      },
    ];
    await withMock(healthyRoutes({ [`GET ${relaysPath}`]: { relays: leakyRelays } }), async (mock) => {
      for (const args of [
        [],
        ["--lang", "en", "--format", "pr"],
        ["--lang", "zh", "--format", "mr"],
        ["--lang", "en", "--format", "mr"],
        ["--json"],
        ["--format", "mr", "--json"],
      ]) {
        const result = await bridge(mock, "release-notes", args);
        assert.equal(result.code, 0, result.all);
        assert.doesNotMatch(result.all, new RegExp(TOKEN));
        assert.doesNotMatch(result.all, /fixture_pw|fixture_user|super_secret_val/);
        assert.match(result.all, /\[redacted\]/);
      }
    });
  });

  it("rejects invalid --since, --lang, and --format before any API request", async () => {
    await withMock(healthyRoutes(), async (mock) => {
      for (const args of [
        ["--since", "0h"],
        ["--since", "bad"],
        ["--lang", "fr"],
        ["--format", "html"],
      ]) {
        const result = await bridge(mock, "release-notes", args);
        assert.equal(result.code, 2, args.join(" "));
      }
      assert.equal(mock.requests.length, 0);
    });
  });
});

// ------------------------------------------------------------ ssh-runtime ---

const EXPECTED_SSH_ARGS_PREFIX = [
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
];
const EXPECTED_SSH_FLAGS_STR = EXPECTED_SSH_ARGS_PREFIX.join(" ");

describe("ssh-runtime", () => {
  it("shows ssh-runtime in --help and validates sub-actions", async () => {
    const help = await runBridge(["ssh-runtime", "--help"]);
    assert.equal(help.code, 0, help.all);
    assert.match(help.stdout, /ssh-runtime/);

    for (const args of [
      ["ssh-runtime"],
      ["ssh-runtime", "unknown-action"],
      ["ssh-runtime", "render", "extra"],
    ]) {
      const result = await runBridge(args);
      assert.equal(result.code, 2, `${args.join(" ")}: ${result.all}`);
    }
  });

  it("blocks SSH option injection, path traversal, and invalid hosts", async () => {
    const badHosts = [
      "-oProxyCommand=id",
      "--bad",
      "host;rm",
      "host name",
      "a/b",
      "..",
      ".",
      "",
      " example-gpu-box",
      "host\"quote",
      "host$HOME",
    ];
    for (const bad of badHosts) {
      assert.throws(() => validateSshHost(bad), (err) => err?.code === 2, `validateSshHost(${JSON.stringify(bad)})`);
    }

    for (const bad of ["-oProxyCommand=id", "--bad", "host;rm", "host name", "a/b", "..", "."]) {
      const result = await runBridge(["ssh-runtime", "render", `--host=${bad}`]);
      assert.equal(result.code, 2, `render --host=${bad}: ${result.all}`);
    }
    const separateFlag = await runBridge(["ssh-runtime", "render", "--host", "-oProxyCommand=id"]);
    assert.equal(separateFlag.code, 2, separateFlag.all);

    const missingHost = await runBridge(["ssh-runtime", "render"]);
    assert.equal(missingHost.code, 2, missingHost.all);
  });

  it("validates port boundaries and platform values", async () => {
    assert.equal(validatePort(undefined, "local-port"), 18372);
    assert.equal(validatePort("1", "local-port"), 1);
    assert.equal(validatePort("65535", "remote-port"), 65535);

    for (const bad of ["0", "65536", "-1", "abc", "18.5", ""]) {
      assert.throws(() => validatePort(bad, "local-port"), (err) => err?.code === 2, `validatePort(${JSON.stringify(bad)})`);
      const result = await runBridge(["ssh-runtime", "render", "--host", "example-gpu-box", `--local-port=${bad}`]);
      assert.equal(result.code, 2, `local-port=${bad}: ${result.all}`);
      const remoteResult = await runBridge(["ssh-runtime", "render", "--host", "example-gpu-box", `--remote-port=${bad}`]);
      assert.equal(remoteResult.code, 2, `remote-port=${bad}: ${remoteResult.all}`);
    }

    const badPlatform = await runBridge(["ssh-runtime", "render", "--host", "example-gpu-box", "--platform", "win32"]);
    assert.equal(badPlatform.code, 2, badPlatform.all);
  });

  it("renders valid macOS launchd plist and Linux systemd unit with required keepalive options", () => {
    const darwin = renderSshRuntimeArtifacts({
      host: "user@example-gpu-box",
      localPort: "19001",
      remotePort: "19002",
      platform: "darwin",
    });
    assert.equal(darwin.platform, "darwin");
    assert.deepEqual(darwin.config.ssh_args, [
      ...EXPECTED_SSH_ARGS_PREFIX,
      "-R",
      "127.0.0.1:19002:127.0.0.1:19001",
      "user@example-gpu-box",
    ]);
    assert.match(darwin.service_content, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(darwin.service_content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(darwin.service_content, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(darwin.service_content, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
    assert.match(darwin.service_content, /<string>\/usr\/bin\/ssh<\/string>/);
    for (const arg of darwin.config.ssh_args) {
      assert.ok(darwin.service_content.includes(`<string>${arg}</string>`), `missing plist arg: ${arg}`);
    }

    const linux = renderSshRuntimeArtifacts({
      host: "remote-host",
      localPort: "18372",
      remotePort: "18372",
      platform: "linux",
    });
    assert.equal(linux.platform, "linux");
    assert.match(linux.service_content, /^Restart=always$/m);
    assert.match(linux.service_content, /^RestartSec=5$/m);
    assert.match(linux.service_content, /^Environment="AUTOSSH_GATETIME=0"$/m);
    assert.ok(
      linux.service_content.includes(
        `ExecStart=/usr/bin/ssh ${EXPECTED_SSH_FLAGS_STR} -R 127.0.0.1:18372:127.0.0.1:18372 remote-host`,
      ),
      `unexpected ExecStart in:\n${linux.service_content}`,
    );
  });

  it("renders a bash-valid manage.sh with ssh_retry (5x), actions, and container setsid fallback", () => {
    const { manage_script: script } = renderSshRuntimeArtifacts({
      host: "example-gpu-box",
      localPort: "18372",
      remotePort: "18372",
      platform: "linux",
    });
    assert.match(script, /^#!\/usr\/bin\/env bash\nset -euo pipefail/m);
    assert.match(script, /ssh_retry\(\)/);
    assert.match(script, /max_attempts=5/);
    for (const action of ["status", "verify", "start-remote", "stop-remote"]) {
      assert.match(script, new RegExp(`\\b${action}\\)`), `missing action ${action}`);
    }
    assert.match(script, /systemctl --user/);
    assert.match(script, /systemctl --user show-environment/);
    assert.match(script, /setsid .* <\/dev\/null >.* 2>&1 &/);

    const tmp = mkdtempSync(join(tmpdir(), "dock-bridge-ssh-script-"));
    try {
      const scriptPath = join(tmp, "manage.sh");
      writeFileSync(scriptPath, script, { mode: 0o755 });
      execFileSync("bash", ["-n", scriptPath]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("replays buffered script on retry, quotes remote args, expands remote HOME, and handles degraded systemd", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dock-bridge-ssh-fake-")));
    try {
      const localBin = join(tmp, "local-bin");
      const remoteBin = join(tmp, "remote-bin");
      const localHome = join(tmp, "local-home");
      const remoteHome = join(tmp, "remote-home");
      const workDir = join(tmp, "cwd");
      const captureDir = join(tmp, "capture");
      for (const dir of [localBin, remoteBin, localHome, remoteHome, workDir, captureDir]) {
        mkdirSync(dir, { recursive: true });
      }

      const { manage_script: script } = renderSshRuntimeArtifacts({
        host: "example-gpu-box",
        localPort: "18372",
        remotePort: "18372",
        platform: "darwin",
      });
      const scriptPath = join(tmp, "manage.sh");
      writeFileSync(scriptPath, script, { mode: 0o755 });

      const fakeLaunchctl = join(localBin, "launchctl");
      writeFileSync(fakeLaunchctl, "#!/usr/bin/env bash\necho fake-launchctl\n", { mode: 0o755 });

      // 1) Retry preserves the full script across attempts (pipe-backed heredoc regression).
      const retryAttemptFile = join(captureDir, "attempt");
      const retrySsh = join(localBin, "ssh");
      writeFileSync(
        retrySsh,
        `#!/usr/bin/env bash
set -euo pipefail
count=0
if [[ -f "${retryAttemptFile}" ]]; then
  count="$(cat "${retryAttemptFile}")"
fi
count=$((count + 1))
echo "$count" > "${retryAttemptFile}"
cat > "${captureDir}/stdin-$count"
if [[ "$count" -eq 1 ]]; then
  exit 255
fi
exit 0
`,
        { mode: 0o755 },
      );

      const retryRes = await new Promise((resolve, reject) => {
        const child = spawn(scriptPath, ["verify"], {
          cwd: workDir,
          env: { PATH: `${localBin}:/usr/bin:/bin`, HOME: localHome },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(retryRes.code, 0, retryRes.stderr);
      assert.equal(readFileSync(retryAttemptFile, "utf8").trim(), "2");
      const stdin1 = readFileSync(join(captureDir, "stdin-1"), "utf8");
      const stdin2 = readFileSync(join(captureDir, "stdin-2"), "utf8");
      assert.ok(stdin1.length > 0, "attempt 1 must receive remote script");
      assert.equal(stdin2, stdin1, "attempt 2 must receive the identical buffered script");

      // 2) start-remote quotes "multica daemon start" as a single $3 and expands remote $HOME.
      const setsidLog = join(captureDir, "setsid-args.txt");
      const joinedCmdLog = join(captureDir, "joined-cmd.txt");
      const fakeSetsid = join(remoteBin, "setsid");
      writeFileSync(
        fakeSetsid,
        `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${setsidLog}"
`,
        { mode: 0o755 },
      );

      // Mimic OpenSSH: concatenate args after "-- <host>" with spaces for remote sh -c.
      writeFileSync(
        retrySsh,
        `#!/usr/bin/env bash
set -euo pipefail
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--" ]]; then
    shift
    shift
    break
  fi
  shift
done
remote_cmd="$*"
printf '%s\\n' "$remote_cmd" > "${joinedCmdLog}"
env -i HOME="$FAKE_REMOTE_HOME" PATH="$FAKE_REMOTE_PATH" sh -c "$remote_cmd"
`,
        { mode: 0o755 },
      );

      const startRes = await new Promise((resolve, reject) => {
        const child = spawn(scriptPath, ["start-remote"], {
          cwd: workDir,
          env: {
            PATH: `${localBin}:/usr/bin:/bin`,
            HOME: localHome,
            FAKE_REMOTE_HOME: remoteHome,
            FAKE_REMOTE_PATH: `${remoteBin}:/usr/bin:/bin`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(startRes.code, 0, `${startRes.stdout}\n${startRes.stderr}`);
      const expectedRemoteStateDir = join(remoteHome, ".local/share/agentrelaydock/ssh-runtime-remote");
      assert.ok(startRes.stdout.includes("started via setsid fallback"), startRes.stdout);
      assert.ok(startRes.stdout.includes(`log=${join(expectedRemoteStateDir, "daemon.log")}`), startRes.stdout);
      assert.equal(startRes.stdout.includes(localHome), false, `must not leak local HOME: ${startRes.stdout}`);
      assert.equal(existsSync(join(expectedRemoteStateDir, "daemon.pid")), true);
      assert.equal(existsSync(join(localHome, ".local/share/agentrelaydock")), false);
      assert.deepEqual(readdirSync(workDir), [], "must not create stray files like 'daemon' or 'start'");
      const joinedCmd = readFileSync(joinedCmdLog, "utf8");
      assert.equal(joinedCmd.includes(localHome), false, `remote command must not contain local HOME: ${joinedCmd}`);

      const deadline = Date.now() + 2000;
      while (!existsSync(setsidLog) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(setsidLog), true, "fake setsid must have been invoked");
      const setsidArgs = readFileSync(setsidLog, "utf8").trimEnd().split("\n");
      assert.deepEqual(setsidArgs, ["sh", "-c", "multica daemon start"]);

      // 3) Degraded systemd --user (show-environment=0, status=1) stays in systemd-user mode.
      const fakeSystemctl = join(remoteBin, "systemctl");
      writeFileSync(
        fakeSystemctl,
        `#!/usr/bin/env bash
if [[ "\${1:-}" == "--user" && "\${2:-}" == "show-environment" ]]; then
  exit 0
fi
if [[ "\${1:-}" == "--user" && "\${2:-}" == "status" ]]; then
  exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );

      for (const [action, expected] of [
        ["status", "mode=systemd-user"],
        ["start-remote", "started via systemd --user:"],
        ["stop-remote", "stopped via systemd --user:"],
      ]) {
        const res = await new Promise((resolve, reject) => {
          const child = spawn(scriptPath, [action], {
            cwd: workDir,
            env: {
              PATH: `${localBin}:/usr/bin:/bin`,
              HOME: localHome,
              FAKE_REMOTE_HOME: remoteHome,
              FAKE_REMOTE_PATH: `${remoteBin}:/usr/bin:/bin`,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.stderr.on("data", (d) => (stderr += d));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        });
        assert.equal(res.code, 0, `${action}: ${res.stdout}\n${res.stderr}`);
        assert.ok(res.stdout.includes(expected), `${action} expected '${expected}' in:\n${res.stdout}`);
        assert.equal(res.stdout.includes("container-fallback"), false, `${action} misrouted to fallback:\n${res.stdout}`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps render strictly pure without creating files or requiring profile/token", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dock-bridge-ssh-render-")));
    try {
      const emptyHome = join(tmp, "runtime-home");
      const result = await runBridge(
        ["ssh-runtime", "render", "--host", "example-gpu-box", "--platform", "linux", "--runtime-home", emptyHome, "--json"],
        { env: cleanEnv({ DOCK_RUNTIME_HOME: emptyHome, DOCK_TOKEN: TOKEN }) },
      );
      assert.equal(result.code, 0, result.all);
      assert.equal(existsSync(emptyHome), false, "render must not create runtime-home");
      assert.doesNotMatch(result.all, new RegExp(TOKEN));
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.host, "example-gpu-box");
      assert.equal(payload.platform, "linux");
      assert.equal(payload.local_port, 18372);
      assert.equal(payload.remote_port, 18372);
      assert.ok(payload.service_content.includes("Restart=always"));
      assert.ok(payload.manage_script.includes("ssh_retry()"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("completes init -> list -> remove lifecycle with strict permissions and zero secret leakage", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "dock-bridge-ssh-life-")));
    const env = cleanEnv({ DOCK_RUNTIME_HOME: tmp, DOCK_TOKEN: TOKEN });
    try {
      // List gracefully returns empty when ssh-runtimes/ does not exist yet.
      const emptyList = await runBridge(["ssh-runtime", "list", "--runtime-home", tmp, "--json"], { env });
      assert.equal(emptyList.code, 0, emptyList.all);
      assert.deepEqual(JSON.parse(emptyList.stdout).runtimes, []);

      // Init first host (darwin) and second host (linux).
      const initOne = await runBridge(
        [
          "ssh-runtime",
          "init",
          "--host",
          "example-gpu-box",
          "--local-port",
          "18429",
          "--remote-port",
          "18429",
          "--platform",
          "darwin",
          "--runtime-home",
          tmp,
          "--json",
        ],
        { env },
      );
      assert.equal(initOne.code, 0, initOne.all);
      assert.doesNotMatch(initOne.all, new RegExp(TOKEN));
      const parsedOne = JSON.parse(initOne.stdout);
      assert.equal(parsedOne.initialized, true);
      assert.ok(Array.isArray(parsedOne.next_steps) && parsedOne.next_steps.length >= 2);

      const rootDir = join(tmp, "ssh-runtimes");
      const dirOne = join(rootDir, "example-gpu-box");
      if (process.platform !== "win32") {
        assert.equal(statSync(rootDir).mode & 0o777, 0o700);
        assert.equal(statSync(dirOne).mode & 0o777, 0o700);
        assert.equal(statSync(join(dirOne, "manage.sh")).mode & 0o777, 0o755);
        assert.equal(statSync(join(dirOne, "config.json")).mode & 0o777, 0o600);
      }
      const configText = readFileSync(join(dirOne, "config.json"), "utf8");
      assert.doesNotMatch(configText, new RegExp(TOKEN));
      const configJson = JSON.parse(configText);
      for (const forbidden of ["token", "secret", "password", "api_key", "database_url", "jwt_secret"]) {
        assert.equal(Object.hasOwn(configJson, forbidden), false, `config.json must not include ${forbidden}`);
      }

      const initTwo = await runBridge(
        ["ssh-runtime", "init", "--host", "remote-host", "--platform", "linux", "--runtime-home", tmp, "--json"],
        { env },
      );
      assert.equal(initTwo.code, 0, initTwo.all);
      assert.doesNotMatch(initTwo.all, new RegExp(TOKEN));

      // List returns both hosts.
      const populatedList = await runBridge(["ssh-runtime", "list", "--runtime-home", tmp, "--json"], { env });
      assert.equal(populatedList.code, 0, populatedList.all);
      assert.doesNotMatch(populatedList.all, new RegExp(TOKEN));
      const names = JSON.parse(populatedList.stdout).runtimes.map((r) => r.host).sort();
      assert.deepEqual(names, ["example-gpu-box", "remote-host"]);

      // Remove only the first host; sibling remains intact.
      const removeOne = await runBridge(
        ["ssh-runtime", "remove", "--host", "example-gpu-box", "--runtime-home", tmp, "--json"],
        { env },
      );
      assert.equal(removeOne.code, 0, removeOne.all);
      assert.equal(JSON.parse(removeOne.stdout).removed, true);
      assert.equal(existsSync(dirOne), false);
      assert.equal(existsSync(join(rootDir, "remote-host")), true);

      // Removing a missing host succeeds cleanly without touching siblings.
      const removeMissing = await runBridge(
        ["ssh-runtime", "remove", "--host", "example-gpu-box", "--runtime-home", tmp, "--json"],
        { env },
      );
      assert.equal(removeMissing.code, 0, removeMissing.all);
      assert.equal(JSON.parse(removeMissing.stdout).removed, false);
      assert.equal(existsSync(join(rootDir, "remote-host")), true);

      // Remove second host and confirm list is empty and rootDir still exists cleanly.
      const removeTwo = await runBridge(
        ["ssh-runtime", "remove", "--host", "remote-host", "--runtime-home", tmp, "--json"],
        { env },
      );
      assert.equal(removeTwo.code, 0, removeTwo.all);
      assert.deepEqual(readdirSync(rootDir), []);

      const finalList = await runBridge(["ssh-runtime", "list", "--runtime-home", tmp, "--json"], { env });
      assert.equal(finalList.code, 0, finalList.all);
      assert.deepEqual(JSON.parse(finalList.stdout).runtimes, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

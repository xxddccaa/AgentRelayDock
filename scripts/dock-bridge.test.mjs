// The bridge runs as a child process against a node:http mock of the server, so
// every assertion covers what a real controller would see: the requests it
// sends, the text it prints, and its exit status. Nothing here reads the real
// runtime home or contacts a running environment: HOME and DOCK_RUNTIME_HOME
// point at a temporary directory and every address is a loopback mock.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
const RUNTIME = { id: "bbbbbbbb-0000-4000-8000-000000000001", status: "online", daemon_id: "daemon-1" };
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
  it("removes all existing local_directory resources and binds the new repo with default in_place mode", async () => {
    const newRepo = join(sandbox, "rebind-repo");
    mkdirSync(newRepo);
    const routes = healthyRoutes({
      [`GET /api/projects/${PROJECT.id}/resources`]: {
        resources: [
          { id: "res-local-1", resource_type: "local_directory", resource_ref: { local_path: "/old/one", daemon_id: "daemon-old" } },
          { id: "res-local-2", resource_type: "local_directory", resource_ref: { local_path: "/old/two", daemon_id: "daemon-old" } },
          { id: "res-git-1", resource_type: "github_repo", resource_ref: { url: "https://github.com/org/repo.git" } },
        ],
        total: 3,
      },
      [`DELETE /api/projects/${PROJECT.id}/resources/res-local-1`]: [204, {}],
      [`DELETE /api/projects/${PROJECT.id}/resources/res-local-2`]: [204, {}],
      [`POST /api/projects/${PROJECT.id}/resources`]: [201, { id: "res-new-1" }],
    });
    await withMock(routes, async (mock) => {
      const result = await bridge(mock, "rebind", ["--project", PROJECT.title, "--repo", newRepo, "--json"]);
      assert.equal(result.code, 0, result.all);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.removed.length, 2);
      assert.equal(parsed.bound.id, "res-new-1");
      assert.equal(parsed.bound.local_path, newRepo);
      assert.equal(parsed.bound.daemon_id, "daemon-1");
      assert.equal(parsed.bound.execution_mode, "in_place");
      assert.deepEqual(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-git-1`), []);
      assert.equal(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-1`).length, 1);
      assert.equal(mock.seen("DELETE", `/api/projects/${PROJECT.id}/resources/res-local-2`).length, 1);
      const post = mock.seen("POST", `/api/projects/${PROJECT.id}/resources`)[0].body;
      assert.deepEqual(post.resource_ref, { local_path: newRepo, daemon_id: "daemon-1", execution_mode: "in_place" });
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

      const twoDays = await bridge(mock, "digest", ["--since", "2d", "--json"]);
      assert.equal(twoDays.code, 0, twoDays.all);
      assert.equal(JSON.parse(twoDays.stdout).summary.total_in_window, 5);
      assert.equal(JSON.parse(twoDays.stdout).summary.paused_count, 1);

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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  auditCommits,
  classifyCommit,
  formatMarkdownReport,
  parseArgs,
} from "./upstream-audit.mjs";

const script = fileURLToPath(new URL("./upstream-audit.mjs", import.meta.url));

const FIXTURE_COMMITS = [
  {
    sha: "ace6764011111111111111111111111111111111",
    commit: {
      message: "fix(redact): mask DigitalOcean dop_v1/doo_v1/dor_v1 tokens\n\nPrevent token leaks in logs.",
      author: { name: "alice", date: "2026-12-20T10:00:00Z" },
    },
    html_url: "https://github.com/multica-ai/multica/commit/ace6764011111111111111111111111111111111",
  },
  {
    sha: "bbbb222222222222222222222222222222222222",
    commit: {
      message: "fix(daemon): avoid deadlock when claiming queued task",
      author: { name: "bob", date: "2026-12-21T10:00:00Z" },
    },
    html_url: "https://github.com/multica-ai/multica/commit/bbbb222222222222222222222222222222222222",
  },
  {
    sha: "cccc333333333333333333333333333333333333",
    commit: {
      message: "perf(server): cache workspace membership lookups",
      author: { name: "carol", date: "2026-12-22T10:00:00Z" },
    },
  },
  {
    sha: "dddd444444444444444444444444444444444444",
    commit: {
      message: "fix(issues): preserve filter selection when switching tabs",
      author: { name: "dave", date: "2026-12-23T10:00:00Z" },
    },
  },
  {
    sha: "eeee555555555555555555555555555555555555",
    commit: {
      message: "feat(cloud): add hosted workspace provisioning console",
      author: { name: "eve", date: "2026-12-23T12:00:00Z" },
    },
  },
  {
    sha: "ffff666666666666666666666666666666666666",
    commit: {
      message: "fix(billing): recalculate stripe invoice proration",
      author: { name: "frank", date: "2026-12-23T14:00:00Z" },
    },
  },
  {
    sha: "1111777777777777777777777777777777777777",
    commit: {
      message: "feat(marketing): refresh landing page hero banner",
      author: { name: "grace", date: "2026-12-23T16:00:00Z" },
    },
  },
  {
    sha: "2222888888888888888888888888888888888888",
    commit: {
      message: "chore(storybook): update dialog stories",
      author: { name: "heidi", date: "2026-12-23T18:00:00Z" },
    },
  },
  {
    sha: "3333999999999999999999999999999999999999",
    commit: {
      message: "docs: clarify contributing checklist",
      author: { name: "ivan", date: "2026-12-23T20:00:00Z" },
    },
  },
  {
    sha: "4444aaaa4444aaaa4444aaaa4444aaaa4444aaaa",
    commit: {
      message: "fix(cloud): prevent secret leak in cloud console logs",
      author: { name: "judy", date: "2026-12-24T08:00:00Z" },
    },
  },
  {
    sha: "5555bbbb5555bbbb5555bbbb5555bbbb5555bbbb",
    commit: {
      message: "fix(daemon): retry transient reconnect failures",
      author: { name: "mallory", date: "2026-12-24T09:00:00Z" },
    },
  },
];

test("classifies, scores, filters, and sorts offline commits", () => {
  const report = auditCommits(FIXTURE_COMMITS, {
    repo: "multica-ai/multica",
    source: "file:fixture.json",
    generatedAt: "2026-12-25T00:00:00Z",
    knownShas: ["5555bbbb"],
  });

  assert.equal(report.total_inspected, FIXTURE_COMMITS.length);
  assert.deepEqual(report.summary, {
    candidates: 5,
    already_ported: 1,
    excluded: 4,
    skipped: 1,
    by_category: {
      security: 2,
      bugfix: 4,
      daemon: 1,
      perf: 1,
    },
  });

  assert.deepEqual(
    report.candidates.map((item) => [item.short_sha, item.priority, item.category, item.score]),
    [
      ["4444aaa", "P0", "security", 115],
      ["ace6764", "P0", "security", 115],
      ["bbbb222", "P1", "bugfix", 75],
      ["dddd444", "P1", "bugfix", 60],
      ["cccc333", "P2", "perf", 45],
    ],
  );

  assert.deepEqual(report.candidates[0].categories, ["security", "bugfix"]);
  assert.ok(report.candidates[0].reasons.includes("retained_over:cloud"));

  const filteredByReason = Object.fromEntries(
    report.filtered.map((item) => [item.short_sha, item.reason]),
  );
  assert.deepEqual(filteredByReason, {
    eeee555: "excluded:cloud",
    ffff666: "excluded:billing",
    "1111777": "excluded:marketing",
    "2222888": "excluded:storybook",
    "3333999": "low_relevance",
    "5555bbb": "already_ported:sha",
  });
});

test("filters commits already present by normalized subject and deduplicates SHAs", () => {
  const report = auditCommits(
    [
      { sha: "aaaa111111111111", message: "fix(daemon): Handle   Reconnect  Loop" },
      { sha: "aaaa111111111111", message: "fix(daemon): Handle   Reconnect  Loop" },
      { sha: "bbbb222222222222", message: "perf(core): optimize selector memoization" },
    ],
    {
      knownSubjects: ["fix(daemon): handle reconnect loop"],
    },
  );

  assert.equal(report.total_inspected, 2);
  assert.equal(report.summary.already_ported, 1);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].category, "perf");
});

test("storybook security-like wording stays excluded while file paths classify daemon commits", () => {
  const story = classifyCommit({
    sha: "9999aaaabbbbcccc",
    message: "fix(storybook): sanitize preview token input",
    files: ["apps/storybook/stories/Token.stories.tsx"],
  });
  assert.equal(story.status, "excluded");
  assert.equal(story.reason, "excluded:storybook");

  const daemonFile = classifyCommit({
    sha: "8888aaaabbbbcccc",
    message: "chore: adjust worker teardown order",
    files: ["server/internal/daemon/worker.go"],
  });
  assert.equal(daemonFile.status, "candidate");
  assert.equal(daemonFile.category, "daemon");
});

test("formats Markdown report for Management AI review", () => {
  const report = auditCommits(FIXTURE_COMMITS.slice(0, 5), {
    repo: "multica-ai/multica",
    source: "file:sample.json",
    generatedAt: "2026-12-25T00:00:00Z",
  });
  const markdown = formatMarkdownReport(report);
  assert.match(markdown, /## Upstream Commit Audit: `multica-ai\/multica`/);
  assert.match(markdown, /Read-only report: no git remotes modified or pushed\./);
  assert.match(markdown, /\| P0 \| 115 \| security, bugfix \| \[`ace6764`\]\(https:\/\/github\.com\/multica-ai\/multica\/commit\/ace67640/);
  assert.match(markdown, /\| P1 \| 75 \| bugfix, daemon \| \[`bbbb222`\]/);
  assert.match(markdown, /### Filtered Summary/);
  assert.match(markdown, /`excluded:cloud`: 1/);
});

test("CLI runs completely offline with --commits-file in both JSON and Markdown modes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "upstream-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixturePath = join(dir, "commits.json");
  writeFileSync(fixturePath, JSON.stringify({ commits: FIXTURE_COMMITS }, null, 2));

  const jsonRun = spawnSync(
    "node",
    [script, "--commits-file", fixturePath, "--known-shas", "5555bbbb", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.summary.candidates, 5);
  assert.equal(parsed.summary.excluded, 4);
  assert.equal(parsed.summary.already_ported, 1);

  const mdRun = spawnSync("node", [script, "--commits-file", fixturePath], {
    encoding: "utf8",
  });
  assert.equal(mdRun.status, 0, mdRun.stderr);
  assert.match(mdRun.stdout, /### Candidates for Management AI Evaluation/);
  assert.match(mdRun.stdout, /ace6764/);
});

test("parseArgs validates repo and limit", () => {
  assert.throws(() => parseArgs(["--repo", "bad repo"]), /Invalid --repo/);
  assert.throws(() => parseArgs(["--limit", "0"]), /Invalid --limit/);
  assert.throws(() => parseArgs(["--limit", "101"]), /Invalid --limit/);
  assert.deepEqual(parseArgs(["--repo", "multica-ai/multica", "--limit", "30", "--json"]), {
    repo: "multica-ai/multica",
    limit: 30,
    commitsFile: undefined,
    knownShas: [],
    json: true,
    againstGit: false,
    noGitCheck: false,
    help: false,
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AgentTask, RelayRun } from "@multica/core/types";
import {
  buildRelayRoundBreakdown,
  computeRelayHeartbeat,
  formatRelayDuration,
  formatRelayElapsedSeconds,
  parseDiffStatFiles,
  relayHistoryTasks,
  relayPipelinePhase,
  sanitizeDirtyFileEntry,
  sanitizeDisplayPath,
  sanitizeDisplayText,
} from "./issue-relay-meta";

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1", agent_id: "agent-1", runtime_id: "runtime-1", issue_id: "issue-1",
    status: "completed", priority: 0, created_at: "2026-09-07T00:00:00Z",
    started_at: null, dispatched_at: null, completed_at: null, result: null, error: null,
    ...overrides,
  };
}

describe("relayPipelinePhase", () => {
  it.each([
    ["coding", undefined, "coder"],
    ["reviewing", undefined, "reviewer"],
    ["b1_pending", undefined, "decisions"],
    ["b2_blocked", undefined, "decisions"],
    ["full_testing", undefined, "full_test"],
    ["approved", undefined, "approved"],
    ["paused", "coding", "coder"],
    ["paused", "reviewing", "reviewer"],
    ["paused", "b1_pending", "decisions"],
    ["paused", "b2_blocked", "decisions"],
    ["paused", "full_testing", "full_test"],
    ["paused", "approved", "approved"],
    ["failed", undefined, null],
    ["queued_dependency", undefined, null],
    ["paused", "queued_dependency", null],
    ["paused", null, null],
    ["paused", undefined, null],
    ["unknown", undefined, null],
  ] as const)("maps stage %s with paused-from %s to %s", (stage, pausedFrom, expected) => {
    expect(relayPipelinePhase(stage, pausedFrom)).toBe(expected);
  });
});

describe("formatRelayDuration", () => {
  it("returns null for a clock that runs backwards", () => {
    expect(formatRelayDuration("2026-09-07T00:01:00Z", "2026-09-07T00:00:00Z")).toBeNull();
  });

  it("returns null when a timestamp cannot be parsed", () => {
    expect(formatRelayDuration("not-a-date", "2026-09-07T00:00:00Z")).toBeNull();
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "not-a-date")).toBeNull();
  });

  it("renders seconds under a minute", () => {
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:00:00Z")).toBe("0s");
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:00:07Z")).toBe("7s");
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:00:59Z")).toBe("59s");
  });

  it("renders whole and partial minutes", () => {
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:01:00Z")).toBe("1m");
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:01:20Z")).toBe("1m 20s");
    expect(formatRelayDuration("2026-09-07T00:00:00Z", "2026-09-07T00:02:00Z")).toBe("2m");
  });
});

describe("relayHistoryTasks", () => {
  const run: Pick<
    RelayRun,
    "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "created_at"
  > = {
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: null,
    active_task_id: "task-active",
    created_at: "2026-09-07T00:00:00Z",
  };

  it("keeps tasks created at the five-second tolerance boundary and drops earlier ones", () => {
    const tasks = [
      task({ id: "boundary", agent_id: "agent-1", created_at: "2026-09-06T23:59:55Z" }),
      task({ id: "too-old", agent_id: "agent-1", created_at: "2026-09-06T23:59:54.999Z" }),
    ];

    expect(relayHistoryTasks(tasks, run).map((item) => item.id)).toEqual(["boundary"]);
  });

  it("includes the active task even when it predates the run", () => {
    const tasks = [
      task({ id: "task-active", agent_id: "agent-2", created_at: "2026-09-06T22:00:00Z" }),
    ];

    expect(relayHistoryTasks(tasks, run).map((item) => item.id)).toEqual(["task-active"]);
  });

  it("drops restricted tasks, non-relay agents, and tasks with no role", () => {
    const tasks = [
      task({ id: "restricted", agent_id: "agent-1", restricted: true }),
      task({ id: "other-agent", agent_id: "agent-9" }),
      task({ id: "no-agent", agent_id: "" }),
      task({ id: "coder", agent_id: "agent-1" }),
    ];

    expect(relayHistoryTasks(tasks, run).map((item) => item.id)).toEqual(["coder"]);
  });

  it("sorts the remaining tasks chronologically", () => {
    const tasks = [
      task({ id: "third", agent_id: "agent-1", created_at: "2026-09-07T00:10:00Z" }),
      task({ id: "first", agent_id: "agent-2", created_at: "2026-09-07T00:01:00Z" }),
      task({ id: "second", agent_id: "agent-1", created_at: "2026-09-07T00:05:00Z" }),
    ];

    expect(relayHistoryTasks(tasks, run).map((item) => item.id)).toEqual(["first", "second", "third"]);
  });
});

describe("formatRelayElapsedSeconds", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatRelayElapsedSeconds(0)).toBe("0s");
    expect(formatRelayElapsedSeconds(45)).toBe("45s");
    expect(formatRelayElapsedSeconds(60)).toBe("1m");
    expect(formatRelayElapsedSeconds(125)).toBe("2m 5s");
    expect(formatRelayElapsedSeconds(3600)).toBe("1h");
    expect(formatRelayElapsedSeconds(3720)).toBe("1h 2m");
    expect(formatRelayElapsedSeconds(-1)).toBeNull();
    expect(formatRelayElapsedSeconds(Number.NaN)).toBeNull();
  });
});

describe("sanitizeDisplayPath and sanitizeDirtyFileEntry", () => {
  it("strips home prefixes and falls back to basename for other absolute paths", () => {
    expect(sanitizeDisplayPath("packages/views/a.tsx")).toBe("packages/views/a.tsx");
    expect(sanitizeDisplayPath("/Users/alice/secret/src/a.ts")).toBe("secret/src/a.ts");
    expect(sanitizeDisplayPath("/home/bob/repo/a.go")).toBe("repo/a.go");
    expect(sanitizeDisplayPath("C:\\Users\\alice\\repo\\a.go")).toBe("repo\\a.go");
    expect(sanitizeDisplayPath("/opt/private/secret/file.ts")).toBe("file.ts");
    expect(sanitizeDisplayPath(".../components/foo.tsx")).toBe(".../components/foo.tsx");
  });

  it("preserves git status prefixes in dirty file entries", () => {
    expect(sanitizeDirtyFileEntry("M AGENTS.md")).toBe("M AGENTS.md");
    expect(sanitizeDirtyFileEntry("?? /Users/alice/secret/tmp.txt")).toBe("?? secret/tmp.txt");
    expect(sanitizeDirtyFileEntry("A /home/bob/app/index.ts")).toBe("A app/index.ts");
    expect(sanitizeDirtyFileEntry("R  /Users/alice/repo/old.ts -> /Users/alice/repo/new.ts"))
      .toBe("R  repo/old.ts -> repo/new.ts");
    expect(sanitizeDirtyFileEntry("R  old.ts -> /Users/alice/new.ts")).toBe("R  old.ts -> new.ts");
  });

  it("sanitizes both sides of rename and arrow paths", () => {
    expect(sanitizeDisplayPath("/Users/alice/repo/a.ts => /Users/alice/repo/b.ts"))
      .toBe("repo/a.ts => repo/b.ts");
    expect(sanitizeDisplayPath("{/Users/alice/repo/old.ts => /opt/private/new.ts}"))
      .toBe("{repo/old.ts => new.ts}");
    expect(sanitizeDisplayPath("/opt/private/secret/{old.ts => new.ts}"))
      .toBe("{old.ts => new.ts}");
    expect(sanitizeDisplayPath("src/{old => new}.ts")).toBe("src/{old => new}.ts");
  });

  it("sanitizes home prefixes and non-home absolute paths across multi-line raw text while preserving URLs", () => {
    const raw = [
      " /opt/private/secret/file.ts | 1 +",
      " /Users/alice/repo/a.ts => /Users/alice/repo/b.ts | 2 +-",
      " D:\\private\\secret\\win.go | 3 +++",
      " See https://example.com/a/b for context",
      " 3 files changed, 5 insertions(+), 1 deletion(-)",
    ].join("\n");
    const scrubbed = sanitizeDisplayText(raw);
    expect(scrubbed).not.toContain("/opt/private/secret");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).not.toContain("D:\\private\\secret");
    expect(scrubbed).toContain(" file.ts | 1 +");
    expect(scrubbed).toContain(" repo/a.ts => repo/b.ts | 2 +-");
    expect(scrubbed).toContain(" win.go | 3 +++");
    expect(scrubbed).toContain("https://example.com/a/b");
  });
});

describe("parseDiffStatFiles", () => {
  it("parses standard git diff --stat output with summary", () => {
    const parsed = parseDiffStatFiles([
      " a.go | 10 +++++-----",
      " b.go |  4 +++-",
      " 2 files changed, 8 insertions(+), 6 deletions(-)",
    ].join("\n"));

    expect(parsed).not.toBeNull();
    expect(parsed?.fileCount).toBe(2);
    expect(parsed?.totalInsertions).toBe(8);
    expect(parsed?.totalDeletions).toBe(6);
    expect(parsed?.summary).toBe("2 files changed, 8 insertions(+), 6 deletions(-)");
    expect(parsed?.files).toHaveLength(2);
    expect(parsed?.files[0]).toMatchObject({
      path: "a.go",
      changes: 10,
      additions: 5,
      deletions: 5,
      addRatio: 0.5,
      deleteRatio: 0.5,
      binary: false,
    });
    expect(parsed?.files[1]).toMatchObject({
      path: "b.go",
      changes: 4,
      additions: 3,
      deletions: 1,
      addRatio: 0.75,
      deleteRatio: 0.25,
      binary: false,
    });
  });

  it("scales proportional additions and deletions on long diff lines", () => {
    const parsed = parseDiffStatFiles(" big.ts | 100 +++-\n 1 file changed, 75 insertions(+), 25 deletions(-)");
    expect(parsed?.files[0]).toMatchObject({
      path: "big.ts",
      changes: 100,
      additions: 75,
      deletions: 25,
      addRatio: 0.75,
      deleteRatio: 0.25,
    });
  });

  it("handles binary files, zero-change files, renames, and home path redaction", () => {
    const parsed = parseDiffStatFiles([
      " image.png | Bin 0 -> 1234 bytes",
      " empty.ts | 0",
      " src/{old => new}.ts | 2 +-",
      " /Users/alice/secret/file.ts | 1 +",
    ].join("\n"));

    expect(parsed?.files[0]).toMatchObject({ path: "image.png", binary: true, changes: null });
    expect(parsed?.files[1]).toMatchObject({ path: "empty.ts", changes: 0, addRatio: 0, deleteRatio: 0 });
    expect(parsed?.files[2]).toMatchObject({ path: "src/{old => new}.ts", changes: 2, additions: 1, deletions: 1 });
    expect(parsed?.files[3]).toMatchObject({ path: "secret/file.ts", changes: 1, additions: 1, deletions: 0 });
    expect(parsed?.summary).toBeNull();
    expect(parsed?.fileCount).toBe(4);
  });

  it("returns null for empty or non-standard freeform text", () => {
    expect(parseDiffStatFiles("")).toBeNull();
    expect(parseDiffStatFiles("   \n  ")).toBeNull();
    expect(parseDiffStatFiles("Changed a few files manually")).toBeNull();
    expect(parseDiffStatFiles(" a.go | 2 +-\nnot a diff stat line")).toBeNull();
    expect(parseDiffStatFiles(" 2 files changed, 4 insertions(+)")).toBeNull();
  });
});

describe("buildRelayRoundBreakdown", () => {
  const run: Pick<
    RelayRun,
    "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "created_at" | "stage"
  > = {
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: "agent-3",
    active_task_id: "task-full",
    created_at: "2026-09-07T00:00:00Z",
    stage: "full_testing",
  };

  it("summarizes role, duration, tokens, cost, and shares chronologically", () => {
    const breakdown = buildRelayRoundBreakdown([
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        created_at: "2026-09-07T00:10:00Z", started_at: "2026-09-07T00:10:00Z", completed_at: null,
      }),
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:01:00Z",
        usage: [{ provider: "claude", model: "m", input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_ticks: 1_000_000_000 }],
      }),
      task({
        id: "task-review", agent_id: "agent-2", status: "completed",
        created_at: "2026-09-07T00:02:00Z", started_at: "2026-09-07T00:02:00Z", completed_at: "2026-09-07T00:02:30Z",
        workflow_step: "review",
        usage: [{ provider: "xdcode", model: "r", input_tokens: 500, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_ticks: 3_000_000_000 }],
      }),
      task({
        id: "task-lead", agent_id: "agent-3", status: "completed",
        created_at: "2026-09-07T00:05:00Z", started_at: "2026-09-07T00:05:00Z", completed_at: "2026-09-07T00:05:30Z",
      }),
      task({ id: "task-restricted", agent_id: "agent-1", restricted: true, created_at: "2026-09-07T00:06:00Z" }),
    ], run);

    expect(breakdown.items.map((item) => [item.index, item.role, item.durationSeconds])).toEqual([
      [1, "coding", 60],
      [2, "review", 30],
      [3, "lead", 30],
      [4, "full_test", null],
    ]);
    expect(breakdown.totalDurationSeconds).toBe(120);
    expect(breakdown.hasUsage).toBe(true);
    expect(breakdown.totalTokens).toBe(2000);
    expect(breakdown.totalCostUsd).toBeCloseTo(0.4);
    expect(breakdown.items[0]?.durationShare).toBeCloseTo(0.5);
    expect(breakdown.items[0]?.tokenShare).toBeCloseTo(0.75);
    expect(breakdown.items[0]?.costShare).toBeCloseTo(0.25);
    expect(breakdown.items[1]?.durationShare).toBeCloseTo(0.25);
    expect(breakdown.items[1]?.tokenShare).toBeCloseTo(0.25);
    expect(breakdown.items[1]?.costShare).toBeCloseTo(0.75);
    expect(breakdown.items[2]?.tokens).toBeNull();
    expect(breakdown.items[2]?.costUsd).toBeNull();
  });

  it("reports null token and cost totals when no task has recorded usage", () => {
    const breakdown = buildRelayRoundBreakdown([
      task({
        id: "task-1", agent_id: "agent-1",
        started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:00:40Z",
        usage: [],
      }),
    ], { ...run, active_task_id: null, stage: "approved" });

    expect(breakdown.hasUsage).toBe(false);
    expect(breakdown.totalTokens).toBeNull();
    expect(breakdown.totalCostUsd).toBeNull();
    expect(breakdown.totalCredits.size).toBe(0);
    expect(breakdown.totalDurationSeconds).toBe(40);
  });

  it("does not misclassify workflow_step=in_review as a review round", () => {
    const breakdown = buildRelayRoundBreakdown([
      task({
        id: "task-coding", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:01:00Z",
        workflow_step: "in_review",
      }),
      task({
        id: "task-lead", agent_id: "agent-3", status: "completed",
        created_at: "2026-09-07T00:02:00Z", started_at: "2026-09-07T00:02:00Z", completed_at: "2026-09-07T00:02:30Z",
        workflow_step: "in_review",
      }),
      task({
        id: "task-rev", agent_id: "agent-2", status: "completed",
        created_at: "2026-09-07T00:03:00Z", started_at: "2026-09-07T00:03:00Z", completed_at: "2026-09-07T00:03:30Z",
        workflow_step: "in_review",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        created_at: "2026-09-07T00:04:00Z", started_at: "2026-09-07T00:04:00Z",
        workflow_step: "in_review",
      }),
    ], run);

    expect(breakdown.items.map((item) => [item.task.id, item.role])).toEqual([
      ["task-coding", "coding"],
      ["task-lead", "lead"],
      ["task-rev", "review"],
      ["task-full", "full_test"],
    ]);
  });

  it("keeps tokens and USD cost null for credits-only usage", () => {
    const breakdown = buildRelayRoundBreakdown([
      task({
        id: "task-credits", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:01:00Z",
        usage: [{
          provider: "qoder", model: "q", input_tokens: 0, output_tokens: 0,
          cache_read_tokens: 0, cache_write_tokens: 0, credits_micros: 2_500_000,
        }],
      }),
    ], { ...run, active_task_id: null, stage: "approved" });

    expect(breakdown.hasUsage).toBe(true);
    expect(breakdown.totalTokens).toBeNull();
    expect(breakdown.totalCostUsd).toBeNull();
    expect(breakdown.totalCredits.get("qoder")).toBeCloseTo(2.5);
    expect(breakdown.items[0]?.tokens).toBeNull();
    expect(breakdown.items[0]?.costUsd).toBeNull();
    expect(breakdown.items[0]?.credits.get("qoder")).toBeCloseTo(2.5);
  });
});

describe("computeRelayHeartbeat", () => {
  const base = Date.parse("2026-09-07T00:05:00Z");

  it("reports active elapsed and last-event wait without stalling under threshold", () => {
    const snapshot = computeRelayHeartbeat(
      task({ status: "running", started_at: "2026-09-07T00:01:00Z" }),
      [
        { created_at: "2026-09-07T00:02:00Z" },
        { created_at: "2026-09-07T00:04:40Z" },
      ],
      base,
    );
    expect(snapshot).toEqual({
      elapsedSeconds: 240,
      idleSeconds: 20,
      hasEvent: true,
      stale: false,
    });
  });

  it("flags stale when a running task has loaded messages with no new output for at least 180s", () => {
    const fromEvent = computeRelayHeartbeat(
      task({ status: "running", started_at: "2026-09-07T00:00:00Z" }),
      [{ created_at: "2026-09-07T00:02:00Z" }],
      base,
    );
    expect(fromEvent).toEqual({
      elapsedSeconds: 300,
      idleSeconds: 180,
      hasEvent: true,
      stale: true,
    });

    const noEvents = computeRelayHeartbeat(
      task({ status: "running", started_at: "2026-09-07T00:01:00Z" }),
      [],
      base,
    );
    expect(noEvents).toEqual({
      elapsedSeconds: 240,
      idleSeconds: 240,
      hasEvent: false,
      stale: true,
    });
  });

  it("suppresses idle time and stale warning while messages are undefined (loading or errored)", () => {
    const loading = computeRelayHeartbeat(
      task({ status: "running", started_at: "2026-09-07T00:00:00Z" }),
      undefined,
      base,
    );
    expect(loading).toEqual({
      elapsedSeconds: 300,
      idleSeconds: null,
      hasEvent: false,
      stale: false,
    });
  });

  it("does not emit a stale warning while queued or dispatched", () => {
    const queued = computeRelayHeartbeat(
      task({ status: "queued", started_at: null, created_at: "2026-09-07T00:00:00Z" }),
      [],
      base,
    );
    expect(queued.stale).toBe(false);
    expect(queued.elapsedSeconds).toBe(300);
  });
});

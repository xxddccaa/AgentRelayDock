// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { AgentTask, RelayRun } from "@multica/core/types";
import {
  formatRelayDuration,
  relayHistoryTasks,
  relayPipelinePhase,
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

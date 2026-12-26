import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@multica/core/api";
import type { AgentTask, RelayDecision, RelayDelivery, RelayRun, RelayWaitingBlocker } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import {
  deriveIssueWorkflowModel,
  IssueWorkflowFlow,
  type IssueWorkflowFlowProps,
} from "./issue-workflow-flow";

const { actorNames, transcriptSpy } = vi.hoisted(() => ({
  actorNames: {
    "agent-coder": "Coder",
    "agent-reviewer": "Reviewer",
    "agent-planner": "Planner",
    "agent-builder": "Builder",
    "agent-tester": "Tester",
    "agent-deployer": "Deployer",
  } as Record<string, string>,
  transcriptSpy: vi.fn(),
}));

vi.mock("@multica/core/api", () => ({
  api: { listTaskMessages: vi.fn() },
}));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) => actorNames[id] ?? id,
  }),
}));
vi.mock("../../common/task-transcript/agent-transcript-dialog", () => ({
  AgentTranscriptDialog: (props: {
    open: boolean;
    task: { id: string };
    finalFocus?: boolean;
  }) => {
    transcriptSpy(props);
    return <div role="dialog" data-transcript-task={props.task.id} />;
  },
}));

const TASK_IDS = {
  coder: "00000000-0000-4000-8000-000000000001",
  restricted: "00000000-0000-4000-8000-000000000002",
  reviewer: "00000000-0000-4000-8000-000000000003",
  chainPlan: "00000000-0000-4000-8000-000000000011",
  chainImplement: "00000000-0000-4000-8000-000000000012",
  chainTest: "00000000-0000-4000-8000-000000000013",
  chainDeploy: "00000000-0000-4000-8000-000000000014",
  chainReview: "00000000-0000-4000-8000-000000000015",
  singleRun: "00000000-0000-4000-8000-000000000021",
  singleDone: "00000000-0000-4000-8000-000000000022",
} as const;

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    agent_id: "agent-coder",
    runtime_id: "runtime-1",
    issue_id: "issue-1",
    status: "completed",
    priority: 0,
    created_at: "2026-12-26T00:00:00Z",
    dispatched_at: null,
    started_at: null,
    completed_at: null,
    result: null,
    error: null,
    ...overrides,
  };
}

function relayRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-coder",
    reviewer_agent_id: "agent-reviewer",
    lead_agent_id: null,
    stage: "coding",
    round: 1,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: null,
    full_test_cmd: null,
    active_task_id: "task-1",
    pending_handoff_note: null,
    last_summary: null,
    blocked_reason: null,
    paused_from_stage: null,
    revision: 1,
    created_by_user_id: "user-1",
    created_at: "2026-12-26T00:00:00Z",
    updated_at: "2026-12-26T00:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    ...overrides,
  };
}

function decision(overrides: Partial<RelayDecision> = {}): RelayDecision {
  return {
    id: "decision-1",
    relay_run_id: "run-1",
    round: 1,
    category: "b2",
    title: "Choose an approach",
    context_summary: "The change alters a public contract.",
    options: [
      { id: "A", label: "Keep the old contract", recommended: false },
      { id: "B", label: "Adopt the new contract", recommended: true },
    ],
    status: "pending",
    decision_source: null,
    chosen_option: null,
    resolution_note: null,
    resolved_by_actor_type: null,
    resolved_by_actor_id: null,
    created_at: "2026-12-26T00:00:00Z",
    resolved_at: null,
    ...overrides,
  };
}

function delivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "pending_review",
    commit_sha: "abc123def456",
    branch: "selfdev/ard-22-workflow-flow",
    diff_stat: "1 file changed",
    dirty_files: [],
    test_summary: "focused tests passed",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
    ...overrides,
  };
}

function blocker(identifier = "AGEN-343"): RelayWaitingBlocker {
  return {
    issue_id: "issue-blocker",
    identifier,
    title: "Prepare the dependency",
    status: "in_progress",
    relay_stage: null,
  };
}

function expectRelay(model: ReturnType<typeof deriveIssueWorkflowModel>) {
  if (!model || model.mode !== "relay") throw new Error("Expected a relay workflow model");
  return model;
}

function expectChain(model: ReturnType<typeof deriveIssueWorkflowModel>) {
  if (!model || model.mode !== "chain") throw new Error("Expected a chain workflow model");
  return model;
}

function expectSingle(model: ReturnType<typeof deriveIssueWorkflowModel>) {
  if (!model || model.mode !== "single") throw new Error("Expected a single workflow model");
  return model;
}

function stepState(
  model: ReturnType<typeof expectRelay>,
  id: "blockers" | "coding" | "reviewing" | "full_testing" | "delivery",
) {
  return model.steps.find((step) => step.id === id)?.state;
}

function renderFlow(props: IssueWorkflowFlowProps, locale: "en" | "zh-Hans" = "en") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <IssueWorkflowFlow {...props} />
    </QueryClientProvider>,
    { locale },
  );
}

beforeEach(() => {
  vi.mocked(api.listTaskMessages).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("deriveIssueWorkflowModel", () => {
  it("auto-selects relay, chain, or single from visible tasks", () => {
    expect(deriveIssueWorkflowModel({ run: relayRun() })?.mode).toBe("relay");
    expect(deriveIssueWorkflowModel({ tasks: [task()] })?.mode).toBe("single");
    expect(deriveIssueWorkflowModel({ tasks: [task({ id: "a" }), task({ id: "b" })] })?.mode).toBe("chain");
    expect(deriveIssueWorkflowModel({ tasks: [task({ restricted: true })] })).toBeNull();
    expect(deriveIssueWorkflowModel({})).toBeNull();
    expect(deriveIssueWorkflowModel({ mode: "relay", run: null, tasks: [task()] })).toBeNull();
  });

  it("derives blockers, rework, fresh review, direct-pass skips, and delivery statuses", () => {
    const queued = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({
        stage: "queued_dependency",
        round: 2,
        force_fresh_session: true,
        waiting_on_blockers: [blocker("AGEN-343")],
      }),
      tasks: [],
    }));

    expect(queued.steps.map((step) => step.id)).toEqual([
      "blockers",
      "coding",
      "reviewing",
      "full_testing",
      "delivery",
    ]);
    expect(queued.steps[0]).toMatchObject({
      id: "blockers",
      state: "active",
      blockerIds: ["AGEN-343"],
    });
    expect(queued.steps[1]).toMatchObject({
      id: "coding",
      state: "next",
      round: 2,
      maxRounds: 10,
      agentId: "agent-coder",
    });
    expect(queued.steps[2]).toMatchObject({
      id: "reviewing",
      freshReview: true,
    });
    expect(queued.reworkCount).toBe(1);
    expect(queued.hint).toMatchObject({
      kind: "queued_dependency",
      current: "queued_dependency",
      next: "coding",
    });

    const pendingReview = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({
        stage: "approved",
        full_test_cmd: null,
        delivery: delivery({ status: "pending_review" }),
      }),
    }));
    expect(stepState(pendingReview, "full_testing")).toBe("skipped");
    expect(pendingReview.steps.find((step) => step.id === "full_testing")?.skipped).toBe(true);
    expect(pendingReview.steps.find((step) => step.id === "delivery")).toMatchObject({
      state: "active",
      deliveryStatus: "pending_review",
    });
    expect(pendingReview.hint).toMatchObject({
      kind: "approved_pending_review",
      tone: "warning",
      next: "confirm_delivery",
    });

    const delivered = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({
        stage: "approved",
        full_test_cmd: "pnpm test",
        delivery: delivery({ status: "delivered" }),
      }),
    }));
    expect(stepState(delivered, "full_testing")).toBe("done");
    expect(stepState(delivered, "delivery")).toBe("done");
    expect(delivered.steps.find((step) => step.id === "delivery")?.deliveryStatus).toBe("delivered");
    expect(delivered.hint).toMatchObject({
      kind: "approved_delivered",
      tone: "success",
      next: null,
    });

    const approved = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "approved", full_test_cmd: "pnpm test" }),
    }));
    expect(approved.steps.find((step) => step.id === "delivery")?.deliveryStatus).toBe("approved");
    expect(approved.hint.kind).toBe("approved");
  });

  it("maps every relay stage, decision branch, pause, and failure state", () => {
    const coding = expectRelay(deriveIssueWorkflowModel({ run: relayRun({ stage: "coding" }) }));
    expect(stepState(coding, "coding")).toBe("active");
    expect(stepState(coding, "reviewing")).toBe("next");
    expect(coding.branches).toEqual([]);
    expect(coding.hint.kind).toBe("coding");

    const reviewing = expectRelay(deriveIssueWorkflowModel({ run: relayRun({ stage: "reviewing" }) }));
    expect(stepState(reviewing, "coding")).toBe("done");
    expect(stepState(reviewing, "reviewing")).toBe("active");
    expect(stepState(reviewing, "full_testing")).toBe("next");
    expect(reviewing.hint.kind).toBe("reviewing");

    const b1 = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "b1_pending" }),
      decisions: [],
    }));
    expect(b1.branches).toEqual([{ category: "b1", state: "active", pendingCount: 0 }]);
    expect(b1.hint.kind).toBe("b1_pending");

    const b2 = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "b2_blocked" }),
      decisions: [decision({ category: "b2", status: "pending" })],
    }));
    expect(b2.branches).toEqual([{ category: "b2", state: "danger", pendingCount: 1 }]);
    expect(b2.hint).toMatchObject({ kind: "b2_blocked", tone: "danger" });

    const pendingB2DuringCoding = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "coding" }),
      decisions: [decision({ category: "b2", status: "pending" })],
    }));
    expect(pendingB2DuringCoding.branches).toEqual([{ category: "b2", state: "danger", pendingCount: 1 }]);

    const fullTesting = expectRelay(deriveIssueWorkflowModel({ run: relayRun({ stage: "full_testing" }) }));
    expect(stepState(fullTesting, "full_testing")).toBe("active");
    expect(stepState(fullTesting, "delivery")).toBe("next");
    expect(fullTesting.hint.kind).toBe("full_testing");

    const paused = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "paused", paused_from_stage: "reviewing" }),
    }));
    expect(stepState(paused, "reviewing")).toBe("warning");
    expect(paused.hint).toMatchObject({
      kind: "paused",
      tone: "warning",
      pausedFrom: "reviewing",
    });

    const failed = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "failed", active_task_id: "task-review" }),
      tasks: [task({
        id: "task-review",
        agent_id: "agent-reviewer",
        status: "failed",
        created_at: "2026-12-26T00:01:00Z",
      })],
    }));
    expect(stepState(failed, "reviewing")).toBe("danger");
    expect(failed.hint).toMatchObject({ kind: "failed", tone: "danger" });

    const resolved = expectRelay(deriveIssueWorkflowModel({
      run: relayRun({ stage: "coding" }),
      decisions: [
        decision({ id: "b1-resolved", category: "b1", status: "resolved" }),
        decision({ id: "b2-resolved", category: "b2", status: "resolved" }),
      ],
    }));
    expect(resolved.branches).toEqual([
      { category: "b1", state: "resolved", pendingCount: 0 },
      { category: "b2", state: "resolved", pendingCount: 0 },
    ]);
  });

  it("sorts chain steps, computes durations, collapses earlier steps, and picks the hint", () => {
    const tasks = [
      task({
        id: "t5",
        agent_id: "agent-coder",
        status: "running",
        workflow_step: "review",
        created_at: "2026-12-26T05:00:00Z",
      }),
      task({
        id: "t2",
        agent_id: "agent-builder",
        status: "completed",
        workflow_step: " implement ",
        created_at: "2026-12-26T02:00:00Z",
        started_at: "2026-12-26T02:00:00Z",
        completed_at: "2026-12-26T02:01:05Z",
      }),
      task({
        id: "t1",
        agent_id: "agent-planner",
        status: "completed",
        workflow_step: "plan",
        created_at: "2026-12-26T01:00:00Z",
        started_at: "2026-12-26T01:00:00Z",
        completed_at: "2026-12-26T01:00:30Z",
      }),
      task({
        id: "t4",
        agent_id: "agent-deployer",
        status: "completed",
        created_at: "2026-12-26T04:00:00Z",
      }),
      task({
        id: "t3",
        agent_id: "agent-tester",
        status: "failed",
        workflow_step: "test",
        created_at: "2026-12-26T03:00:00Z",
      }),
      task({
        id: "restricted",
        restricted: true,
        created_at: "2026-12-26T00:30:00Z",
      }),
    ];

    const compact = expectChain(deriveIssueWorkflowModel({ mode: "chain", tasks }));
    expect(compact.steps.map((step) => step.task.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(compact.steps.map((step) => step.workflowStep)).toEqual([
      "plan",
      "implement",
      "test",
      null,
      "review",
    ]);
    expect(compact.steps[1]?.duration).toBe("1m 5s");
    expect(compact.visibleSteps.map((step) => step.task.id)).toEqual(["t2", "t3", "t4", "t5"]);
    expect(compact.collapsedCount).toBe(1);
    expect(compact.hint).toMatchObject({
      kind: "chain_running",
      agentId: "agent-coder",
      stepLabel: "review",
    });

    const expanded = expectChain(deriveIssueWorkflowModel({ mode: "chain", tasks, expanded: true }));
    expect(expanded.visibleSteps.map((step) => step.task.id)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    expect(expanded.collapsedCount).toBe(0);

    const limited = expectChain(deriveIssueWorkflowModel({ mode: "chain", tasks, chainCollapseLimit: 2 }));
    expect(limited.visibleSteps.map((step) => step.task.id)).toEqual(["t4", "t5"]);
    expect(limited.collapsedCount).toBe(3);

    const failed = expectChain(deriveIssueWorkflowModel({
      mode: "chain",
      tasks: [
        task({ id: "done", status: "completed", created_at: "2026-12-26T01:00:00Z" }),
        task({
          id: "failed",
          agent_id: "agent-tester",
          status: "failed",
          workflow_step: "test",
          created_at: "2026-12-26T02:00:00Z",
        }),
      ],
    }));
    expect(failed.hint).toMatchObject({
      kind: "chain_failed",
      tone: "danger",
      stepLabel: "test",
    });

    const completed = expectChain(deriveIssueWorkflowModel({
      mode: "chain",
      tasks: [
        task({ id: "one", status: "completed", created_at: "2026-12-26T01:00:00Z" }),
        task({ id: "two", status: "completed", created_at: "2026-12-26T02:00:00Z" }),
      ],
    }));
    expect(completed.hint).toMatchObject({
      kind: "chain_completed",
      tone: "success",
      next: null,
    });
  });

  it("derives single-run segments, duration, and running/completed/failed hints", () => {
    const running = expectSingle(deriveIssueWorkflowModel({
      mode: "single",
      tasks: [task({ id: "running", status: "running", agent_id: "agent-builder", workflow_step: "implement" })],
    }));
    expect(running.segments).toEqual({
      dispatched: "done",
      run: "active",
      conclusion: "next",
    });
    expect(running.hint).toMatchObject({
      kind: "single_running",
      tone: "info",
      next: "output",
      agentId: "agent-builder",
      stepLabel: "implement",
    });

    const completed = expectSingle(deriveIssueWorkflowModel({
      mode: "single",
      tasks: [task({
        id: "done",
        status: "completed",
        started_at: "2026-12-26T02:00:00Z",
        completed_at: "2026-12-26T02:01:05Z",
      })],
    }));
    expect(completed.segments).toEqual({
      dispatched: "done",
      run: "done",
      conclusion: "done",
    });
    expect(completed.duration).toBe("1m 5s");
    expect(completed.hint).toMatchObject({
      kind: "single_completed",
      tone: "success",
      next: null,
    });

    const failed = expectSingle(deriveIssueWorkflowModel({
      mode: "single",
      tasks: [task({ id: "failed", status: "failed" })],
    }));
    expect(failed.segments).toEqual({
      dispatched: "done",
      run: "danger",
      conclusion: "pending",
    });
    expect(failed.hint).toMatchObject({
      kind: "single_failed",
      tone: "danger",
      next: "rerun",
    });
  });
});

describe("IssueWorkflowFlow", () => {
  it("renders the compact relay strip, expands the trace, and opens transcripts lazily", async () => {
    const run = relayRun({
      stage: "reviewing",
      round: 2,
      active_task_id: TASK_IDS.reviewer,
      force_fresh_session: true,
      full_test_cmd: "pnpm test",
      created_at: "2026-12-26T00:00:00Z",
    });
    const tasks = [
      task({
        id: TASK_IDS.coder,
        agent_id: "agent-coder",
        status: "completed",
        workflow_step: "implement",
        created_at: "2026-12-26T00:01:00Z",
        started_at: "2026-12-26T00:01:00Z",
        completed_at: "2026-12-26T00:02:05Z",
      }),
      task({
        id: TASK_IDS.restricted,
        agent_id: "agent-coder",
        restricted: true,
        created_at: "2026-12-26T00:02:00Z",
      }),
      task({
        id: TASK_IDS.reviewer,
        agent_id: "agent-reviewer",
        status: "running",
        created_at: "2026-12-26T00:03:00Z",
      }),
    ];
    const decisions = [decision({ category: "b2", status: "pending" })];

    renderFlow({ mode: "relay", run, tasks, decisions });

    const flow = screen.getByRole("region", { name: "Workflow flow" });
    expect(flow).toHaveAttribute("data-workflow-mode", "relay");
    expect(flow).toHaveClass("min-w-0");
    expect(flow.querySelector("[data-workflow-strip]")).toHaveClass("overflow-x-auto");
    expect(flow.querySelector("[data-workflow-relay-strip]")).toHaveClass("w-max");

    const coding = flow.querySelector('[data-workflow-step="coding"]');
    expect(coding).toHaveAttribute("data-workflow-state", "done");
    expect(coding).toHaveTextContent("Coding");
    expect(coding).toHaveTextContent("R2/10");
    expect(coding).toHaveTextContent("Coder");
    expect(coding?.querySelector("[data-workflow-check]")).toBeInTheDocument();

    const reviewing = flow.querySelector('[data-workflow-step="reviewing"]');
    expect(reviewing).toHaveAttribute("data-workflow-state", "active");
    expect(reviewing).toHaveTextContent("Review");
    expect(reviewing).toHaveTextContent("Reviewer");
    expect(reviewing).toHaveTextContent("Fresh review");
    expect(reviewing?.querySelector("[data-workflow-pulse]")).toHaveClass(
      "animate-pulse",
      "motion-reduce:animate-none",
    );

    const fullTesting = flow.querySelector('[data-workflow-step="full_testing"]');
    expect(fullTesting).toHaveAttribute("data-workflow-state", "next");
    expect(fullTesting).toHaveClass("border-dashed", "border-info/50");
    expect(flow.querySelector('[data-workflow-step="delivery"]')).toHaveAttribute("data-workflow-state", "pending");

    expect(flow.querySelector("[data-workflow-rework]")).toHaveTextContent("Rework ×1");
    const b2 = flow.querySelector('[data-workflow-branch="b2"]');
    expect(b2).toHaveAttribute("data-workflow-state", "danger");
    expect(b2).toHaveTextContent("B2 human redline");
    expect(b2).toHaveTextContent("×1");

    const hint = flow.querySelector("[data-workflow-next-step]");
    expect(hint).toHaveAttribute("data-workflow-next-kind", "reviewing");
    expect(hint).toHaveTextContent("Now: R2 fresh review → next: full test");
    expect(flow.textContent).not.toMatch(/\b(in_progress|in_review)\b/);

    const expand = screen.getByRole("button", { name: "Expand workflow details" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(expand.querySelector("svg")).toHaveClass("transition-transform", "motion-reduce:transition-none");
    expect(flow.querySelector("[data-workflow-expanded]")).toBeNull();
    expect(api.listTaskMessages).not.toHaveBeenCalled();

    await userEvent.click(expand);

    const collapse = screen.getByRole("button", { name: "Collapse workflow details" });
    expect(collapse).toHaveAttribute("aria-expanded", "true");
    expect(collapse.querySelector("svg")).toHaveClass("rotate-90");
    const expanded = flow.querySelector("[data-workflow-expanded]");
    expect(expanded).toBeInTheDocument();
    expect(expanded).toHaveTextContent("Rework loop");
    expect(expanded).toHaveTextContent("B1 arbitration");
    expect(expanded).toHaveTextContent("B2 redline");
    expect(expanded).toHaveTextContent("R9 fresh review");

    const rows = flow.querySelectorAll("[data-workflow-history-row]");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("#1");
    expect(rows[0]).toHaveTextContent("Coder");
    expect(rows[0]).toHaveTextContent("1m 5s");
    expect(rows[1]).toHaveTextContent("Reviewer");

    await userEvent.click(rows[0] as HTMLElement);
    await waitFor(() => expect(api.listTaskMessages).toHaveBeenCalledWith(TASK_IDS.coder));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-transcript-task", TASK_IDS.coder);
    expect(transcriptSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      open: true,
      task: expect.objectContaining({ id: TASK_IDS.coder }),
      finalFocus: false,
    }));

    (rows[1] as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(api.listTaskMessages).toHaveBeenCalledWith(TASK_IDS.reviewer));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-transcript-task", TASK_IDS.reviewer);
    expect(transcriptSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      open: true,
      task: expect.objectContaining({ id: TASK_IDS.reviewer }),
      finalFocus: true,
    }));
  });

  it("shows blocker identifiers and a dashed next step while queued", () => {
    renderFlow({
      mode: "relay",
      run: relayRun({
        stage: "queued_dependency",
        waiting_on_blockers: [blocker("AGEN-343"), blocker("AGEN-344")],
      }),
      tasks: [],
    });

    const flow = screen.getByRole("region", { name: "Workflow flow" });
    const blockers = flow.querySelector('[data-workflow-step="blockers"]');
    expect(blockers).toHaveAttribute("data-workflow-state", "active");
    expect(blockers).toHaveTextContent("Prerequisites");
    expect(blockers).toHaveTextContent("AGEN-343, AGEN-344");
    expect(flow.querySelector('[data-workflow-step="coding"]')).toHaveAttribute("data-workflow-state", "next");
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveAttribute(
      "data-workflow-next-kind",
      "queued_dependency",
    );
  });

  it("renders paused warning states and the paused-from hint", () => {
    renderFlow({
      mode: "relay",
      run: relayRun({
        stage: "paused",
        paused_from_stage: "reviewing",
        round: 3,
      }),
      decisions: [decision({ category: "b2", status: "pending" })],
    });

    const flow = screen.getByRole("region", { name: "Workflow flow" });
    expect(flow.querySelector('[data-workflow-step="reviewing"]')).toHaveAttribute("data-workflow-state", "warning");
    expect(flow.querySelector('[data-workflow-branch="b2"]')).toHaveAttribute("data-workflow-state", "warning");
    expect(flow.querySelector("[data-workflow-rework]")).toHaveTextContent("Rework ×2");
    const hint = flow.querySelector("[data-workflow-next-step]");
    expect(hint).toHaveAttribute("data-workflow-next-kind", "paused");
    expect(hint).toHaveTextContent("Now: paused from Reviewing → next: resume the relay to continue");
  });

  it("renders a compact chain, expands all earlier steps, and opens transcripts", async () => {
    const tasks = [
      task({
        id: TASK_IDS.chainReview,
        agent_id: "agent-coder",
        status: "running",
        workflow_step: "review",
        created_at: "2026-12-26T05:00:00Z",
      }),
      task({
        id: TASK_IDS.chainImplement,
        agent_id: "agent-builder",
        status: "completed",
        workflow_step: "implement",
        created_at: "2026-12-26T02:00:00Z",
        started_at: "2026-12-26T02:00:00Z",
        completed_at: "2026-12-26T02:01:05Z",
      }),
      task({
        id: TASK_IDS.chainPlan,
        agent_id: "agent-planner",
        status: "completed",
        workflow_step: "plan",
        created_at: "2026-12-26T01:00:00Z",
      }),
      task({
        id: TASK_IDS.chainDeploy,
        agent_id: "agent-deployer",
        status: "completed",
        created_at: "2026-12-26T04:00:00Z",
      }),
      task({
        id: TASK_IDS.chainTest,
        agent_id: "agent-tester",
        status: "failed",
        workflow_step: "test",
        created_at: "2026-12-26T03:00:00Z",
      }),
    ];

    renderFlow({ mode: "chain", tasks });

    const flow = screen.getByRole("region", { name: "Workflow flow" });
    expect(flow).toHaveAttribute("data-workflow-mode", "chain");
    expect(flow.querySelector("[data-workflow-strip]")).toHaveClass("overflow-x-auto");
    expect(flow.querySelector("[data-workflow-chain-strip]")).toHaveClass("w-max");

    const compactSteps = [...flow.querySelectorAll("[data-workflow-chain-step]")];
    expect(compactSteps.map((node) => node.getAttribute("data-workflow-chain-step"))).toEqual([
      TASK_IDS.chainImplement,
      TASK_IDS.chainTest,
      TASK_IDS.chainDeploy,
      TASK_IDS.chainReview,
    ]);
    expect(compactSteps[0]).toHaveTextContent("implement");
    expect(compactSteps[0]).toHaveTextContent("Completed");
    expect(compactSteps[0]).toHaveTextContent("1m 5s");
    expect(compactSteps[0]).toHaveClass("focus-visible:outline-solid", "motion-reduce:transition-none");
    expect(compactSteps[2]).toHaveTextContent("Deployer");
    expect(flow.textContent).not.toContain("plan");

    const collapsed = flow.querySelector('[data-workflow-collapsed="1"]');
    expect(collapsed).toHaveTextContent("+1");
    expect(collapsed).toHaveAttribute("aria-label", "Show 1 more");
    const expand = screen.getByRole("button", { name: "Expand workflow details" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(expand.querySelector("svg")).toHaveClass("motion-reduce:transition-none");
    expect(flow.querySelector(`[data-workflow-chain-step="${TASK_IDS.chainReview}"] [data-workflow-pulse]`)).toHaveClass(
      "motion-reduce:animate-none",
    );
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveTextContent(
      "Now: review is running → next: output conclusion",
    );
    expect(api.listTaskMessages).not.toHaveBeenCalled();

    await userEvent.click(collapsed as HTMLElement);

    expect([...flow.querySelectorAll("[data-workflow-chain-step]")].map((node) =>
      node.getAttribute("data-workflow-chain-step"))).toEqual([
      TASK_IDS.chainPlan,
      TASK_IDS.chainImplement,
      TASK_IDS.chainTest,
      TASK_IDS.chainDeploy,
      TASK_IDS.chainReview,
    ]);
    expect(flow.querySelector("[data-workflow-collapsed]")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse workflow details" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(flow).toHaveTextContent("plan");

    const plan = flow.querySelector(`[data-workflow-chain-step="${TASK_IDS.chainPlan}"]`) as HTMLElement;
    expect(plan).toHaveAttribute("aria-label", "Open transcript for plan");
    await userEvent.click(plan);
    await waitFor(() => expect(api.listTaskMessages).toHaveBeenCalledWith(TASK_IDS.chainPlan));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-transcript-task", TASK_IDS.chainPlan);

    await userEvent.click(screen.getByRole("button", { name: "Collapse workflow details" }));
    expect(flow.querySelectorAll("[data-workflow-chain-step]")).toHaveLength(4);
    expect(flow.querySelector('[data-workflow-collapsed="1"]')).toBeInTheDocument();
  });

  it("renders a three-segment single capsule and opens its transcript on demand", async () => {
    const running = task({
      id: TASK_IDS.singleRun,
      agent_id: "agent-builder",
      status: "running",
      workflow_step: "implement",
    });
    renderFlow({ mode: "single", tasks: [running] });

    let flow = screen.getByRole("region", { name: "Workflow flow" });
    expect(flow).toHaveAttribute("data-workflow-mode", "single");
    expect(flow.querySelector("[data-workflow-capsule]")).toBeInTheDocument();
    expect(flow.querySelector('[data-workflow-segment="dispatched"]')).toHaveAttribute("data-workflow-state", "done");
    const runSegment = flow.querySelector('[data-workflow-segment="run"]');
    expect(runSegment).toHaveAttribute("data-workflow-state", "active");
    expect(runSegment).toHaveTextContent("Builder");
    expect(runSegment).toHaveTextContent("implement");
    expect(runSegment).toHaveTextContent("Working");
    expect(flow.querySelector('[data-workflow-segment="conclusion"]')).toHaveAttribute("data-workflow-state", "next");
    expect(flow.querySelector("[data-workflow-pulse]")).toHaveClass("animate-pulse", "motion-reduce:animate-none");
    expect(flow.querySelector("[data-workflow-expand]")).toBeNull();
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveTextContent(
      "Now: implement is running → next: output conclusion",
    );
    expect(api.listTaskMessages).not.toHaveBeenCalled();

    const runButton = flow.querySelector(`[data-workflow-single-node="${TASK_IDS.singleRun}"]`) as HTMLElement;
    expect(runButton).toHaveAttribute("aria-label", "Open transcript for Builder · implement");
    await userEvent.click(runButton);
    await waitFor(() => expect(api.listTaskMessages).toHaveBeenCalledWith(TASK_IDS.singleRun));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-transcript-task", TASK_IDS.singleRun);

    cleanup();

    const completed = task({
      id: TASK_IDS.singleDone,
      agent_id: "agent-builder",
      status: "completed",
      workflow_step: "implement",
      started_at: "2026-12-26T02:00:00Z",
      completed_at: "2026-12-26T02:01:05Z",
    });
    renderFlow({ mode: "single", tasks: [completed] });

    flow = screen.getByRole("region", { name: "Workflow flow" });
    for (const segment of ["dispatched", "run", "conclusion"]) {
      expect(flow.querySelector(`[data-workflow-segment="${segment}"]`)).toHaveAttribute("data-workflow-state", "done");
    }
    expect(flow.querySelectorAll("[data-workflow-check]")).toHaveLength(3);
    expect(flow).toHaveTextContent("1m 5s");
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveTextContent(
      "Now: run completed → next: none, review the output",
    );
    expect(flow.querySelector("[data-workflow-expand]")).toBeNull();
  });

  it("renders Chinese labels and covers direct-pass delivery without raw stage tokens", () => {
    renderFlow({
      mode: "relay",
      run: relayRun({
        stage: "approved",
        full_test_cmd: null,
        delivery: delivery({ status: "delivered" }),
      }),
      tasks: [],
    }, "zh-Hans");

    const flow = screen.getByRole("region", { name: "工作流流程" });
    expect(flow).toHaveTextContent("已交付");
    expect(flow).toHaveTextContent("直通跳过");
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveTextContent(
      "当前：已交付 → 下一步：无，接力已完成",
    );
    expect(flow.textContent).not.toMatch(/\b(approved|delivered|in_progress|in_review)\b/);
  });
});

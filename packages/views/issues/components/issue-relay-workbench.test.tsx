import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { api } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import { issueKeys, issueTasksOptions } from "@multica/core/issues/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { Agent, AgentRuntime, AgentTask, IssueBlocker, IssueRelayState, RelayDecision, RelayRun } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { IssueRelayWorkbench, pickWorkbenchTask } from "./issue-relay-workbench";

const { toast, dispatchReasonCodeMock } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  dispatchReasonCodeMock: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
const errorCodeMock = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/api", () => ({
  api: {
    listTasksByIssue: vi.fn(), cancelTask: vi.fn(), rerunTask: vi.fn(),
    createTaskSupplement: vi.fn(), createComment: vi.fn(), listTaskMessages: vi.fn(),
    listAgents: vi.fn(), getIssueRelay: vi.fn(), startIssueRelay: vi.fn(),
    pauseIssueRelay: vi.fn(), resumeIssueRelay: vi.fn(), resolveIssueRelayDecision: vi.fn(),
    updateIssueRelayCommands: vi.fn(), updateIssueRelayDelivery: vi.fn(), listRuntimes: vi.fn(),
  },
  dispatchReasonCode: dispatchReasonCodeMock,
  errorCode: errorCodeMock,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace" }));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) => (id === "agent-1" ? "Coder" : `Agent ${id}`),
  }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));
vi.mock("../../common/task-transcript/agent-transcript-dialog", () => ({
  AgentTranscriptDialog: ({ task, isLive }: { task: { id: string; status: string }; isLive?: boolean }) => (
    <div
      role="dialog"
      data-transcript-task={task.id}
      data-transcript-status={task.status}
      data-transcript-live={String(isLive)}
    >
      Full transcript
    </div>
  ),
}));

function task(overrides: Partial<AgentTask> & { handoff_note?: string } = {}): AgentTask {
  return {
    id: "task-1", agent_id: "agent-1", runtime_id: "runtime-1", issue_id: "issue-1", status: "completed",
    priority: 0, created_at: "2026-09-07T00:00:00Z", started_at: null, dispatched_at: null,
    completed_at: null, result: null, error: null, ...overrides,
  } as AgentTask;
}

function agent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1", workspace_id: "workspace", runtime_id: "runtime-1", name: "Coder",
    description: "", instructions: "", avatar_url: null, runtime_mode: "local",
    runtime_config: {}, custom_args: [], visibility: "workspace", permission_mode: "private",
    invocation_targets: [], status: "idle", max_concurrent_tasks: 1, model: "", owner_id: null,
    skills: [], created_at: "2026-09-07T00:00:00Z", updated_at: "2026-09-07T00:00:00Z",
    archived_at: null, archived_by: null, ...overrides,
  };
}

function runtime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "runtime-1", workspace_id: "workspace", daemon_id: "daemon-1", name: "Claude (host)",
    custom_name: null, runtime_mode: "local", provider: "claude", launch_header: "",
    status: "online", device_info: "", metadata: {}, owner_id: null, visibility: "private",
    last_seen_at: null, created_at: "2026-09-07T00:00:00Z", updated_at: "2026-09-07T00:00:00Z",
    ...overrides,
  };
}

function relayRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1", issue_id: "issue-1", coder_agent_id: "agent-1", reviewer_agent_id: "agent-2",
    lead_agent_id: null, stage: "coding", round: 1, max_context_rounds: 8, max_total_rounds: 10,
    focused_test_cmd: null, full_test_cmd: null, active_task_id: "task-1",
    pending_handoff_note: null, last_summary: null, blocked_reason: null, paused_from_stage: null,
    revision: 1, created_by_user_id: "user-1", created_at: "2026-09-07T00:00:00Z",
    updated_at: "2026-09-07T00:00:00Z", force_fresh_session: false, can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    ...overrides,
  };
}

function decision(overrides: Partial<RelayDecision> = {}): RelayDecision {
  return {
    id: "decision-1", relay_run_id: "run-1", round: 1, category: "b2", title: "Choose an approach",
    context_summary: "The migration changes a public contract.",
    options: [
      { id: "A", label: "Keep the old contract", recommended: false },
      { id: "B", label: "Adopt the new contract", recommended: true },
    ],
    status: "pending", decision_source: null, chosen_option: null, resolution_note: null,
    resolved_by_actor_type: null, resolved_by_actor_id: null, created_at: "2026-09-07T00:00:00Z",
    resolved_at: null, ...overrides,
  };
}

function setup(
  tasks: AgentTask[],
  options: {
    relay?: IssueRelayState;
    agents?: Agent[];
    runtimes?: AgentRuntime[];
    blockers?: IssueBlocker[];
    historyTasks?: AgentTask[];
    cachedHistoryTasks?: AgentTask[];
  } = {},
): { container: HTMLElement; client: QueryClient } {
  const historyTasks = options.historyTasks ?? tasks;
  vi.mocked(api.listTasksByIssue).mockImplementation(async (_issueId, _includeDescendants, query) =>
    query?.view === "timeline" ? tasks : historyTasks,
  );
  vi.mocked(api.listAgents).mockResolvedValue(options.agents ?? []);
  vi.mocked(api.listRuntimes).mockResolvedValue(options.runtimes ?? []);
  vi.mocked(api.getIssueRelay).mockResolvedValue(options.relay ?? { run: null, decisions: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (options.cachedHistoryTasks) {
    client.setQueryData(
      issueTasksOptions("issue-1", false, "history").queryKey,
      options.cachedHistoryTasks,
    );
  }
  const wrap = (children: ReactNode) => (
    <TooltipProvider><QueryClientProvider client={client}>{children}</QueryClientProvider></TooltipProvider>
  );
  const { container } = renderWithI18n(wrap(<IssueRelayWorkbench issueId="issue-1" blockers={options.blockers} />));
  return { container, client };
}

const workbench = () => screen.findByRole("region", { name: "Run workbench" });

beforeEach(() => {
  dispatchReasonCodeMock.mockReturnValue(undefined);
  errorCodeMock.mockReturnValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("pickWorkbenchTask", () => {
  it("prefers running over starting over queued, then falls back to the newest run", () => {
    const queued = task({ id: "q", status: "queued", created_at: "2026-09-07T00:00:05Z" });
    const starting = task({ id: "s", status: "dispatched", created_at: "2026-09-07T00:00:04Z" });
    const running = task({ id: "r", status: "running", created_at: "2026-09-07T00:00:01Z" });
    const done = task({ id: "d", status: "completed", created_at: "2026-09-07T00:00:09Z" });
    expect(pickWorkbenchTask([queued, starting, running, done])?.id).toBe("r");
    expect(pickWorkbenchTask([queued, starting, done])?.id).toBe("s");
    expect(pickWorkbenchTask([queued, done])?.id).toBe("q");
    const older = task({ id: "old", status: "failed", created_at: "2026-09-06T00:00:00Z" });
    expect(pickWorkbenchTask([older, done])?.id).toBe("d");
  });

  it("ignores restricted runs and returns nothing for an empty list", () => {
    expect(pickWorkbenchTask([])).toBeUndefined();
    expect(pickWorkbenchTask([task({ restricted: true, status: "running" })])).toBeUndefined();
  });
});

describe("IssueRelayWorkbench", () => {
  it("renders nothing when the issue has no runs or only restricted runs", async () => {
    const { container } = setup([task({ restricted: true })]);
    await waitFor(() => expect(api.listTasksByIssue).toHaveBeenCalled());
    expect(container.querySelector("[data-relay-workbench]")).toBeNull();
  });

  it("keeps a non-relay workbench and flow on timeline tasks over cached history", async () => {
    const completed = task({
      id: "task-done", status: "completed", workflow_step: "implement",
      created_at: "2026-09-07T00:02:00Z",
    });
    const staleFallback = task({
      id: "task-fallback", agent_id: "agent-2", status: "dispatched",
      workflow_step: "review", created_at: "2026-09-07T00:01:00Z",
    });
    const cachedHistory = [completed, staleFallback];
    setup([completed], {
      relay: { run: null, decisions: [] },
      historyTasks: cachedHistory,
      cachedHistoryTasks: cachedHistory,
    });

    const flow = await screen.findByRole("region", { name: "Workflow flow" });
    expect(flow).toHaveAttribute("data-workflow-mode", "single");
    expect(flow.querySelector('[data-workflow-single-node="task-done"]')).toBeInTheDocument();
    expect(flow.querySelector('[data-workflow-chain-step="task-fallback"]')).toBeNull();
    const bench = await workbench();
    expect(bench).toHaveAttribute("data-relay-workbench", "task-done");
    expect(bench.querySelector("[data-workbench-status]")).toHaveTextContent("Completed");
    expect(bench).not.toHaveTextContent("Agent agent-2");

    await waitFor(() => expect(api.listTasksByIssue).toHaveBeenCalledTimes(1));
    expect(api.listTasksByIssue).toHaveBeenCalledWith("issue-1", false, { view: "timeline" });
  });

  it("shows agent, status, step, workdir, branch and session continuity", async () => {
    setup([task({
      status: "completed", workflow_step: "review", relative_work_dir: "ws/task-1",
      relative_durable_work_dir: "projects/app", branch_name: "agent/j/abc12345",
      session_id: "0123456789abcdef", session_mode: "resumed",
    })]);
    const bench = within(await workbench());
    expect(bench.getByText("Coder")).toBeInTheDocument();
    expect(bench.getByText("Completed")).toBeInTheDocument();
    expect(bench.getByText("review")).toBeInTheDocument();
    expect(bench.getByText("projects/app")).toBeInTheDocument();
    expect(bench.queryByText("ws/task-1")).not.toBeInTheDocument();
    expect(bench.getByText("agent/j/abc12345")).toBeInTheDocument();
    expect(bench.getByText("01234567")).toBeInTheDocument();
    expect(bench.getByText("Resumed")).toBeInTheDocument();
    expect(bench.queryByText("Earlier session lost")).not.toBeInTheDocument();
  });

  it("falls back to the relative task workdir and never renders the raw host path", async () => {
    setup([task({ work_dir: "/home/alice/secret/repo", relative_work_dir: "ws/task-1", durable_work_dir: "/home/alice/durable" })]);
    const bench = await workbench();
    expect(within(bench).getByText("ws/task-1")).toBeInTheDocument();
    expect(bench.innerHTML).not.toContain("/home/alice");
  });

  it("marks a fresh session and flags a missing rollout", async () => {
    setup([task({ session_mode: "fresh", session_rollout_missing: true, retired_session_id: "old-session" })]);
    const bench = within(await workbench());
    expect(bench.getByText("Fresh")).toBeInTheDocument();
    expect(bench.getByText("Earlier session lost")).toBeInTheDocument();
    expect(bench.queryByLabelText("Copy session ID")).not.toBeInTheDocument();
  });

  it("shows a resumed run as resumed instead of trusting a pinned force-fresh column", async () => {
    setup([task({ status: "completed", session_id: "abc123456789", session_mode: "resumed" })]);
    const bench = within(await workbench());
    expect(bench.getByText("Resumed")).toBeInTheDocument();
    expect(bench.queryByText("Fresh")).not.toBeInTheDocument();
  });

  it("omits the continuity badge when the backend cannot name the mode", async () => {
    setup([task({ session_id: "abc123456789" })]);
    const bench = await workbench();
    expect(within(bench).queryByText("Resumed")).not.toBeInTheDocument();
    expect(within(bench).queryByText("Fresh")).not.toBeInTheDocument();
    expect(bench.querySelector("[data-workbench-continuity]")).toBeNull();
  });

  it("copies the full session id", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setup([task({ session_id: "0123456789abcdef" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Copy session ID" }));
    expect(writeText).toHaveBeenCalledWith("0123456789abcdef");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Session ID copied"));
  });

  it("reports a failed copy without throwing", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setup([task({ session_id: "0123456789abcdef" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Copy session ID" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not copy the session ID"));
    log.mockRestore();
  });

  it("offers continue and fresh reruns on a finished run and posts the matching fresh flag", async () => {
    vi.mocked(api.rerunTask).mockResolvedValue(task({ id: "task-2", status: "queued" }));
    setup([task({ status: "failed" })]);
    const bench = within(await workbench());
    expect(bench.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    await userEvent.click(bench.getByRole("button", { name: "Continue session" }));
    await waitFor(() => expect(api.rerunTask).toHaveBeenLastCalledWith("task-1", { fresh: false }));
    await userEvent.click(bench.getByRole("button", { name: "Fresh session" }));
    await waitFor(() => expect(api.rerunTask).toHaveBeenLastCalledWith("task-1", { fresh: true }));
  });

  it("explains a refused rerun with the permission message", async () => {
    const error = new Error("forbidden");
    vi.mocked(api.rerunTask).mockRejectedValue(error);
    dispatchReasonCodeMock.mockImplementation((e: unknown) => (e === error ? "invocation_not_allowed" : undefined));
    setup([task({ status: "completed" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Continue session" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not retried — you don't have permission to use this agent"));
  });

  it("shows a generic message when the rerun fails", async () => {
    vi.mocked(api.rerunTask).mockRejectedValue(new Error("boom"));
    setup([task({ status: "cancelled" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Fresh session" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not start the rerun"));
  });

  it("confirms before stopping a live run and has no rerun buttons", async () => {
    vi.mocked(api.cancelTask).mockResolvedValue(task({ status: "cancelled" }));
    setup([task({ status: "running" })]);
    const bench = within(await workbench());
    expect(bench.queryByRole("button", { name: "Continue session" })).not.toBeInTheDocument();
    await userEvent.click(bench.getByRole("button", { name: "Stop" }));
    expect(api.cancelTask).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Stop run" }));
    await waitFor(() => expect(api.cancelTask).toHaveBeenCalledWith("issue-1", "task-1"));
  });

  it("still reports a failed stop after the workbench unmounts", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(api.cancelTask).mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    const { container } = setup([task({ status: "running" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stop run" }));
    await waitFor(() => expect(api.cancelTask).toHaveBeenCalled());
    cleanup();
    expect(container.querySelector("[data-relay-workbench]")).toBeNull();
    reject(new Error("boom"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to cancel run"));
  });

  it("can stop a queued run", async () => {
    setup([task({ status: "queued" })]);
    expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("steers the running run itself, not the issue's current assignee", async () => {
    vi.mocked(api.createTaskSupplement).mockResolvedValue({ id: "comment-1" } as Awaited<ReturnType<typeof api.createTaskSupplement>>);
    setup([task({ status: "running", agent_id: "mention-agent", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    const input = await screen.findByRole("textbox", { name: "Message for the running agent" });
    const send = screen.getByRole("button", { name: "Steer" });
    expect(send).toBeDisabled();
    await userEvent.type(input, "  use the v2 API  ");
    await userEvent.click(send);
    await waitFor(() => expect(api.createTaskSupplement).toHaveBeenCalledTimes(1));
    const [issueId, taskId, content, requestId] = vi.mocked(api.createTaskSupplement).mock.calls[0]!;
    expect([issueId, taskId, content]).toEqual(["issue-1", "task-1", "use the v2 API"]);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("steers a run on an unassigned issue", async () => {
    vi.mocked(api.createTaskSupplement).mockResolvedValue({ id: "comment-1" } as Awaited<ReturnType<typeof api.createTaskSupplement>>);
    setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message for the running agent" }), "take the other file{enter}");
    await waitFor(() => expect(api.createTaskSupplement).toHaveBeenCalledWith(
      "issue-1", "task-1", "take the other file", expect.any(String),
    ));
  });

  it("reuses one client request id when the same draft is resent", async () => {
    vi.mocked(api.createTaskSupplement)
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ id: "comment-1" } as Awaited<ReturnType<typeof api.createTaskSupplement>>);
    setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    const input = await screen.findByRole("textbox", { name: "Message for the running agent" });
    await userEvent.type(input, "hold on{enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not send the message"));
    expect(input).toHaveValue("hold on");
    await userEvent.type(input, "{enter}");
    await waitFor(() => expect(api.createTaskSupplement).toHaveBeenCalledTimes(2));
    const first = vi.mocked(api.createTaskSupplement).mock.calls[0]![3];
    const second = vi.mocked(api.createTaskSupplement).mock.calls[1]![3];
    expect(second).toBe(first);
  });

  it("keeps the draft recoverable after the turn ends and the run leaves running", async () => {
    const ended = new Error("conflict");
    vi.mocked(api.createTaskSupplement).mockRejectedValue(ended);
    errorCodeMock.mockImplementation((error: unknown) => (error === ended ? "task_supplement_turn_ended" : undefined));
    const { client } = setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message for the running agent" }), "check the migration{enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The run ended before the message was delivered"));

    // The 409 path refetches tasks; the run is now terminal and unrunnable.
    const finished = task({ status: "completed", completed_at: "2026-09-07T00:10:00Z" });
    vi.mocked(api.listTasksByIssue).mockResolvedValue([finished]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [finished]));
    await waitFor(() => expect(document.querySelector("[data-relay-workbench]")).toHaveTextContent("Completed"));
    const unsent = await screen.findByText("check the migration");
    expect(unsent.closest("[data-workbench-unsent]")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message for the running agent" })).not.toBeInTheDocument();
    expect(within(await workbench()).getByText("The run ended before this message was delivered.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("copies and dismisses a preserved draft", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const ended = new Error("conflict");
    vi.mocked(api.createTaskSupplement).mockRejectedValue(ended);
    errorCodeMock.mockImplementation((error: unknown) => (error === ended ? "task_supplement_turn_ended" : undefined));
    const { client } = setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message for the running agent" }), "keep this{enter}");
    const finished = task({ status: "completed" });
    vi.mocked(api.listTasksByIssue).mockResolvedValue([finished]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [finished]));
    await waitFor(() => expect(document.querySelector("[data-workbench-unsent]")).not.toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("keep this");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Unsent steer draft copied"));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(document.querySelector("[data-workbench-unsent]")).toBeNull();
    expect(client.getQueryData(issueKeys.tasks("issue-1"))).toBeDefined();
  });

  it("posts a preserved draft as an ordinary comment", async () => {
    const ended = new Error("conflict");
    vi.mocked(api.createTaskSupplement).mockRejectedValue(ended);
    errorCodeMock.mockImplementation((error: unknown) => (error === ended ? "task_supplement_turn_ended" : undefined));
    vi.mocked(api.createComment).mockResolvedValue({ id: "comment-9" } as Awaited<ReturnType<typeof api.createComment>>);
    const { client } = setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message for the running agent" }), "land it later{enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The run ended before the message was delivered"));

    const finished = task({ status: "completed" });
    vi.mocked(api.listTasksByIssue).mockResolvedValue([finished]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [finished]));

    await userEvent.click(await screen.findByRole("button", { name: "Post as comment" }));
    await waitFor(() => expect(vi.mocked(api.createComment).mock.calls[0]?.slice(0, 2)).toEqual(["issue-1", "land it later"]));
    await waitFor(() => expect(document.querySelector("[data-workbench-unsent]")).toBeNull());
  });

  it("keeps the preserved draft when posting it fails", async () => {
    const ended = new Error("conflict");
    vi.mocked(api.createTaskSupplement).mockRejectedValue(ended);
    errorCodeMock.mockImplementation((error: unknown) => (error === ended ? "task_supplement_turn_ended" : undefined));
    vi.mocked(api.createComment).mockRejectedValue(new Error("boom"));
    const { client } = setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    await userEvent.type(await screen.findByRole("textbox", { name: "Message for the running agent" }), "keep me{enter}");
    const finished = task({ status: "failed" });
    vi.mocked(api.listTasksByIssue).mockResolvedValue([finished]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [finished]));

    await userEvent.click(await screen.findByRole("button", { name: "Post as comment" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not post the draft"));
    expect(document.querySelector("[data-workbench-unsent-text]")).toHaveTextContent("keep me");
  });

  it("explains that the run ended and keeps the draft", async () => {
    const ended = new Error("conflict");
    vi.mocked(api.createTaskSupplement).mockRejectedValue(ended);
    errorCodeMock.mockImplementation((error: unknown) => (error === ended ? "task_supplement_turn_ended" : undefined));
    setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    const input = await screen.findByRole("textbox", { name: "Message for the running agent" });
    await userEvent.type(input, "too late{enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The run ended before the message was delivered"));
    expect(input).toHaveValue("too late");
  });

  it("hides the steer input when the run cannot take extra input", async () => {
    setup([
      task({ id: "a", status: "running", can_supplement: false, supplement_capability: "task-supplement-v1" }),
    ]);
    await workbench();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("resets a run's stop confirmation when the workbench switches runs", async () => {
    vi.mocked(api.cancelTask).mockResolvedValue(task({ id: "task-b", status: "cancelled" }));
    const first = task({ id: "task-a", status: "running" });
    const second = task({ id: "task-b", status: "running", created_at: "2026-09-07T00:05:00Z" });
    const { client } = setup([first]);
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();

    vi.mocked(api.listTasksByIssue).mockResolvedValue([second]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [second]));

    // The confirmation belonged to the finished run, not to the next one.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    const stop = within(await workbench()).getByRole("button", { name: "Stop" });
    expect(stop).toBeEnabled();
    await userEvent.click(stop);
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stop run" }));
    await waitFor(() => expect(api.cancelTask).toHaveBeenCalledWith("issue-1", "task-b"));
  });

  it("does not carry a stopping state from one run to the next", async () => {
    let settle!: () => void;
    vi.mocked(api.cancelTask).mockReturnValue(new Promise((resolve) => { settle = () => resolve(task({ status: "cancelled" })); }));
    const first = task({ id: "task-a", status: "running" });
    const second = task({ id: "task-b", status: "running", created_at: "2026-09-07T00:05:00Z" });
    const { client } = setup([first]);
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stop run" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Stopping..." })).toBeDisabled());

    vi.mocked(api.listTasksByIssue).mockResolvedValue([second]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [second]));

    await waitFor(() => expect(document.querySelector("[data-relay-workbench]")).toHaveAttribute("data-relay-workbench", "task-b"));
    expect(within(await workbench()).getByRole("button", { name: "Stop" })).toBeEnabled();
    settle();
  });

  it("closes the first run's transcript when the workbench switches runs", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([]);
    const first = task({ id: "task-a", status: "completed" });
    const second = task({ id: "task-b", status: "completed", created_at: "2026-09-07T00:05:00Z" });
    const { client } = setup([first]);
    await userEvent.click(await screen.findByRole("button", { name: "Transcript" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Full transcript");

    vi.mocked(api.listTasksByIssue).mockResolvedValue([second]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [second]));

    // The dialog belonged to the run that is gone, so the next run starts
    // without it and opens its own transcript on demand.
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(within(await workbench()).getByRole("button", { name: "Transcript" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Full transcript");
  });

  it("opens the transcript for any run", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([]);
    setup([task({ status: "completed" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Transcript" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Full transcript");
  });

  it("shows live heartbeat without warning when a running task emits recent events", async () => {
    const now = Date.parse("2026-09-07T00:05:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { client } = setup([task({ id: "task-live", status: "running", started_at: "2026-09-07T00:01:00Z" })]);
    act(() => {
      client.setQueryData(chatKeys.taskMessages("task-live"), [
        { task_id: "task-live", issue_id: "issue-1", seq: 1, type: "tool_use", created_at: "2026-09-07T00:04:45Z" },
      ]);
    });

    const bench = await workbench();
    const hb = bench.querySelector("[data-workbench-heartbeat]");
    expect(hb).not.toBeNull();
    expect(hb).not.toHaveAttribute("data-heartbeat-stale");
    expect(hb).toHaveTextContent("Elapsed 4m");
    expect(hb).toHaveTextContent("Last event 15s ago");
    expect(hb?.querySelector("[data-heartbeat-warning]")).toBeNull();
    vi.restoreAllMocks();
  });

  it("shows a soft warning when a running task has loaded empty messages past the threshold and clears timer on completion", async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const now = Date.parse("2026-09-07T00:05:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const running = task({ id: "task-silent", status: "running", started_at: "2026-09-07T00:01:00Z" });
    const { client } = setup([running]);
    act(() => {
      client.setQueryData(chatKeys.taskMessages("task-silent"), []);
    });

    const bench = await workbench();
    const hb = bench.querySelector("[data-workbench-heartbeat]");
    expect(hb).toHaveAttribute("data-heartbeat-stale", "true");
    expect(hb).toHaveTextContent("Elapsed 4m");
    expect(hb).toHaveTextContent("No output yet (4m)");
    expect(hb).toHaveTextContent("Waiting for output for a while");

    clearIntervalSpy.mockClear();
    const finished = task({ id: "task-silent", status: "completed", started_at: "2026-09-07T00:01:00Z", completed_at: "2026-09-07T00:05:00Z" });
    vi.mocked(api.listTasksByIssue).mockResolvedValue([finished]);
    act(() => client.setQueryData(issueKeys.tasks("issue-1"), [finished]));

    await waitFor(() => expect(bench.querySelector("[data-workbench-heartbeat]")).toBeNull());
    expect(clearIntervalSpy).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("suppresses idle duration and stale warning while messages are still loading", async () => {
    const now = Date.parse("2026-09-07T00:05:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const uuid = "4a2e8d1c-7f9b-4e2a-9c1d-123456789abc";
    vi.mocked(api.listTaskMessages).mockReturnValue(new Promise(() => {}));
    setup([task({ id: uuid, status: "running", started_at: "2026-09-07T00:01:00Z" })]);

    const bench = await workbench();
    const hb = bench.querySelector("[data-workbench-heartbeat]");
    expect(hb).not.toBeNull();
    expect(hb).toHaveTextContent("Elapsed 4m");
    expect(hb?.querySelector("[data-heartbeat-idle]")).toBeNull();
    expect(hb?.querySelector("[data-heartbeat-warning]")).toBeNull();
    expect(hb).not.toHaveAttribute("data-heartbeat-stale");
    vi.restoreAllMocks();
  });

  it("suppresses idle duration and stale warning when loading task messages fails", async () => {
    const now = Date.parse("2026-09-07T00:05:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const uuid = "4a2e8d1c-7f9b-4e2a-9c1d-123456789abd";
    vi.mocked(api.listTaskMessages).mockRejectedValue(new Error("network"));
    setup([task({ id: uuid, status: "running", started_at: "2026-09-07T00:01:00Z" })]);

    const bench = await workbench();
    await waitFor(() => expect(api.listTaskMessages).toHaveBeenCalledWith(uuid));
    const hb = bench.querySelector("[data-workbench-heartbeat]");
    expect(hb).not.toBeNull();
    expect(hb).toHaveTextContent("Elapsed 4m");
    expect(hb?.querySelector("[data-heartbeat-idle]")).toBeNull();
    expect(hb?.querySelector("[data-heartbeat-warning]")).toBeNull();
    expect(hb).not.toHaveAttribute("data-heartbeat-stale");
    vi.restoreAllMocks();
  });

  it.each(["queued", "dispatched", "waiting_local_directory"] as const)(
    "does not mount the heartbeat bar or start a timer for %s tasks",
    async (status) => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      try {
        setup([task({ id: `task-${status}`, status, created_at: "2026-09-07T00:00:00Z" })]);
        const bench = await workbench();
        expect(bench.querySelector("[data-workbench-heartbeat]")).toBeNull();
        // Filter out Testing Library's own 50ms waitFor polling interval.
        expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(0);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );
});

describe("8+2 relay", () => {
  it("offers no relay entry point with fewer than two runnable agents", async () => {
    setup([], { agents: [agent()] });
    await waitFor(() => expect(api.listAgents).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Start 8+2 Relay" })).not.toBeInTheDocument();
    expect(document.querySelector("[data-relay-workbench]")).toBeNull();
  });

  it("starts a relay from an empty workbench with the configured commands", async () => {
    const started: IssueRelayState = { run: relayRun(), decisions: [] };
    vi.mocked(api.startIssueRelay).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(started);
      return started;
    });
    setup([], { agents: [agent(), agent({ id: "agent-2", name: "Reviewer" })] });
    await userEvent.click(await screen.findByRole("button", { name: "Start 8+2 Relay" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Focused test command" }), "pnpm test");
    await userEvent.type(screen.getByRole("textbox", { name: "Full test command" }), "make check");
    await userEvent.click(screen.getByRole("button", { name: "Start relay" }));

    await waitFor(() => expect(api.startIssueRelay).toHaveBeenCalledWith("issue-1", {
      coder_agent_id: "agent-1",
      reviewer_agent_id: "agent-2",
      focused_test_cmd: "pnpm test",
      full_test_cmd: "make check",
    }));
    expect(await screen.findByTestId("relay-round-badge")).toHaveTextContent("R1/10 (8+2)");
  });

  it("loads full task history to attribute a timeline full-test failure", async () => {
    const run = relayRun({
      stage: "b2_blocked",
      round: 1,
      active_task_id: null,
      full_test_cmd: "make check",
    });
    const timelineTasks = [
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        workflow_step: "in_progress", result: { comment: "implemented" },
        created_at: "2026-09-07T00:01:00Z",
      }),
      task({
        id: "task-review", agent_id: "agent-2", status: "completed",
        workflow_step: "in_progress", result: { comment: "no protocol lines in this reply" },
        created_at: "2026-09-07T00:02:00Z",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "failed",
        workflow_step: "in_progress", result: null, error: "exit status 1",
        created_at: "2026-09-07T00:03:00Z",
      }),
    ];
    const historyTasks = timelineTasks.map((item) => item.id === "task-full"
      ? task({
          id: item.id, agent_id: item.agent_id, status: "failed",
          workflow_step: "in_progress",
          handoff_note: "Relay round 1/10 — Full test\nRun the full acceptance command: make check",
          result: null, error: "exit status 1", created_at: item.created_at,
        })
      : item);

    setup(timelineTasks, {
      relay: {
        run,
        decisions: [decision({ category: "b2", status: "pending", title: "Run failed" })],
      },
      historyTasks,
    });

    const flow = await screen.findByRole("region", { name: "Workflow flow" });
    await waitFor(() => expect(api.listTasksByIssue).toHaveBeenCalledWith("issue-1", false));
    await waitFor(() => expect(flow.querySelector('[data-workflow-step="full_testing"]'))
      .toHaveAttribute("data-workflow-state", "danger"));
    expect(flow.querySelector('[data-workflow-step="coding"]')).toHaveAttribute("data-workflow-state", "done");
    expect(flow.querySelector('[data-workflow-step="reviewing"]')).toHaveAttribute("data-workflow-state", "done");
  });

  it("prefers terminal history when the timeline query lags", async () => {
    const run = relayRun({
      stage: "b2_blocked",
      round: 1,
      active_task_id: null,
      full_test_cmd: "make check",
    });
    const timelineTasks = [
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        workflow_step: "in_progress", result: { comment: "implemented" },
        created_at: "2026-09-07T00:01:00Z",
      }),
      task({
        id: "task-review", agent_id: "agent-2", status: "completed",
        workflow_step: "in_progress", result: { comment: "no protocol lines in this reply" },
        created_at: "2026-09-07T00:02:00Z",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        workflow_step: "in_progress", started_at: "2026-09-07T00:03:00Z",
        completed_at: null, result: null, error: null,
        created_at: "2026-09-07T00:03:00Z",
      }),
    ];
    const historyTasks = timelineTasks.map((item) => item.id === "task-full"
      ? task({
          id: item.id, agent_id: item.agent_id, status: "failed",
          workflow_step: "in_progress",
          handoff_note: "Relay round 1/10 — Full test\nRun the full acceptance command: make check",
          started_at: "2026-09-07T00:03:00Z", completed_at: "2026-09-07T00:06:00Z",
          result: null, error: "exit status 1", created_at: item.created_at,
        })
      : item);

    setup(timelineTasks, {
      relay: {
        run,
        decisions: [decision({ category: "b2", status: "pending", title: "Run failed" })],
      },
      historyTasks,
    });

    const flow = await screen.findByRole("region", { name: "Workflow flow" });
    await waitFor(() => expect(flow.querySelector('[data-workflow-step="full_testing"]'))
      .toHaveAttribute("data-workflow-state", "danger"));
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveAttribute("data-workflow-next-kind", "b2_blocked");
    expect(await workbench()).toHaveTextContent("Failed");

    await userEvent.click(screen.getByRole("button", { name: "Expand workflow details" }));
    const row = flow.querySelector('[data-workflow-history-row="task-full"]') as HTMLElement;
    expect(row).toHaveTextContent("3m");
    await userEvent.click(row);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("data-transcript-task", "task-full");
    expect(dialog).toHaveAttribute("data-transcript-status", "failed");
    expect(dialog).toHaveAttribute("data-transcript-live", "false");
  });

  it("keeps terminal timeline evidence when the history query lags", async () => {
    const run = relayRun({
      stage: "b2_blocked",
      round: 1,
      active_task_id: null,
      full_test_cmd: "make check",
    });
    const timelineTasks = [
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        workflow_step: "in_progress", result: { comment: "implemented" },
        created_at: "2026-09-07T00:01:00Z",
      }),
      task({
        id: "task-review", agent_id: "agent-2", status: "completed",
        workflow_step: "in_progress", result: { comment: "no protocol lines in this reply" },
        created_at: "2026-09-07T00:02:00Z",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "failed",
        workflow_step: "in_progress", started_at: "2026-09-07T00:03:00Z",
        completed_at: "2026-09-07T00:06:00Z",
        result: { comment: "acceptance command failed" }, error: "exit status 1",
        session_rollout_missing: true, retired_session_id: "old-session",
        created_at: "2026-09-07T00:03:00Z",
      }),
    ];
    const historyTasks = timelineTasks.map((item) => item.id === "task-full"
      ? task({
          id: item.id, agent_id: item.agent_id, status: "running",
          workflow_step: "in_progress",
          handoff_note: "Relay round 1/10 — Full test\nRun the full acceptance command: make check",
          session_id: "0123456789abcdef", session_mode: "resumed",
          started_at: "2026-09-07T00:03:00Z", completed_at: null,
          result: null, error: null, created_at: item.created_at,
        })
      : item);

    setup(timelineTasks, {
      relay: {
        run,
        decisions: [decision({ category: "b2", status: "pending", title: "Run failed" })],
      },
      historyTasks,
    });

    const flow = await screen.findByRole("region", { name: "Workflow flow" });
    await waitFor(() => expect(flow.querySelector('[data-workflow-step="full_testing"]'))
      .toHaveAttribute("data-workflow-state", "danger"));
    expect(flow.querySelector("[data-workflow-next-step]")).toHaveAttribute("data-workflow-next-kind", "b2_blocked");
    const bench = await workbench();
    expect(bench).toHaveTextContent("Failed");
    expect(bench.querySelector("[data-workbench-session]")).toBeNull();
    expect(bench.querySelector("[data-workbench-continuity]")).toBeNull();
    expect(bench.querySelector("[data-workbench-rollout-missing]")).not.toBeNull();
    expect(bench).toHaveTextContent("Earlier session lost");
    expect(bench).not.toHaveTextContent("01234567");

    await userEvent.click(screen.getByRole("button", { name: "Expand workflow details" }));
    const row = flow.querySelector('[data-workflow-history-row="task-full"]') as HTMLElement;
    expect(row).toHaveTextContent("3m");
    await userEvent.click(row);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("data-transcript-task", "task-full");
    expect(dialog).toHaveAttribute("data-transcript-status", "failed");
    expect(dialog).toHaveAttribute("data-transcript-live", "false");
  });

  it("preserves cached terminal evidence when a stage transition stops history fetching", async () => {
    const b2Run = relayRun({
      stage: "b2_blocked",
      round: 1,
      active_task_id: null,
      full_test_cmd: "make check",
    });
    const approved: IssueRelayState = {
      run: relayRun({ stage: "approved", active_task_id: null, full_test_cmd: "make check" }),
      decisions: [],
    };
    const timelineTasks = [
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        workflow_step: "in_progress", result: { comment: "implemented" },
        created_at: "2026-09-07T00:01:00Z",
      }),
      task({
        id: "task-review", agent_id: "agent-2", status: "completed",
        workflow_step: "in_progress", result: { comment: "no protocol lines in this reply" },
        created_at: "2026-09-07T00:02:00Z",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        workflow_step: "in_progress", started_at: "2026-09-07T00:03:00Z",
        completed_at: null, result: null, error: null,
        created_at: "2026-09-07T00:03:00Z",
      }),
    ];
    const historyTasks = timelineTasks.map((item) => item.id === "task-full"
      ? task({
          id: item.id, agent_id: item.agent_id, status: "failed",
          workflow_step: "in_progress",
          handoff_note: "Relay round 1/10 — Full test\nRun the full acceptance command: make check",
          started_at: "2026-09-07T00:03:00Z", completed_at: "2026-09-07T00:06:00Z",
          result: null, error: "exit status 1", created_at: item.created_at,
        })
      : item);
    vi.mocked(api.listTaskMessages).mockResolvedValue([]);
    vi.mocked(api.resolveIssueRelayDecision).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(approved);
      return approved;
    });

    setup(timelineTasks, {
      relay: {
        run: b2Run,
        decisions: [decision({ category: "b2", status: "pending", title: "Run failed" })],
      },
      historyTasks,
    });

    const flow = await screen.findByRole("region", { name: "Workflow flow" });
    await waitFor(() => expect(flow.querySelector('[data-workflow-step="full_testing"]'))
      .toHaveAttribute("data-workflow-state", "danger"));
    expect(await workbench()).toHaveTextContent("Failed");

    const card = await screen.findByTestId("relay-b2-card");
    await userEvent.click(within(card).getByRole("button", { name: "Accept & mark approved" }));
    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "approve_as_is",
      resolution_note: "",
      override: false,
      accept_approved: true,
    }));
    await waitFor(() => expect(document.querySelector("[data-relay-panel] [data-relay-stage]"))
      .toHaveAttribute("data-relay-stage", "approved"));

    const bench = await workbench();
    expect(bench).toHaveAttribute("data-relay-workbench", "task-full");
    expect(bench.querySelector("[data-workbench-status]")).toHaveTextContent("Failed");
    expect(within(bench).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    await userEvent.click(within(bench).getByRole("button", { name: "Transcript" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("data-transcript-task", "task-full");
    expect(dialog).toHaveAttribute("data-transcript-status", "failed");
    expect(dialog).toHaveAttribute("data-transcript-live", "false");
  });

  it("shows the round, fresh round-9 review, and pause/resume controls", async () => {
    const paused: IssueRelayState = { run: relayRun({ stage: "paused", round: 9, can_resume: true }), decisions: [] };
    vi.mocked(api.pauseIssueRelay).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(paused);
      return paused;
    });
    vi.mocked(api.resumeIssueRelay).mockResolvedValue({ run: relayRun({ stage: "reviewing", round: 9 }), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "reviewing", round: 9, force_fresh_session: true }), decisions: [] },
    });

    expect(await screen.findByTestId("relay-round-badge")).toHaveTextContent("R9/10 (8+2)");
    expect(screen.getByText("Round 9 clean full-diff review")).toBeInTheDocument();
    expect(screen.getByText("Reviewing")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(api.pauseIssueRelay).toHaveBeenCalledWith("issue-1"));
    await userEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(api.resumeIssueRelay).toHaveBeenCalledWith("issue-1"));
  });

  it("does not show the fresh-review pill while coding in round 9", async () => {
    setup([], { relay: { run: relayRun({ stage: "coding", round: 9 }), decisions: [] } });
    expect(await screen.findByTestId("relay-round-badge")).toHaveTextContent("R9/10 (8+2)");
    expect(screen.queryByText("Round 9 clean full-diff review")).not.toBeInTheDocument();
  });

  it("resumes a blocked run with no pending B2 decision", async () => {
    vi.mocked(api.resumeIssueRelay).mockResolvedValue({ run: relayRun({ stage: "coding" }), decisions: [] });
    setup([], { relay: { run: relayRun({ stage: "b2_blocked", can_resume: true }), decisions: [] } });

    await userEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(api.resumeIssueRelay).toHaveBeenCalledWith("issue-1"));
  });

  it("resumes a failed run", async () => {
    vi.mocked(api.resumeIssueRelay).mockResolvedValue({ run: relayRun({ stage: "coding" }), decisions: [] });
    setup([], { relay: { run: relayRun({ stage: "failed", can_resume: true }), decisions: [] } });

    await userEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(api.resumeIssueRelay).toHaveBeenCalledWith("issue-1"));
  });

  it("resumes an orphaned working stage when can_resume is true and no B2 is pending", async () => {
    vi.mocked(api.resumeIssueRelay).mockResolvedValue({ run: relayRun({ stage: "reviewing", can_resume: false }), decisions: [] });
    setup([], { relay: { run: relayRun({ stage: "reviewing", active_task_id: "task-dead", can_resume: true }), decisions: [] } });

    expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(api.resumeIssueRelay).toHaveBeenCalledWith("issue-1"));
  });

  it("hides resume on a working stage while a B2 decision is pending", async () => {
    setup([], {
      relay: {
        run: relayRun({ stage: "coding", active_task_id: "task-dead", can_resume: true }),
        decisions: [decision()],
      },
    });

    expect(await screen.findByTestId("relay-b2-card")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
  });

  it("still reports a failed resume after the panel unmounts", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(api.resumeIssueRelay).mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    const { container } = setup([], {
      relay: { run: relayRun({ stage: "coding", active_task_id: "task-dead", can_resume: true }), decisions: [] },
    });

    await userEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(api.resumeIssueRelay).toHaveBeenCalledWith("issue-1"));
    cleanup();
    expect(container.querySelector("[data-relay-panel]")).toBeNull();
    reject(new Error("boom"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not update the relay"));
  });

  it("leaves a pending B2 decision to its card instead of offering a second resume", async () => {
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked", can_resume: true }), decisions: [decision()] },
    });

    expect(await screen.findByTestId("relay-b2-card")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
  });

  it("submits a B2 redline decision with the picked option and note", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockResolvedValue({ run: relayRun({ stage: "coding" }), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked", round: 4 }), decisions: [decision()] },
    });

    const card = await screen.findByTestId("relay-b2-card");
    expect(within(card).getByText("Human Redline Decision Required (B2)")).toBeInTheDocument();
    expect(within(card).getByText("Recommended")).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: /^B/ }));
    await userEvent.type(within(card).getByRole("textbox", { name: "Custom decision" }), "Ship B");
    await userEvent.click(within(card).getByRole("button", { name: "Approve & Resume" }));

    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "B",
      resolution_note: "Ship B",
      override: false,
    }));
  });

  it("sends a custom B2 decision when no option is picked", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockResolvedValue({ run: relayRun({ stage: "coding" }), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked" }), decisions: [decision()] },
    });

    const card = await screen.findByTestId("relay-b2-card");
    await userEvent.type(within(card).getByRole("textbox", { name: "Custom decision" }), "Split the migration");
    await userEvent.click(within(card).getByRole("button", { name: "Approve & Resume" }));

    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "custom",
      resolution_note: "Split the migration",
      override: false,
    }));
  });

  it("accepts a B2 as approved without picking an option", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockResolvedValue({ run: relayRun({ stage: "approved" }), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked" }), decisions: [decision()] },
    });

    const card = await screen.findByTestId("relay-b2-card");
    expect(within(card).getByRole("button", { name: "Approve & Resume" })).toBeDisabled();
    await userEvent.click(within(card).getByRole("button", { name: "Accept & mark approved" }));

    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "approve_as_is",
      resolution_note: "",
      override: false,
      accept_approved: true,
    }));
  });

  it("keeps the optional note when accepting a B2 as approved", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockResolvedValue({ run: relayRun({ stage: "approved" }), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked" }), decisions: [decision()] },
    });

    const card = await screen.findByTestId("relay-b2-card");
    await userEvent.type(within(card).getByRole("textbox", { name: "Custom decision" }), "  Ship as-is  ");
    await userEvent.click(within(card).getByRole("button", { name: "Accept & mark approved" }));

    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "approve_as_is",
      resolution_note: "Ship as-is",
      override: false,
      accept_approved: true,
    }));
  });

  it("disables both B2 actions while the decision is being resolved", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockReturnValue(new Promise(() => {}));
    setup([], {
      relay: { run: relayRun({ stage: "b2_blocked" }), decisions: [decision()] },
    });

    const card = await screen.findByTestId("relay-b2-card");
    await userEvent.click(within(card).getByRole("button", { name: "Accept & mark approved" }));

    await waitFor(() => expect(within(card).getByRole("button", { name: "Approve & Resume" })).toBeDisabled());
    expect(within(card).getByRole("button", { name: "Accept & mark approved" })).toBeDisabled();
  });

  it("logs a lead B1 decision and lets a person override it", async () => {
    vi.mocked(api.resolveIssueRelayDecision).mockResolvedValue({ run: relayRun({ stage: "coding" }), decisions: [] });
    setup([], {
      relay: {
        run: relayRun({ stage: "coding" }),
        decisions: [decision({
          category: "b1", status: "resolved", decision_source: "lead_agent",
          chosen_option: "A", resolution_note: "Keeps the contract stable",
        })],
      },
    });

    const log = await screen.findByTestId("relay-b1-log");
    expect(within(log).getByText("Lead Auto-Decisions (B1)")).toBeInTheDocument();
    expect(within(log).getByText("Decided by Lead")).toBeInTheDocument();
    expect(within(log).getByText("Keeps the contract stable")).toBeInTheDocument();

    await userEvent.click(within(log).getByRole("button", { name: "Override" }));
    await userEvent.click(within(log).getByRole("button", { name: /^B/ }));
    await userEvent.type(within(log).getByRole("textbox", { name: "Custom decision" }), "Use the new contract");
    await userEvent.click(within(log).getByRole("button", { name: "Apply Override & Re-run" }));

    await waitFor(() => expect(api.resolveIssueRelayDecision).toHaveBeenCalledWith("issue-1", "decision-1", {
      chosen_option: "B",
      resolution_note: "Use the new contract",
      override: true,
    }));
  });

  it("labels a B1 still waiting on the lead as pending instead of decided", async () => {
    setup([], {
      relay: {
        run: relayRun({ stage: "b1_pending" }),
        decisions: [decision({ category: "b1", status: "pending", decision_source: null, chosen_option: null })],
      },
    });

    const log = await screen.findByTestId("relay-b1-log");
    expect(within(log).getByText("Lead deciding")).toBeInTheDocument();
    expect(within(log).queryByText("Decided by Lead")).not.toBeInTheDocument();
    expect(within(log).queryByRole("button", { name: "Override" })).not.toBeInTheDocument();
  });

  it("hides the Override action in stages the decision endpoint rejects", async () => {
    setup([], {
      relay: {
        run: relayRun({ stage: "reviewing" }),
        decisions: [decision({ category: "b1", status: "resolved", decision_source: "lead_agent", chosen_option: "A" })],
      },
    });

    const log = await screen.findByTestId("relay-b1-log");
    expect(within(log).getByText("Decided by Lead")).toBeInTheDocument();
    expect(within(log).queryByRole("button", { name: "Override" })).not.toBeInTheDocument();
  });
});

function richAgents(): Agent[] {
  return [
    agent({ model: "deepseek-v4.1-flash", thinking_level: "high", instructions: "Write focused changes." }),
    agent({
      id: "agent-2", name: "Reviewer", runtime_id: "runtime-2", model: "gpt-5.1",
      thinking_level: "medium", instructions: "Review strictly.",
    }),
    agent({ id: "agent-3", name: "Lead", runtime_id: "runtime-2", model: "gpt-5.1" }),
  ];
}

function richRuntimes(): AgentRuntime[] {
  return [
    runtime(),
    runtime({ id: "runtime-2", name: "xdcode (host)", provider: "xdcode" }),
  ];
}

async function openDetails(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole("button", { name: "Flow & prompts" }));
  const details = document.querySelector("[data-relay-details]");
  expect(details).not.toBeNull();
  return details as HTMLElement;
}

describe("relay whitebox", () => {
  it("shows provider, model and thinking on each role chip", async () => {
    setup([], {
      relay: { run: relayRun({ lead_agent_id: "agent-3" }), decisions: [] },
      agents: richAgents(),
      runtimes: richRuntimes(),
    });

    expect(await screen.findByText("claude · deepseek-v4.1-flash · high")).toBeInTheDocument();
    expect(screen.getByText("xdcode · gpt-5.1 · medium")).toBeInTheDocument();
    expect(screen.getByText("xdcode · gpt-5.1")).toBeInTheDocument();
  });

  it("omits the runtime badge when the agent or runtime is unknown", async () => {
    setup([], {
      relay: { run: relayRun(), decisions: [] },
      agents: [agent({ model: "" })],
      runtimes: [],
    });

    await screen.findByTestId("relay-round-badge");
    expect(document.querySelector("[data-relay-agent-runtime]")).toBeNull();
  });

  it("shows provider and model beside each agent in the start form", async () => {
    setup([], { agents: richAgents(), runtimes: richRuntimes() });

    await userEvent.click(await screen.findByRole("button", { name: "Start 8+2 Relay" }));
    await userEvent.click(screen.getByRole("combobox", { name: "Coder agent" }));

    expect(await screen.findByRole("option", { name: /Coder/ }))
      .toHaveTextContent("claude · deepseek-v4.1-flash · high");
    expect(screen.getByRole("combobox", { name: "Coder agent" })).toHaveTextContent("Coder");
  });

  it("expands the flow, commands and queued handoff prompt", async () => {
    setup([], {
      relay: {
        run: relayRun({
          round: 2,
          focused_test_cmd: "pnpm test issues",
          full_test_cmd: "make check",
          pending_handoff_note: "Relay round 2/10 — Coding\nPlease fix the parser.",
        }),
        decisions: [],
      },
      agents: richAgents(),
      runtimes: richRuntimes(),
    });

    const details = await openDetails();

    expect(details).toHaveTextContent("The Dock backend runs the state machine");
    expect(details.querySelector('[data-relay-stage-step="coder"]')).toHaveAttribute("data-active");
    expect(details.querySelector('[data-relay-stage-step="reviewer"]')).not.toHaveAttribute("data-active");
    expect(details.querySelector('[data-relay-command="focused"]')).toHaveTextContent("pnpm test issues");
    expect(details.querySelector('[data-relay-command="full"]')).toHaveTextContent("make check");
    expect(details.querySelector("[data-relay-handoff]")).toHaveTextContent("Please fix the parser.");
    expect(details.querySelector('[data-relay-role-prompt="coder"]')).toHaveTextContent("Write focused changes.");
  });

  it("highlights the reviewing phase and the fresh-diff round", async () => {
    setup([], {
      relay: { run: relayRun({ stage: "reviewing", round: 9, force_fresh_session: true }), decisions: [] },
    });

    const details = await openDetails();

    expect(details.querySelector('[data-relay-stage-step="reviewer"]')).toHaveAttribute("data-active");
    expect(details.querySelector('[data-relay-stage-step="reviewer"] [data-relay-details-fresh]'))
      .toHaveTextContent("Fresh session");
    expect(details.querySelector('[data-relay-stage-step="coder"] [data-relay-details-fresh]')).toBeNull();
    expect(details.querySelector('[data-relay-stage-step="full_test"]')).not.toHaveAttribute("data-active");
  });

  it("does not show the fresh badge for round-9 coding", async () => {
    setup([], {
      relay: { run: relayRun({ stage: "coding", round: 9, force_fresh_session: false }), decisions: [] },
    });

    const details = await openDetails();

    expect(details.querySelector("[data-relay-details-fresh]")).toBeNull();
  });

  it("does not show the fresh badge for round-10 reviewing", async () => {
    setup([], {
      relay: { run: relayRun({ stage: "reviewing", round: 10, force_fresh_session: false }), decisions: [] },
    });

    const details = await openDetails();

    expect(details.querySelector("[data-relay-details-fresh]")).toBeNull();
  });

  it("flags a failed run without highlighting a pipeline phase", async () => {
    setup([], {
      relay: { run: relayRun({ stage: "failed" }), decisions: [] },
    });

    const details = await openDetails();

    expect(details.querySelector("[data-relay-details-failed]")).toHaveTextContent("Run failed");
    for (const step of details.querySelectorAll("[data-relay-stage-step]")) {
      expect(step).not.toHaveAttribute("data-active");
    }
  });

  it("still shows a bound agent's prompts after that agent is archived", async () => {
    setup([], {
      relay: { run: relayRun(), decisions: [] },
      agents: [
        agent({ instructions: "Write focused changes." }),
        agent({
          id: "agent-2", name: "Reviewer", instructions: "Review strictly.",
          archived_at: "2026-09-08T00:00:00Z",
        }),
      ],
      runtimes: [runtime()],
    });

    const details = await openDetails();

    expect(details.querySelector('[data-relay-role-prompt="reviewer"]')).toHaveTextContent("Review strictly.");
  });

  it("keeps the paused-from phase highlighted while paused", async () => {
    setup([], {
      relay: {
        run: relayRun({ stage: "paused", paused_from_stage: "full_testing" }),
        decisions: [],
      },
    });

    const details = await openDetails();

    expect(details.querySelector('[data-relay-stage-step="full_test"]')).toHaveAttribute("data-active");
    expect(details.querySelector("[data-relay-details-paused]")).toHaveTextContent("Paused from Full testing");
  });

  it("falls back when commands and role instructions are unset", async () => {
    setup([], {
      relay: { run: relayRun(), decisions: [] },
      agents: [agent()],
      runtimes: [runtime()],
    });

    const details = await openDetails();

    expect(details.querySelector('[data-relay-command="focused"]'))
      .toHaveTextContent("Not set — the Coder picks targeted tests");
    expect(details.querySelector('[data-relay-command="full"]'))
      .toHaveTextContent("Not set — APPROVE completes directly");
    expect(details.querySelector("[data-relay-handoff]")).toBeNull();
    expect(details).toHaveTextContent("No handoff queued");
    expect(details.querySelector('[data-relay-role-prompt="coder"]'))
      .toHaveTextContent("No custom instructions configured");
  });

  it("copies the queued handoff prompt", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setup([], {
      relay: { run: relayRun({ pending_handoff_note: "handoff body" }), decisions: [] },
    });

    await openDetails();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(writeText).toHaveBeenCalledWith("handoff body");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Handoff prompt copied"));
  });

  it("reveals the backend output contracts on demand", async () => {
    setup([], { relay: { run: relayRun(), decisions: [] } });

    await openDetails();
    expect(document.querySelector("[data-relay-contracts]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Backend output contracts" }));

    const contracts = document.querySelector("[data-relay-contracts]");
    expect(contracts).toHaveTextContent("VERDICT: APPROVE | REVISE | BLOCKED");
    expect(contracts).toHaveTextContent("Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.");
    expect(contracts).toHaveTextContent("When a Lead agent handles [B1], reserve [B2] strictly for irreversible destructive actions or public/business redlines.");
    expect(contracts).toHaveTextContent("LEAD_DECISION: A | B | ESCALATE_B2");
    expect(contracts).toHaveTextContent("Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.");
    expect(contracts).toHaveTextContent("LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2");
    expect(contracts).toHaveTextContent("Decide this trade-off using the project specs: Full test blocked by environment");
    expect(contracts).toHaveTextContent("With UPDATE_FULL_TEST, add a line FULL_TEST_CMD: <command> naming the replacement full test command.");
    expect(contracts).toHaveTextContent("FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW");
    expect(contracts).toHaveTextContent("Use ENV_BLOCKED when missing OS dependencies, toolchains, or unrelated baseline build failures prevent the full suite from running (not code regressions).");
  });

  it("edits the test commands in place and saves only the changed one", async () => {
    const saved: IssueRelayState = {
      run: relayRun({ focused_test_cmd: "pnpm test issues", full_test_cmd: "make check" }),
      decisions: [],
    };
    vi.mocked(api.updateIssueRelayCommands).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(saved);
      return saved;
    });
    setup([], {
      relay: { run: relayRun({ focused_test_cmd: "pnpm test", full_test_cmd: "make check" }), decisions: [] },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    const focused = within(details).getByRole("textbox", { name: "Focused test" });
    expect(focused).toHaveValue("pnpm test");
    expect(within(details).getByRole("textbox", { name: "Full test" })).toHaveValue("make check");
    await userEvent.clear(focused);
    await userEvent.type(focused, "pnpm test issues");
    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(api.updateIssueRelayCommands).toHaveBeenCalledWith("issue-1", {
      focused_test_cmd: "pnpm test issues",
    }));
    await waitFor(() => expect(details.querySelector('[data-relay-command="focused"]')).toHaveTextContent("pnpm test issues"));
    expect(within(details).queryByRole("textbox", { name: "Focused test" })).not.toBeInTheDocument();
  });

  it("saves both test commands and clears the one emptied", async () => {
    vi.mocked(api.updateIssueRelayCommands).mockResolvedValue({ run: relayRun(), decisions: [] });
    setup([], {
      relay: { run: relayRun({ stage: "paused", focused_test_cmd: "pnpm test", full_test_cmd: "make check" }), decisions: [] },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    await userEvent.clear(within(details).getByRole("textbox", { name: "Focused test" }));
    const full = within(details).getByRole("textbox", { name: "Full test" });
    await userEvent.clear(full);
    await userEvent.type(full, "make check-fast");
    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(api.updateIssueRelayCommands).toHaveBeenCalledWith("issue-1", {
      focused_test_cmd: "",
      full_test_cmd: "make check-fast",
    }));
  });

  it("sends nothing when the command editor is saved unchanged", async () => {
    setup([], {
      relay: { run: relayRun({ focused_test_cmd: "pnpm test", full_test_cmd: "make check" }), decisions: [] },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    expect(within(details).queryByRole("textbox", { name: "Focused test" })).not.toBeInTheDocument();
    expect(api.updateIssueRelayCommands).not.toHaveBeenCalled();
  });

  it("discards the command draft on cancel", async () => {
    setup([], {
      relay: { run: relayRun({ focused_test_cmd: "pnpm test", full_test_cmd: "make check" }), decisions: [] },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    const focused = within(details).getByRole("textbox", { name: "Focused test" });
    await userEvent.clear(focused);
    await userEvent.type(focused, "pnpm test issues");
    await userEvent.click(within(details).getByRole("button", { name: "Cancel" }));

    expect(api.updateIssueRelayCommands).not.toHaveBeenCalled();
    expect(details.querySelector('[data-relay-command="focused"]')).toHaveTextContent("pnpm test");
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    expect(within(details).getByRole("textbox", { name: "Focused test" })).toHaveValue("pnpm test");
  });

  it("locks the full test command while the full test is running", async () => {
    vi.mocked(api.updateIssueRelayCommands).mockResolvedValue({
      run: relayRun({ stage: "full_testing", focused_test_cmd: "pnpm test issues", full_test_cmd: "make check" }),
      decisions: [],
    });
    setup([], {
      relay: {
        run: relayRun({ stage: "full_testing", focused_test_cmd: "pnpm test", full_test_cmd: "make check" }),
        decisions: [],
      },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    expect(within(details).getByRole("textbox", { name: "Full test" })).toBeDisabled();
    expect(details.querySelector("[data-relay-cmd-full-locked]"))
      .toHaveTextContent("Locked while the full test is running");

    const focused = within(details).getByRole("textbox", { name: "Focused test" });
    await userEvent.clear(focused);
    await userEvent.type(focused, "pnpm test issues");
    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    // The untouched full command stays out of the request: sending it would be refused.
    await waitFor(() => expect(api.updateIssueRelayCommands).toHaveBeenCalledWith("issue-1", {
      focused_test_cmd: "pnpm test issues",
    }));
  });

  it("keeps an untouched command out of the save when it changes underneath the editor", async () => {
    vi.mocked(api.updateIssueRelayCommands).mockResolvedValue({ run: relayRun(), decisions: [] });
    const { client } = setup([], {
      relay: { run: relayRun({ focused_test_cmd: "pnpm test", full_test_cmd: "make check" }), decisions: [] },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    const focused = within(details).getByRole("textbox", { name: "Focused test" });
    await userEvent.clear(focused);
    await userEvent.type(focused, "pnpm test issues");

    // The Lead answered UPDATE_FULL_TEST: the backend swapped the command and
    // started the full test, and the relay event refetched the run.
    vi.mocked(api.getIssueRelay).mockResolvedValue({
      run: relayRun({ stage: "full_testing", focused_test_cmd: "pnpm test", full_test_cmd: "make check-fast" }),
      decisions: [],
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: issueKeys.relay("issue-1") });
    });
    await waitFor(() => expect(within(details).getByRole("textbox", { name: "Full test" })).toBeDisabled());

    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(api.updateIssueRelayCommands).toHaveBeenCalledTimes(1));
    expect(api.updateIssueRelayCommands).toHaveBeenCalledWith("issue-1", { focused_test_cmd: "pnpm test issues" });
  });

  it("surfaces the backend refusal and keeps the command draft", async () => {
    const refusal = "full_test_cmd cannot be replaced while a full test is running; wait for that task to finish or cancel it";
    vi.mocked(api.updateIssueRelayCommands).mockRejectedValue(new Error(refusal));
    setup([], {
      relay: {
        run: relayRun({ stage: "paused", paused_from_stage: "full_testing", full_test_cmd: "make check" }),
        decisions: [],
      },
    });

    const details = await openDetails();
    await userEvent.click(within(details).getByRole("button", { name: "Edit" }));
    const full = within(details).getByRole("textbox", { name: "Full test" });
    await userEvent.clear(full);
    await userEvent.type(full, "make check-fast");
    await userEvent.click(within(details).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(refusal));
    expect(full).toHaveValue("make check-fast");
  });

  it("offers no command editing once the relay is approved", async () => {
    setup([], { relay: { run: relayRun({ stage: "approved", full_test_cmd: "make check" }), decisions: [] } });

    const details = await openDetails();

    expect(within(details).queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(details.querySelector('[data-relay-command="full"]')).toHaveTextContent("make check");
  });

  it("lists only this relay's tasks in chronological order", async () => {
    const run = relayRun({ active_task_id: "task-1" });
    setup([
      task({
        id: "task-1", agent_id: "agent-1", status: "running",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z",
      }),
      task({
        id: "task-2", agent_id: "agent-2", status: "completed",
        created_at: "2026-09-07T00:05:00Z", started_at: "2026-09-07T00:05:00Z",
        completed_at: "2026-09-07T00:06:20Z", workflow_step: "review",
      }),
      task({ id: "task-old", agent_id: "agent-1", created_at: "2026-09-06T23:00:00Z" }),
      task({ id: "task-other", agent_id: "agent-9", created_at: "2026-09-07T00:07:00Z" }),
      task({ id: "task-restricted", agent_id: "agent-2", created_at: "2026-09-07T00:08:00Z", restricted: true }),
    ], {
      relay: { run, decisions: [] },
      agents: richAgents(),
      runtimes: richRuntimes(),
    });

    const details = await openDetails();
    const rows = [...details.querySelectorAll("[data-relay-history-row]")];

    expect(rows.map((row) => row.getAttribute("data-relay-history-row"))).toEqual(["task-1", "task-2"]);
    expect(rows[1]).toHaveTextContent("#2");
    expect(rows[1]).toHaveTextContent("Reviewer");
    expect(rows[1]).toHaveTextContent("xdcode · gpt-5.1 · medium");
    expect(rows[1]).toHaveTextContent("Completed");
    expect(rows[1]).toHaveTextContent("review");
    expect(rows[1]).toHaveTextContent("1m 20s");
  });

  it("renders a stage duration and usage swimlane inside relay details", async () => {
    const run = relayRun({ lead_agent_id: "agent-3", active_task_id: "task-full", stage: "full_testing" });
    setup([
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:01:00Z",
        usage: [{ provider: "claude", model: "m", input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_ticks: 2_000_000_000 }],
      }),
      task({
        id: "task-rev", agent_id: "agent-2", status: "completed",
        created_at: "2026-09-07T00:02:00Z", started_at: "2026-09-07T00:02:00Z", completed_at: "2026-09-07T00:02:30Z",
        workflow_step: "review",
      }),
      task({
        id: "task-lead", agent_id: "agent-3", status: "completed",
        created_at: "2026-09-07T00:03:00Z", started_at: "2026-09-07T00:03:00Z", completed_at: "2026-09-07T00:03:30Z",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        created_at: "2026-09-07T00:04:00Z", started_at: "2026-09-07T00:04:00Z",
      }),
    ], {
      relay: { run, decisions: [] },
      agents: richAgents(),
      runtimes: richRuntimes(),
    });

    const details = await openDetails();
    const swimlane = details.querySelector("[data-relay-swimlane]");
    expect(swimlane).not.toBeNull();
    expect(swimlane).toHaveTextContent("Total 2m");
    expect(swimlane).toHaveTextContent("1.5K tokens");
    expect(swimlane).toHaveTextContent("$0.20");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-code"]')).toHaveAttribute("data-relay-swimlane-role", "coding");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-rev"]')).toHaveAttribute("data-relay-swimlane-role", "review");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-lead"]')).toHaveAttribute("data-relay-swimlane-role", "lead");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-full"]')).toHaveAttribute("data-relay-swimlane-role", "full_test");
  });

  it("omits token and cost totals from the swimlane when no task has usage", async () => {
    const run = relayRun({ active_task_id: null, stage: "approved" });
    setup([
      task({
        id: "task-1", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:00:45Z",
      }),
    ], { relay: { run, decisions: [] } });

    const details = await openDetails();
    const swimlane = details.querySelector("[data-relay-swimlane]");
    expect(swimlane).toHaveTextContent("Total 45s");
    expect(swimlane?.querySelector("[data-relay-swimlane-total-tokens]")).toBeNull();
    expect(swimlane?.querySelector("[data-relay-swimlane-total-cost]")).toBeNull();
  });

  it("classifies workflow_step=in_review tasks by active stage and agent role", async () => {
    const run = relayRun({ lead_agent_id: "agent-3", active_task_id: "task-full", stage: "full_testing" });
    setup([
      task({
        id: "task-code", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:01:00Z",
        workflow_step: "in_review",
      }),
      task({
        id: "task-lead", agent_id: "agent-3", status: "completed",
        created_at: "2026-09-07T00:02:00Z", started_at: "2026-09-07T00:02:00Z", completed_at: "2026-09-07T00:02:30Z",
        workflow_step: "in_review",
      }),
      task({
        id: "task-full", agent_id: "agent-1", status: "running",
        created_at: "2026-09-07T00:04:00Z", started_at: "2026-09-07T00:04:00Z",
        workflow_step: "in_review",
      }),
    ], { relay: { run, decisions: [] } });

    const details = await openDetails();
    const swimlane = details.querySelector("[data-relay-swimlane]");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-code"]')).toHaveAttribute("data-relay-swimlane-role", "coding");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-lead"]')).toHaveAttribute("data-relay-swimlane-role", "lead");
    expect(swimlane?.querySelector('[data-relay-swimlane-row="task-full"]')).toHaveAttribute("data-relay-swimlane-role", "full_test");
  });

  it("shows provider credits without fake 0 tokens or $0.00 for credits-only usage", async () => {
    const run = relayRun({ active_task_id: null, stage: "approved" });
    setup([
      task({
        id: "task-credits", agent_id: "agent-1", status: "completed",
        created_at: "2026-09-07T00:00:00Z", started_at: "2026-09-07T00:00:00Z", completed_at: "2026-09-07T00:00:45Z",
        usage: [{
          provider: "qoder", model: "q", input_tokens: 0, output_tokens: 0,
          cache_read_tokens: 0, cache_write_tokens: 0, credits_micros: 2_500_000,
        }],
      }),
    ], { relay: { run, decisions: [] } });

    const details = await openDetails();
    const swimlane = details.querySelector("[data-relay-swimlane]");
    expect(swimlane?.querySelector("[data-relay-swimlane-total-tokens]")).toBeNull();
    expect(swimlane).toHaveTextContent("2.5 Qoder credits");
    expect(swimlane).not.toHaveTextContent("$0.00");
    expect(swimlane).not.toHaveTextContent("0 tokens");
  });
});

describe("relay delivery card", () => {
  const baseDelivery = {
    status: "pending_review",
    commit_sha: "abc1234def",
    branch: "selfdev/relay-delivery-card",
    diff_stat: " a.go | 10 +++++-----\n b.go |  4 ++--\n 2 files changed, 14 insertions(+), 7 deletions(-)",
    dirty_files: ["M AGENTS.md"],
    test_summary: "make check PASS\nissue-relay suite PASS",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
  };

  it("shows the approved run's Git card and confirms the delivery with a note", async () => {
    const settledState: IssueRelayState = {
      run: relayRun({
        stage: "approved",
        delivery: {
          ...baseDelivery,
          status: "delivered",
          note: "ship it",
          delivered_by_user_id: "user-1",
          delivered_at: "2026-09-07T00:00:00Z",
        },
      }),
      decisions: [],
    };
    vi.mocked(api.updateIssueRelayDelivery).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(settledState);
      return settledState;
    });
    setup([], { relay: { run: relayRun({ stage: "approved", delivery: baseDelivery }), decisions: [] } });

    const card = await screen.findByTestId("relay-delivery-card");
    expect(within(card).getByText("Git delivery")).toBeInTheDocument();
    expect(within(card).getByText("Waiting for confirmation")).toBeInTheDocument();
    expect(within(card).getByText("selfdev/relay-delivery-card")).toBeInTheDocument();
    expect(within(card).getByText("abc1234")).toBeInTheDocument();
    // Structured diff stat list is shown by default and can collapse/expand.
    expect(within(card).getByText("2 files changed")).toBeInTheDocument();
    const fileRows = [...card.querySelectorAll("[data-relay-diff-file]")];
    expect(fileRows).toHaveLength(2);
    expect(fileRows[0]).toHaveTextContent("a.go");
    expect(fileRows[0]).toHaveTextContent("10");
    expect(fileRows[1]).toHaveTextContent("b.go");
    expect(fileRows[1]).toHaveTextContent("4");

    await userEvent.click(within(card).getByRole("button", { name: "2 files changed" }));
    expect(card.querySelector("[data-relay-diff-list]")).toBeNull();

    // Toggling raw view re-expands and keeps multi-line diff stat line breaks intact.
    await userEvent.click(within(card).getByRole("button", { name: "Raw" }));
    const diff = within(card).getByTestId("relay-delivery-diff");
    expect(diff).toHaveClass("whitespace-pre-wrap");
    expect(diff.textContent?.split("\n")).toEqual([
      " a.go | 10 +++++-----",
      " b.go |  4 ++--",
      " 2 files changed, 14 insertions(+), 7 deletions(-)",
    ]);
    expect(within(card).getByTestId("relay-delivery-tests")).toHaveTextContent("issue-relay suite PASS");
    expect(within(card).getByText("1 uncommitted file")).toBeInTheDocument();
    expect(within(card).getByText("M AGENTS.md")).toBeInTheDocument();

    await userEvent.type(within(card).getByLabelText("Handoff note"), "ship it");
    await userEvent.click(within(card).getByRole("button", { name: "Confirm delivered" }));

    await waitFor(() => expect(api.updateIssueRelayDelivery).toHaveBeenCalledWith("issue-1", {
      action: "mark_delivered",
      note: "ship it",
    }));
    expect(await screen.findByText("Delivered")).toBeInTheDocument();
    expect(await screen.findByTestId("relay-delivery-note")).toHaveTextContent("Confirmed by Agent user-1");
    expect(await screen.findByTestId("relay-delivery-note")).toHaveTextContent("ship it");
  });

  it("dismisses the card and stops offering the settle actions", async () => {
    const settledState: IssueRelayState = {
      run: relayRun({
        stage: "approved",
        delivery: {
          ...baseDelivery,
          status: "dismissed",
          delivered_by_user_id: "user-1",
          delivered_at: "2026-09-07T00:00:00Z",
        },
      }),
      decisions: [],
    };
    vi.mocked(api.updateIssueRelayDelivery).mockImplementation(async () => {
      vi.mocked(api.getIssueRelay).mockResolvedValue(settledState);
      return settledState;
    });
    setup([], { relay: { run: relayRun({ stage: "approved", delivery: baseDelivery }), decisions: [] } });

    const card = await screen.findByTestId("relay-delivery-card");
    await userEvent.click(within(card).getByRole("button", { name: "Dismiss" }));

    await waitFor(() => expect(api.updateIssueRelayDelivery).toHaveBeenCalledWith("issue-1", {
      action: "dismiss",
      note: undefined,
    }));
    expect(await screen.findByText("Dismissed")).toBeInTheDocument();
    // A dismissal records who dismissed it; calling that person the confirmer
    // would contradict the badge next to it.
    const note = await screen.findByTestId("relay-delivery-note");
    expect(note).toHaveTextContent("Dismissed by Agent user-1");
    expect(note).not.toHaveTextContent("Confirmed by");
    expect(screen.queryByRole("button", { name: "Confirm delivered" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
  });

  it("does not render a card before the run is approved", async () => {
    setup([], { relay: { run: relayRun({ stage: "full_testing" }), decisions: [] } });
    await screen.findByTestId("relay-round-badge");
    expect(screen.queryByTestId("relay-delivery-card")).not.toBeInTheDocument();
  });

  it("falls back to raw pre for freeform diff stat and scrubs home and non-home absolute paths", async () => {
    setup([], {
      relay: {
        run: relayRun({
          stage: "approved",
          delivery: {
            ...baseDelivery,
            diff_stat: "manual summary for /opt/private/secret/file.ts and /Users/alice/repo/a.ts => /Users/alice/repo/b.ts",
            dirty_files: ["M /Users/alice/secret/repo/a.ts", "R  old.ts -> /Users/alice/new.ts"],
          },
        }),
        decisions: [],
      },
    });

    const card = await screen.findByTestId("relay-delivery-card");
    expect(card.querySelector("[data-relay-diff-structured]")).toBeNull();
    const diff = within(card).getByTestId("relay-delivery-diff");
    expect(diff.tagName).toBe("PRE");
    expect(diff).toHaveTextContent("manual summary for file.ts and repo/a.ts => repo/b.ts");
    expect(card.innerHTML).not.toContain("/Users/alice");
    expect(card.innerHTML).not.toContain("/opt/private/secret");
    expect(within(card).getByText("M secret/repo/a.ts")).toBeInTheDocument();
    expect(within(card).getByText("R old.ts -> new.ts")).toBeInTheDocument();
  });

  it("scrubs non-home absolute paths and rename targets in raw view and copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setup([], {
      relay: {
        run: relayRun({
          stage: "approved",
          delivery: {
            ...baseDelivery,
            diff_stat: [
              " /opt/private/secret/file.ts | 1 +",
              " /Users/alice/repo/a.go => /Users/alice/repo/b.go | 2 +-",
              " 2 files changed, 2 insertions(+), 1 deletion(-)",
            ].join("\n"),
            dirty_files: [],
          },
        }),
        decisions: [],
      },
    });

    const card = await screen.findByTestId("relay-delivery-card");
    expect(card.innerHTML).not.toContain("/Users/alice");
    expect(card.innerHTML).not.toContain("/opt/private/secret");
    expect(within(card).getByText("file.ts")).toBeInTheDocument();
    expect(within(card).getByText("repo/a.go => repo/b.go")).toBeInTheDocument();

    await userEvent.click(within(card).getByRole("button", { name: "Raw" }));
    const raw = within(card).getByTestId("relay-delivery-diff");
    expect(raw.textContent).not.toContain("/Users/alice");
    expect(raw.textContent).not.toContain("/opt/private/secret");
    expect(raw).toHaveTextContent("file.ts | 1 +");
    expect(raw).toHaveTextContent("repo/a.go => repo/b.go | 2 +-");

    await userEvent.click(within(card).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith([
      " file.ts | 1 +",
      " repo/a.go => repo/b.go | 2 +-",
      " 2 files changed, 2 insertions(+), 1 deletion(-)",
    ].join("\n"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Diff stat copied"));
  });

  it("hides the code diff browser when diff_preview is empty or absent", async () => {
    setup([], {
      relay: {
        run: relayRun({
          stage: "approved",
          delivery: { ...baseDelivery, diff_preview: "" },
        }),
        decisions: [],
      },
    });
    const card = await screen.findByTestId("relay-delivery-card");
    expect(card.querySelector("[data-relay-diff-preview]")).toBeNull();
  });

  it("expands a collapsible unified diff preview with semantic line styling, copy and collapse", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const diffPreview = [
      "diff --git a/server/a.go b/server/a.go",
      "--- a/server/a.go",
      "+++ b/server/a.go",
      "@@ -1,3 +1,3 @@",
      " package main",
      "-const url = \"/api/v1/old\"",
      "+const url = \"/api/v1/new\"",
    ].join("\n");
    setup([], {
      relay: {
        run: relayRun({
          stage: "approved",
          delivery: { ...baseDelivery, diff_preview: diffPreview },
        }),
        decisions: [],
      },
    });

    const card = await screen.findByTestId("relay-delivery-card");
    const toggle = within(card).getByRole("button", { name: "Code Diff" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(card).queryByTestId("relay-delivery-diff-preview")).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const viewer = within(card).getByTestId("relay-delivery-diff-preview");
    const lineEls = [...viewer.querySelectorAll("[data-diff-line]")];
    expect(lineEls.map((el) => el.getAttribute("data-diff-line"))).toEqual([
      "header",
      "header",
      "header",
      "hunk",
      "context",
      "del",
      "add",
    ]);
    expect(lineEls[0]).toHaveClass("font-semibold");
    expect(lineEls[3]).toHaveClass("text-info");
    expect(lineEls[5]).toHaveClass("text-destructive");
    expect(lineEls[6]).toHaveClass("text-success");
    // Code paths stay intact (not collapsed to basename).
    expect(lineEls[5]).toHaveTextContent("/api/v1/old");
    expect(lineEls[6]).toHaveTextContent("/api/v1/new");

    const previewContainer = card.querySelector("[data-relay-diff-preview]") as HTMLElement;
    await userEvent.click(within(previewContainer).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(diffPreview);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Code diff copied"));

    await userEvent.click(within(previewContainer).getByRole("button", { name: "Collapse" }));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(card).queryByTestId("relay-delivery-diff-preview")).not.toBeInTheDocument();
  });

  it("reports a failed code diff copy without throwing", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    setup([], {
      relay: {
        run: relayRun({
          stage: "approved",
          delivery: { ...baseDelivery, diff_preview: "+added line" },
        }),
        decisions: [],
      },
    });

    const card = await screen.findByTestId("relay-delivery-card");
    await userEvent.click(within(card).getByRole("button", { name: "Code Diff" }));
    const previewContainer = card.querySelector("[data-relay-diff-preview]") as HTMLElement;
    await userEvent.click(within(previewContainer).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not copy the code diff"));
    log.mockRestore();
  });
});

describe("queued dependency relay", () => {
  const blocker: IssueBlocker = {
    id: "issue-2", identifier: "MUL-2", title: "Land the prerequisite", status: "todo",
    via: "manual", closed: false,
  };

  it("shows the queued stage, the prerequisites it waits on, and resume instead of pause", async () => {
    const run = relayRun({
      stage: "queued_dependency",
      active_task_id: null,
      can_resume: true,
      blocked_reason: "Waiting for prerequisites: MUL-2 (todo)",
      waiting_on_blockers: [{
        issue_id: "issue-2", identifier: "MUL-2", title: "Land the prerequisite",
        status: "todo", relay_stage: "coding",
      }],
    });
    const { container } = setup([], { relay: { run, decisions: [] } });

    expect(await screen.findByText("Waiting on prerequisites")).toBeInTheDocument();
    const waiting = container.querySelector("[data-relay-waiting-blockers]");
    expect(waiting).not.toBeNull();
    expect(waiting).toHaveTextContent("MUL-2");
    expect(waiting).toHaveTextContent("Land the prerequisite");
    expect(waiting).toHaveTextContent("Coding");
    expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
  });

  it("sends wait_for_blockers when the queue-on-start option is checked", async () => {
    setup([], {
      agents: [agent(), agent({ id: "agent-2", name: "Reviewer" })],
      blockers: [blocker],
    });

    await userEvent.click(await screen.findByRole("button", { name: "Start 8+2 Relay" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Wait for prerequisites before starting/ }));
    await userEvent.click(screen.getByRole("button", { name: "Start relay" }));

    await waitFor(() => expect(api.startIssueRelay).toHaveBeenCalledWith("issue-1", expect.objectContaining({
      wait_for_blockers: true,
    })));
  });

  it("hides the queue option when the issue has no prerequisites", async () => {
    setup([], { agents: [agent(), agent({ id: "agent-2", name: "Reviewer" })] });

    await userEvent.click(await screen.findByRole("button", { name: "Start 8+2 Relay" }));
    expect(screen.queryByRole("checkbox", { name: /Wait for prerequisites before starting/ })).not.toBeInTheDocument();
  });
});

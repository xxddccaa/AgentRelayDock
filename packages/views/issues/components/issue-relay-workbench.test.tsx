import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { api } from "@multica/core/api";
import { issueKeys } from "@multica/core/issues/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { Agent, AgentTask, IssueRelayState, RelayDecision, RelayRun } from "@multica/core/types";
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
  AgentTranscriptDialog: () => <div role="dialog">Full transcript</div>,
}));

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1", agent_id: "agent-1", runtime_id: "runtime-1", issue_id: "issue-1", status: "completed",
    priority: 0, created_at: "2026-09-07T00:00:00Z", started_at: null, dispatched_at: null,
    completed_at: null, result: null, error: null, ...overrides,
  };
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

function relayRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1", issue_id: "issue-1", coder_agent_id: "agent-1", reviewer_agent_id: "agent-2",
    lead_agent_id: null, stage: "coding", round: 1, max_context_rounds: 8, max_total_rounds: 10,
    focused_test_cmd: null, full_test_cmd: null, active_task_id: "task-1",
    pending_handoff_note: null, last_summary: null, blocked_reason: null, paused_from_stage: null,
    revision: 1, created_by_user_id: "user-1", created_at: "2026-09-07T00:00:00Z",
    updated_at: "2026-09-07T00:00:00Z", force_fresh_session: false, can_resume: false,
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
  options: { relay?: IssueRelayState; agents?: Agent[] } = {},
): { container: HTMLElement; client: QueryClient } {
  vi.mocked(api.listTasksByIssue).mockResolvedValue(tasks);
  vi.mocked(api.listAgents).mockResolvedValue(options.agents ?? []);
  vi.mocked(api.getIssueRelay).mockResolvedValue(options.relay ?? { run: null, decisions: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const wrap = (children: ReactNode) => (
    <TooltipProvider><QueryClientProvider client={client}>{children}</QueryClientProvider></TooltipProvider>
  );
  const { container } = renderWithI18n(wrap(<IssueRelayWorkbench issueId="issue-1" />));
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

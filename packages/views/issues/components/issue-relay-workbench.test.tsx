import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { api } from "@multica/core/api";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { AgentTask } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { IssueRelayWorkbench, pickWorkbenchTask } from "./issue-relay-workbench";

const { toast, dispatchReasonCodeMock } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
  dispatchReasonCodeMock: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@multica/core/api", () => ({
  api: {
    listTasksByIssue: vi.fn(), cancelTask: vi.fn(), rerunTask: vi.fn(), createComment: vi.fn(),
    listTaskMessages: vi.fn(),
  },
  dispatchReasonCode: dispatchReasonCodeMock,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace" }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Coder" }) }));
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

function setup(tasks: AgentTask[]): { container: HTMLElement; client: QueryClient } {
  vi.mocked(api.listTasksByIssue).mockResolvedValue(tasks);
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
      session_id: "0123456789abcdef", force_fresh_session: false,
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

  it("marks a forced fresh session and flags a missing rollout", async () => {
    setup([task({ force_fresh_session: true, session_rollout_missing: true, retired_session_id: "old-session" })]);
    const bench = within(await workbench());
    expect(bench.getByText("Fresh")).toBeInTheDocument();
    expect(bench.getByText("Earlier session lost")).toBeInTheDocument();
    expect(bench.queryByLabelText("Copy session ID")).not.toBeInTheDocument();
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

  it("can stop a queued run", async () => {
    setup([task({ status: "queued" })]);
    expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("steers a running turn from the workbench with the run id", async () => {
    vi.mocked(api.createComment).mockResolvedValue({ id: "comment-1" } as Awaited<ReturnType<typeof api.createComment>>);
    setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    const input = await screen.findByRole("textbox", { name: "Message for the running agent" });
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    await userEvent.type(input, "  use the v2 API  ");
    await userEvent.click(send);
    await waitFor(() => expect(api.createComment).toHaveBeenCalledWith(
      "issue-1", "use the v2 API", "comment", undefined, undefined, undefined, ["task-1"],
    ));
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("keeps the draft and reports a failed steer", async () => {
    vi.mocked(api.createComment).mockRejectedValue(new Error("boom"));
    setup([task({ status: "running", supplement_capability: "task-supplement-v1", can_supplement: true })]);
    const input = await screen.findByRole("textbox", { name: "Message for the running agent" });
    await userEvent.type(input, "hold on{enter}");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not send the message"));
    expect(input).toHaveValue("hold on");
  });

  it("hides the steer input when the run cannot take extra input", async () => {
    setup([
      task({ id: "a", status: "running", can_supplement: false, supplement_capability: "task-supplement-v1" }),
    ]);
    await workbench();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("opens the transcript for any run", async () => {
    vi.mocked(api.listTaskMessages).mockResolvedValue([]);
    setup([task({ status: "completed" })]);
    await userEvent.click(await screen.findByRole("button", { name: "Transcript" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Full transcript");
  });
});

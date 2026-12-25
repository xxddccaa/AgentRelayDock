import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { api } from "@multica/core/api";
import { issueKeys } from "@multica/core/issues/queries";
import { TooltipProvider } from "@multica/ui/components/ui/tooltip";
import type { SupportedLocale } from "@multica/core/i18n";
import type {
  Agent,
  AgentRuntime,
  DispatchIssueRelayDualReviewResponse,
  RelayRun,
} from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { IssueRelayPanel } from "./issue-relay-panel";

const { toast } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@multica/core/api", () => ({
  api: {
    pauseIssueRelay: vi.fn(),
    resumeIssueRelay: vi.fn(),
    resolveIssueRelayDecision: vi.fn(),
    updateIssueRelayCommands: vi.fn(),
    updateIssueRelayDelivery: vi.fn(),
    dispatchIssueRelayDualReview: vi.fn(),
    startIssueRelay: vi.fn(),
  },
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace" }));
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) => `Agent ${id}`,
  }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => <span /> }));

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-coder",
    workspace_id: "workspace",
    runtime_id: "runtime-1",
    name: "Coder",
    description: "",
    instructions: "",
    avatar_url: null,
    runtime_mode: "local",
    runtime_config: {},
    custom_args: [],
    visibility: "workspace",
    permission_mode: "private",
    invocation_targets: [],
    status: "idle",
    max_concurrent_tasks: 1,
    model: "",
    owner_id: null,
    skills: [],
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    archived_at: null,
    archived_by: null,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "runtime-1",
    workspace_id: "workspace",
    daemon_id: "daemon-1",
    name: "Host runtime",
    custom_name: null,
    runtime_mode: "local",
    provider: "claude",
    launch_header: "",
    status: "online",
    device_info: "",
    metadata: {},
    owner_id: null,
    visibility: "private",
    last_seen_at: null,
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<RelayRun> = {}): RelayRun {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-coder",
    reviewer_agent_id: "agent-reviewer",
    lead_agent_id: "agent-lead",
    stage: "reviewing",
    round: 2,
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
    created_at: "2026-12-25T00:00:00Z",
    updated_at: "2026-12-25T00:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    ...overrides,
  };
}

const DISPATCH_RESPONSE: DispatchIssueRelayDualReviewResponse = {
  task_id: "task-dual-1",
  secondary_reviewer_agent_id: "agent-lead",
  primary_reviewer_agent_id: "agent-reviewer",
  issue_id: "issue-1",
};

function setup(options: {
  run?: RelayRun;
  agents?: Agent[];
  runtimes?: AgentRuntime[];
  locale?: SupportedLocale;
} = {}) {
  const run = options.run ?? makeRun();
  const agents = options.agents ?? [
    makeAgent({ id: "agent-coder", name: "Coder" }),
    makeAgent({ id: "agent-reviewer", name: "Primary Reviewer" }),
    makeAgent({ id: "agent-lead", name: "Lead Reviewer", runtime_id: "runtime-2", model: "opus" }),
  ];
  const runtimes = options.runtimes ?? [
    makeRuntime({ id: "runtime-1", provider: "claude" }),
    makeRuntime({ id: "runtime-2", provider: "codex" }),
  ];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrap = (children: ReactNode) => (
    <TooltipProvider>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </TooltipProvider>
  );
  const result = renderWithI18n(
    wrap(
      <IssueRelayPanel
        issueId="issue-1"
        run={run}
        decisions={[]}
        agents={agents}
        runtimes={runtimes}
      />,
    ),
    { locale: options.locale },
  );
  return { ...result, client, run };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("IssueRelayPanel dual review trigger", () => {
  it("shows the trigger when an eligible secondary reviewer exists", () => {
    setup();
    const trigger = screen.getByTestId("relay-dual-review-trigger");
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveTextContent("Dual Review");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("hides the trigger when only coder and primary reviewer exist", () => {
    setup({
      agents: [
        makeAgent({ id: "agent-coder", name: "Coder" }),
        makeAgent({ id: "agent-reviewer", name: "Primary Reviewer" }),
      ],
    });
    expect(screen.queryByTestId("relay-dual-review-trigger")).not.toBeInTheDocument();
  });

  it("hides the trigger when remaining agents are archived or lack a runtime_id", () => {
    setup({
      agents: [
        makeAgent({ id: "agent-coder", name: "Coder" }),
        makeAgent({ id: "agent-reviewer", name: "Primary Reviewer" }),
        makeAgent({ id: "agent-archived", name: "Archived Bot", archived_at: "2026-12-20T00:00:00Z" }),
        makeAgent({ id: "agent-no-rt", name: "Unbound Bot", runtime_id: "" }),
      ],
    });
    expect(screen.queryByTestId("relay-dual-review-trigger")).not.toBeInTheDocument();
  });

  it("hides the trigger while the relay is queued_dependency", () => {
    setup({ run: makeRun({ stage: "queued_dependency" }) });
    expect(screen.queryByTestId("relay-dual-review-trigger")).not.toBeInTheDocument();
  });

  it("filters out coder, primary reviewer, archived, and runtime-less agents from the selector", async () => {
    const user = userEvent.setup();
    setup({
      agents: [
        makeAgent({ id: "agent-coder", name: "Coder" }),
        makeAgent({ id: "agent-reviewer", name: "Primary Reviewer" }),
        makeAgent({ id: "agent-archived", name: "Archived Bot", archived_at: "2026-12-20T00:00:00Z" }),
        makeAgent({ id: "agent-no-rt", name: "Unbound Bot", runtime_id: "" }),
        makeAgent({ id: "agent-lead", name: "Lead Reviewer", runtime_id: "runtime-2", model: "opus" }),
        makeAgent({ id: "agent-alt", name: "Alt Auditor", runtime_id: "runtime-1", model: "sonnet" }),
      ],
    });

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    const formContainer = document.querySelector("[data-relay-dual-review]") as HTMLElement;
    expect(formContainer).not.toBeNull();

    const trigger = within(formContainer).getByRole("combobox", { name: "Secondary reviewer" });
    expect(trigger).toHaveTextContent("Lead Reviewer");

    await user.click(trigger);
    const listbox = await screen.findByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(within(listbox).getByText("Lead Reviewer")).toBeInTheDocument();
    expect(within(listbox).getByText("codex · opus")).toBeInTheDocument();
    expect(within(listbox).getByText("Alt Auditor")).toBeInTheDocument();
    expect(within(listbox).getByText("claude · sonnet")).toBeInTheDocument();
    expect(within(listbox).queryByText("Coder")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Primary Reviewer")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Archived Bot")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("Unbound Bot")).not.toBeInTheDocument();
  });

  it("submits with a trimmed note, invalidates caches without overwriting relay state, and closes the form", async () => {
    const user = userEvent.setup();
    vi.mocked(api.dispatchIssueRelayDualReview).mockResolvedValue(DISPATCH_RESPONSE);
    const { client, run } = setup();
    const initialRelayState = { run, decisions: [] };
    client.setQueryData(issueKeys.relay("issue-1"), initialRelayState);
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    const noteInput = screen.getByRole("textbox", { name: "Dual review note" });
    expect(noteInput).toHaveAttribute("maxlength", "1200");
    await user.type(noteInput, "  Check lock ordering  ");
    await user.click(screen.getByRole("button", { name: "Request review" }));

    await waitFor(() => {
      expect(api.dispatchIssueRelayDualReview).toHaveBeenCalledWith("issue-1", {
        secondary_reviewer_agent_id: "agent-lead",
        note: "Check lock ordering",
      });
    });
    await waitFor(() => {
      expect(document.querySelector("[data-relay-dual-review]")).toBeNull();
    });
    expect(toast.success).toHaveBeenCalledWith("Dual review dispatched in a fresh session");
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.tasks("issue-1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.relay("issue-1") });
    expect(client.getQueryData(issueKeys.relay("issue-1"))).toEqual(initialRelayState);
  });

  it("omits note when input is blank or whitespace-only", async () => {
    const user = userEvent.setup();
    vi.mocked(api.dispatchIssueRelayDualReview).mockResolvedValue(DISPATCH_RESPONSE);
    setup();

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    const noteInput = screen.getByRole("textbox", { name: "Dual review note" });
    await user.type(noteInput, "   ");
    await user.click(screen.getByRole("button", { name: "Request review" }));

    await waitFor(() => {
      expect(api.dispatchIssueRelayDualReview).toHaveBeenCalledWith("issue-1", {
        secondary_reviewer_agent_id: "agent-lead",
      });
    });
    const payload = vi.mocked(api.dispatchIssueRelayDualReview).mock.calls[0]?.[1];
    expect(payload).not.toHaveProperty("note");
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("disables submit and shows a spinner while dispatch is pending", async () => {
    const user = userEvent.setup();
    let resolveDispatch!: (value: DispatchIssueRelayDualReviewResponse) => void;
    vi.mocked(api.dispatchIssueRelayDualReview).mockReturnValue(
      new Promise((resolve) => {
        resolveDispatch = resolve;
      }),
    );
    setup();

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    const submitBtn = screen.getByRole("button", { name: "Request review" });
    await user.click(submitBtn);

    await waitFor(() => expect(submitBtn).toBeDisabled());
    expect(submitBtn.querySelector("svg.animate-spin")).not.toBeNull();

    resolveDispatch(DISPATCH_RESPONSE);
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("shows toast.error with server message when dispatch rejects", async () => {
    const user = userEvent.setup();
    vi.mocked(api.dispatchIssueRelayDualReview).mockRejectedValue(
      new Error("this issue has unready prerequisite blockers"),
    );
    setup();

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    await user.click(screen.getByRole("button", { name: "Request review" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("this issue has unready prerequisite blockers");
    });
    expect(document.querySelector("[data-relay-dual-review]")).not.toBeNull();
  });

  it("still shows toast.error after unmount if dispatch fails", async () => {
    const user = userEvent.setup();
    let rejectDispatch!: (error: unknown) => void;
    vi.mocked(api.dispatchIssueRelayDualReview).mockReturnValue(
      new Promise((_, reject) => {
        rejectDispatch = reject;
      }),
    );
    setup();

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    await user.click(screen.getByRole("button", { name: "Request review" }));
    await waitFor(() => expect(api.dispatchIssueRelayDualReview).toHaveBeenCalled());

    cleanup();
    rejectDispatch("network down");
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Could not dispatch dual review");
    });
  });

  it("renders Chinese copy when locale is zh-Hans", async () => {
    const user = userEvent.setup();
    vi.mocked(api.dispatchIssueRelayDualReview).mockResolvedValue(DISPATCH_RESPONSE);
    setup({ locale: "zh-Hans" });

    const trigger = screen.getByTestId("relay-dual-review-trigger");
    expect(trigger).toHaveTextContent("交叉会审");

    await user.click(trigger);
    expect(screen.getByText("独立交叉会审")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "副评审智能体" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "重点审查关注点" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "派发会审" }));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith("已派发交叉会审任务（独立干净会话）");
    });
  });

  it("opens the bordered dual-review panel on approved delivered runs while details remain collapsed", async () => {
    const user = userEvent.setup();
    setup({
      run: makeRun({
        stage: "approved",
        delivery: {
          status: "delivered",
          commit_sha: "abc123def4567890",
          branch: "selfdev/r3-dual-review-and-delivery-ux",
          diff_stat: "a.ts | 2 +-\n1 file changed, 1 insertion(+), 1 deletion(-)",
          dirty_files: [],
          test_summary: "Focused tests PASS",
          note: "Verified",
          delivered_by_user_id: "user-1",
          delivered_at: "2026-12-25T02:00:00Z",
        },
      }),
    });

    const detailsToggle = document.querySelector("[data-relay-details-toggle]") as HTMLElement;
    expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector("[data-relay-details]")).toBeNull();

    await user.click(screen.getByTestId("relay-dual-review-trigger"));

    const panel = screen.getByTestId("relay-dual-review-panel");
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveClass("border");
    expect(panel).toHaveAttribute("data-relay-dual-review");
    expect(within(panel).getByRole("combobox", { name: "Secondary reviewer" })).toBeInTheDocument();
    expect(within(panel).getByRole("textbox", { name: "Dual review note" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Request review" })).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(detailsToggle).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelector("[data-relay-details]")).toBeNull();
  });

  it("keeps the panel visible with an empty-state notice and cancel button when candidates disappear", async () => {
    const user = userEvent.setup();
    const run = makeRun();
    const runtimes = [
      makeRuntime({ id: "runtime-1", provider: "claude" }),
      makeRuntime({ id: "runtime-2", provider: "codex" }),
    ];
    const coder = makeAgent({ id: "agent-coder", name: "Coder" });
    const reviewer = makeAgent({ id: "agent-reviewer", name: "Primary Reviewer" });
    const lead = makeAgent({ id: "agent-lead", name: "Lead Reviewer", runtime_id: "runtime-2", model: "opus" });

    const { rerender, client } = setup({ run, agents: [coder, reviewer, lead], runtimes });

    await user.click(screen.getByTestId("relay-dual-review-trigger"));
    expect(screen.getByTestId("relay-dual-review-panel")).toBeInTheDocument();

    rerender(
      <TooltipProvider>
        <QueryClientProvider client={client}>
          <IssueRelayPanel
            issueId="issue-1"
            run={run}
            decisions={[]}
            agents={[coder, reviewer]}
            runtimes={runtimes}
          />
        </QueryClientProvider>
      </TooltipProvider>,
    );

    const panel = screen.getByTestId("relay-dual-review-panel");
    expect(panel).toBeInTheDocument();
    expect(
      within(panel).getByText(/No eligible third agent is available for dual review/i),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole("combobox")).not.toBeInTheDocument();

    await user.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("relay-dual-review-panel")).not.toBeInTheDocument();
  });
});

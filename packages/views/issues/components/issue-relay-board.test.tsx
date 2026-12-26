import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { issueKeys } from "@multica/core/issues/queries";
import type {
  Issue,
  IssueRelayState,
  RelayDecision,
  RelayDelivery,
  RelayQueueItem,
  SkipWorkspaceRelayQueueResponse,
  WorkspaceRelayAnalytics,
  WorkspaceRelayHealth,
  WorkspaceRelayMetrics,
  WorkspaceRelayQueueResponse,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { IssueSurfaceActionsProvider, type IssueSurfaceActions } from "../surface/actions-context";
import { BoardCardContent } from "./board-card";
import { ListRow } from "./list-row";
import { RelayHeaderControls, RelayOverviewDialog } from "./relay-overview-dialog";

const relayState = vi.hoisted(() => ({
  relays: [] as WorkspaceRelaySummary[],
  metrics: null as WorkspaceRelayMetrics | null,
  analytics: undefined as WorkspaceRelayAnalytics | undefined,
  health: null as WorkspaceRelayHealth | null,
  queue: [] as RelayQueueItem[],
  toggleB2BlockedFilter: vi.fn(),
  b2BlockedFilter: false,
}));

const resolveMutation = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  isPending: false,
}));

function decision(overrides: Partial<RelayDecision>): RelayDecision {
  return {
    id: "decision-1",
    relay_run_id: "run-1",
    round: 2,
    category: "b2",
    title: "Pick a contract",
    context_summary: "The migration changes a public contract.",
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
    created_at: "2026-09-07T00:00:00Z",
    resolved_at: null,
    ...overrides,
  };
}

function relay(overrides: Partial<WorkspaceRelaySummary>): WorkspaceRelaySummary {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: "agent-3",
    stage: "b2_blocked",
    round: 2,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: null,
    full_test_cmd: null,
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: "Reviewer wants the public contract settled.",
    blocked_reason: "Public contract change",
    paused_from_stage: null,
    revision: 3,
    created_by_user_id: "user-1",
    created_at: "2026-09-07T00:00:00Z",
    updated_at: "2026-09-07T00:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    issue_identifier: "MUL-1",
    issue_title: "Ship the relay board",
    issue_status: "in_progress",
    pending_b2_count: 1,
    pending_b2_decision: decision({}),
    b1_decisions: [],
    ...overrides,
  };
}

function relayMetrics(overrides: Partial<WorkspaceRelayMetrics>): WorkspaceRelayMetrics {
  return {
    total_runs: 0,
    active_runs: 0,
    approved_runs: 0,
    failed_runs: 0,
    b2_blocked_runs: 0,
    paused_runs: 0,
    queued_dependency_runs: 0,
    first_pass_approved_runs: 0,
    round_nine_rescue_runs: 0,
    avg_approved_rounds: 0,
    b1_total: 0,
    b1_overridden: 0,
    b2_total: 0,
    b2_pending: 0,
    structured_submissions: 0,
    structured_submissions_reviewing: 0,
    structured_submissions_b1_pending: 0,
    structured_submissions_full_testing: 0,
    total_relay_tasks: 0,
    completed_relay_tasks: 0,
    total_duration_seconds: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    total_cost_usd_ticks: 0,
    ...overrides,
  };
}

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQuery: () => ({ data: [], isPending: false, isError: false, refetch: vi.fn() }),
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/properties", () => ({
  propertyListOptions: () => ({ queryKey: ["properties"] }),
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({
    issueDetail: (id: string) => `/acme/issues/${id}`,
    relay: () => "/acme/relay",
  }),
}));

const apiMocks = vi.hoisted(() => ({
  updateIssueRelayDelivery: vi.fn(),
  updateIssue: vi.fn(),
  reorderWorkspaceRelayQueue: vi.fn(),
  skipWorkspaceRelayQueueItem: vi.fn(),
}));

let queryClient: QueryClient;

function delivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "pending_review",
    branch: "selfdev/wave3-ui",
    commit_sha: "abc1234",
    diff_stat: "1 file changed",
    dirty_files: [],
    test_summary: "PASS",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
    ...overrides,
  };
}

function relayStateFor(issueId: string, status: RelayDelivery["status"]): IssueRelayState {
  return {
    run: relay({ issue_id: issueId, stage: "approved", delivery: delivery({ status }) }),
    decisions: [],
  };
}

vi.mock("@multica/core/issues/mutations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/issues/mutations")>()),
  useResolveIssueRelayDecision: () => resolveMutation,
}));

vi.mock("@multica/core/issues/stores/view-store-context", () => ({
  useViewStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      viewMode: "board",
      grouping: "status",
      swimlaneGrouping: "assignee",
      cardProperties: {
        priority: false,
        description: false,
        assignee: false,
        startDate: false,
        dueDate: false,
        project: false,
        childProgress: false,
        labels: false,
        pullRequests: false,
      },
      cardPropertyIds: [],
      b2BlockedFilter: relayState.b2BlockedFilter,
      toggleB2BlockedFilter: relayState.toggleB2BlockedFilter,
      setB2BlockedFilter: vi.fn(),
    }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayMap: () => ({
    relays: relayState.relays,
    relayByIssueId: new Map(relayState.relays.map((item) => [item.issue_id, item])),
    b2BlockedIssueIds: new Set(
      relayState.relays
        .filter((item) => item.stage === "b2_blocked")
        .map((item) => item.issue_id),
    ),
    b2BlockedCount: relayState.relays.reduce(
      (total, item) => total + item.pending_b2_count,
      0,
    ),
    isLoading: false,
  }),
  useWorkspaceRelayMetrics: () => ({
    metrics: relayState.metrics,
    isLoading: false,
    isError: false,
  }),
  useWorkspaceRelayAnalytics: () => ({
    analytics: relayState.analytics,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useWorkspaceRelayHealth: () => ({
    health: relayState.health,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useWorkspaceRelayQueue: () => ({
    items: relayState.queue,
    data: { items: relayState.queue },
    isLoading: false,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("../../i18n", async () => {
  const { default: enIssues } = await import("../../locales/en/issues.json");
  const makeProxy = (node: unknown): unknown =>
    new Proxy(
      {},
      {
        get: (_target, prop) => {
          if (typeof prop !== "string") return undefined;
          const next =
            node && typeof node === "object"
              ? (node as Record<string, unknown>)[prop]
              : undefined;
          return typeof next === "string" ? next : makeProxy(next);
        },
      },
    );
  const root = makeProxy(enIssues);
  return {
    useLocale: () => "en",
    useT: () => ({
      t: (selector: (r: unknown) => string, params?: Record<string, string | number>) => {
        const template = selector(root);
        if (typeof template !== "string") return "Translated";
        if (!params) return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(params[key] ?? ""));
      },
    }),
    useTimeAgo: () => () => "now",
  };
});

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({
    children,
    href,
    onClick,
    className,
    "data-testid": testId,
  }: {
    children: ReactNode;
    href: string;
    onClick?: () => void;
    className?: string;
    "data-testid"?: string;
  }) => (
    <a href={href} onClick={onClick} className={className} data-testid={testId}>
      {children}
    </a>
  ),
}));

vi.mock("../actions", () => ({
  IssueActionsContextMenu: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("./issue-agent-activity-indicator", () => ({
  IssueAgentActivityIndicator: () => null,
}));

vi.mock("./custom-status-chip", () => ({
  CustomStatusChip: () => null,
  useIsCustomStatus: () => false,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const navigation: NavigationAdapter = {
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/acme/issues",
  searchParams: new URLSearchParams(),
  hash: "",
  getShareableUrl: (path) => `https://app.example${path}`,
};

const actions: IssueSurfaceActions = {
  isPending: false,
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  moveIssue: vi.fn(),
  batchUpdate: vi.fn().mockResolvedValue({ updated: 1 }),
  batchDelete: vi.fn().mockResolvedValue(undefined),
};

function issueFor(id: string, identifier: string): Issue {
  return {
    id,
    identifier,
    title: `Issue ${identifier}`,
    status: "todo",
    priority: "none",
    labels: [],
    properties: {},
  } as unknown as Issue;
}

function wrap(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <NavigationProvider value={navigation}>
        <IssueSurfaceActionsProvider actions={actions}>{children}</IssueSurfaceActionsProvider>
      </NavigationProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  relayState.relays = [];
  relayState.metrics = null;
  relayState.analytics = undefined;
  relayState.health = null;
  relayState.queue = [];
  relayState.b2BlockedFilter = false;
  relayState.toggleB2BlockedFilter.mockClear();
  resolveMutation.isPending = false;
  resolveMutation.mutateAsync.mockReset().mockResolvedValue(undefined);
  apiMocks.updateIssueRelayDelivery.mockReset();
  apiMocks.updateIssue.mockReset();
  apiMocks.reorderWorkspaceRelayQueue.mockReset();
  apiMocks.skipWorkspaceRelayQueueItem.mockReset();
  setApiInstance(apiMocks as unknown as ApiClient);
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("relay badges", () => {
  it("renders the B2 badge on a board card", () => {
    relayState.relays = [relay({})];
    render(wrap(<BoardCardContent issue={issueFor("issue-1", "MUL-1")} />));

    const badge = screen.getByTestId("issue-relay-badge");
    expect(badge).toHaveAttribute("data-relay-stage", "b2_blocked");
    expect(badge).toHaveAttribute("data-relay-round", "2");
  });

  it("renders the approved badge on a list row", () => {
    relayState.relays = [
      relay({
        stage: "approved",
        round: 10,
        pending_b2_count: 0,
        pending_b2_decision: null,
      }),
    ];
    render(wrap(<ListRow issue={issueFor("issue-1", "MUL-1")} parity="even" />));

    const badge = screen.getByTestId("issue-relay-badge");
    expect(badge).toHaveAttribute("data-relay-stage", "approved");
  });

  it("renders nothing when the issue has no relay", () => {
    render(wrap(<BoardCardContent issue={issueFor("issue-9", "MUL-9")} />));
    expect(screen.queryByTestId("issue-relay-badge")).toBeNull();
  });
});

describe("relay header controls", () => {
  it("shows the B2 quick filter and toggles it", () => {
    relayState.relays = [relay({})];
    render(wrap(<RelayHeaderControls />));

    const filterButton = screen.getByTestId("relay-b2-filter-btn");
    expect(filterButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(filterButton);
    expect(relayState.toggleB2BlockedFilter).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("relay-overview-btn")).toBeTruthy();
  });

  it("hides the controls when the workspace has no relays", () => {
    render(wrap(<RelayHeaderControls />));
    expect(screen.queryByTestId("relay-b2-filter-btn")).toBeNull();
    expect(screen.queryByTestId("relay-overview-btn")).toBeNull();
  });
});

describe("relay overview dialog", () => {
  it("renders the 8+2 observability metrics panel", () => {
    relayState.relays = [relay({})];
    relayState.metrics = relayMetrics({
      total_runs: 4,
      approved_runs: 2,
      failed_runs: 1,
      first_pass_approved_runs: 1,
      b1_total: 4,
      b1_overridden: 1,
      total_duration_seconds: 90,
      total_input_tokens: 1600,
      total_output_tokens: 400,
      total_cost_usd_ticks: 12_000_000_000,
    });
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    expect(screen.getByTestId("relay-overview-metrics")).toBeTruthy();
    expect(document.querySelector('[data-relay-metric="first-pass"]')).toHaveTextContent("50%");
    expect(document.querySelector('[data-relay-metric="b1-override"]')).toHaveTextContent("25%");
    expect(document.querySelector('[data-relay-metric="duration"]')).toHaveTextContent("2m");
    expect(document.querySelector('[data-relay-metric="cost"]')).toHaveTextContent("$1.20");
  });

  it("anchors a working run to its active task branch and work dir", () => {
    relayState.relays = [
      relay({
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
        active_task: {
          id: "task-1",
          status: "running",
          agent_id: "agent-1",
          runtime_id: "runtime-1",
          branch_name: "selfdev/active-anchor",
          work_dir: "/srv/worktrees/active-anchor",
          started_at: "2026-09-07T00:00:00Z",
          created_at: "2026-09-07T00:00:00Z",
        },
      }),
    ];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const anchor = screen.getByTestId("relay-overview-active-task-run-1");
    expect(anchor).toHaveTextContent("selfdev/active-anchor");
    expect(anchor).toHaveAttribute("title", "/srv/worktrees/active-anchor");
  });

  it("lists the B2 queue and resolves a decision inline", async () => {
    relayState.relays = [relay({})];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const b2 = screen.getByTestId("relay-overview-b2-section");
    expect(b2).toHaveTextContent("MUL-1");
    expect(b2).toHaveTextContent("Pick a contract");

    fireEvent.click(screen.getByTestId("relay-overview-option-B"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-overview-approve"));
    });

    expect(resolveMutation.mutateAsync).toHaveBeenCalledWith({
      decisionId: "decision-1",
      input: {
        chosen_option: "B",
        resolution_note: "",
        override: false,
      },
    });
  });

  it("accepts a B2 as approved without picking an option", async () => {
    relayState.relays = [relay({})];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    expect(screen.getByTestId("relay-overview-approve")).toBeDisabled();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-relay-overview-accept-approved]")!);
    });

    expect(resolveMutation.mutateAsync).toHaveBeenCalledWith({
      decisionId: "decision-1",
      input: {
        chosen_option: "approve_as_is",
        resolution_note: "",
        override: false,
        accept_approved: true,
      },
    });
  });

  it("keeps the optional note when accepting a B2 as approved", async () => {
    relayState.relays = [relay({})];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  Ship as-is  " } });
    await act(async () => {
      fireEvent.click(document.querySelector("[data-relay-overview-accept-approved]")!);
    });

    expect(resolveMutation.mutateAsync).toHaveBeenCalledWith({
      decisionId: "decision-1",
      input: {
        chosen_option: "approve_as_is",
        resolution_note: "Ship as-is",
        override: false,
        accept_approved: true,
      },
    });
  });

  it("disables both B2 actions while the decision is being resolved", () => {
    resolveMutation.isPending = true;
    relayState.relays = [relay({})];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    expect(screen.getByTestId("relay-overview-approve")).toBeDisabled();
    expect(document.querySelector("[data-relay-overview-accept-approved]")).toBeDisabled();
  });

  it("overrides a Lead B1 decision inline", async () => {
    relayState.relays = [
      relay({
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
        b1_decisions: [
          decision({
            id: "b1-1",
            category: "b1",
            status: "resolved",
            decision_source: "lead_agent",
            chosen_option: "A",
            resolution_note: "The Lead kept the old contract.",
            resolved_by_actor_type: "agent",
            resolved_by_actor_id: "agent-3",
          }),
        ],
      }),
    ];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    fireEvent.click(screen.getByTestId("relay-overview-b1-override-b1-1"));
    fireEvent.click(screen.getByTestId("relay-overview-b1-option-B"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-overview-b1-override-confirm"));
    });

    expect(resolveMutation.mutateAsync).toHaveBeenCalledWith({
      decisionId: "b1-1",
      input: {
        chosen_option: "B",
        resolution_note: "",
        override: true,
      },
    });
  });

  it("renders the Lead B1 audit trail", () => {
    relayState.relays = [
      relay({
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        b1_decisions: [
          decision({
            id: "b1-1",
            category: "b1",
            status: "resolved",
            decision_source: "lead_agent",
            chosen_option: "A",
            resolution_note: "The Lead kept the old contract.",
            resolved_by_actor_type: "agent",
            resolved_by_actor_id: "agent-3",
          }),
        ],
      }),
    ];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const b1 = screen.getByTestId("relay-overview-b1-section");
    expect(b1).toHaveTextContent("Pick a contract");
    expect(b1).toHaveTextContent("A");
    expect(b1).toHaveTextContent("The Lead kept the old contract.");
  });

  it("switches between list and pipeline views", () => {
    relayState.relays = [
      relay({
        id: "run-1",
        issue_id: "issue-1",
        issue_identifier: "AGEN-11",
        issue_title: "Upstream relay",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        blocked_by_issue_ids: [],
      }),
      relay({
        id: "run-2",
        issue_id: "issue-2",
        issue_identifier: "AGEN-12",
        issue_title: "Downstream relay",
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
        blocked_by_issue_ids: ["issue-1"],
      }),
    ];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const listBtn = screen.getByTestId("relay-overview-view-list");
    const pipelineBtn = screen.getByTestId("relay-overview-view-pipeline");
    expect(listBtn).toHaveAttribute("aria-pressed", "true");
    expect(pipelineBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("relay-overview-all-section")).toBeTruthy();

    fireEvent.click(pipelineBtn);
    expect(listBtn).toHaveAttribute("aria-pressed", "false");
    expect(pipelineBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("relay-overview-all-section")).toBeNull();
    expect(screen.getByTestId("relay-pipeline-graph")).toBeTruthy();
    expect(screen.getByTestId("relay-pipeline-column-0")).toContainElement(
      screen.getByTestId("relay-pipeline-node-issue-1"),
    );
    expect(screen.getByTestId("relay-pipeline-column-1")).toContainElement(
      screen.getByTestId("relay-pipeline-node-issue-2"),
    );

    fireEvent.click(listBtn);
    expect(screen.getByTestId("relay-overview-all-section")).toBeTruthy();
    expect(screen.queryByTestId("relay-pipeline-graph")).toBeNull();
  });

  it("renders the collapsible Dock health panel with runtimes, locks, and alerts", () => {
    relayState.relays = [relay({})];
    relayState.health = {
      runtimes: [
        {
          id: "rt-1",
          name: "Mac Studio",
          provider: "claude",
          status: "online",
          cli_version: "0.5.3",
          last_seen_at: "2026-12-25T00:00:00Z",
          active_task_count: 2,
        },
        {
          id: "rt-2",
          name: "Backup Box",
          provider: "codex",
          status: "offline",
          cli_version: "",
          last_seen_at: null,
          active_task_count: 0,
        },
      ],
      directory_locks: [
        {
          lock_key: "dir-aaa111",
          label: "dock-hardening",
          project_name: "Dock Hardening",
          runtime_id: "rt-1",
          runtime_name: "Mac Studio",
          execution_mode: "in_place",
          restricted: false,
          holder_issue_id: "issue-1",
          holder_issue_identifier: "AGEN-14",
          holder_task_status: "running",
          waiting_issue_ids: ["issue-2"],
          waiting_issue_identifiers: ["AGEN-15"],
        },
        {
          lock_key: "dir-bbb222",
          label: "Public App",
          project_name: "Public App",
          runtime_id: "rt-1",
          runtime_name: "Mac Studio",
          execution_mode: "in_place",
          restricted: true,
          holder_issue_id: null,
          holder_issue_identifier: null,
          holder_task_status: null,
          waiting_issue_ids: ["issue-3"],
          waiting_issue_identifiers: ["AGEN-16"],
        },
      ],
      summary: {
        online_runtimes: 1,
        total_runtimes: 2,
        active_tasks: 2,
        waiting_directory_tasks: 2,
        orphaned_relays: 1,
        pending_b2_decisions: 1,
      },
    };
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    expect(screen.getByTestId("relay-health-panel")).toBeTruthy();
    expect(screen.getByTestId("relay-health-waiting-count")).toBeTruthy();
    expect(screen.getByTestId("relay-health-orphan-count")).toBeTruthy();
    expect(screen.getByTestId("relay-health-b2-count")).toBeTruthy();
    expect(screen.queryByTestId("relay-health-details")).toBeNull();

    const toggle = screen.getByTestId("relay-health-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");

    const details = screen.getByTestId("relay-health-details");
    expect(details).toHaveTextContent("Mac Studio");
    expect(details).toHaveTextContent("v0.5.3");
    expect(details).toHaveTextContent("claude");
    expect(details).toHaveTextContent("Backup Box");
    expect(details).toHaveTextContent("dock-hardening");
    expect(details).toHaveTextContent("AGEN-14");
    expect(details).toHaveTextContent("AGEN-15");
    expect(details).toHaveTextContent("AGEN-16");
  });

  it("hides the Dock health panel until health data arrives", () => {
    relayState.relays = [relay({})];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    expect(screen.queryByTestId("relay-health-panel")).toBeNull();
  });

  it("hides the batch deliver button when no relay is approved with pending_review delivery", () => {
    relayState.relays = [
      relay({
        id: "r1",
        issue_id: "i1",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
      relay({
        id: "r2",
        issue_id: "i2",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "dismissed" }),
      }),
      relay({
        id: "r3",
        issue_id: "i3",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: null,
      }),
      relay({
        id: "r4",
        issue_id: "i4",
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
    ];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    expect(screen.queryByTestId("relay-batch-deliver-btn")).toBeNull();
  });

  it("confirms and executes batch delivery only for approved pending_review relays", async () => {
    const callOrder: string[] = [];
    apiMocks.updateIssueRelayDelivery.mockImplementation(async (id: string) => {
      callOrder.push(`deliver:${id}`);
      return relayStateFor(id, "delivered");
    });
    apiMocks.updateIssue.mockImplementation(async (id: string) => {
      callOrder.push(`done:${id}`);
      return issueFor(id, id.toUpperCase());
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    relayState.relays = [
      relay({
        id: "r1",
        issue_id: "i1",
        issue_identifier: "AGEN-1",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r2",
        issue_id: "i2",
        issue_identifier: "AGEN-2",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r3",
        issue_id: "i3",
        issue_identifier: "AGEN-3",
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r4",
        issue_id: "i4",
        issue_identifier: "AGEN-4",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
    ];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const trigger = screen.getByTestId("relay-batch-deliver-btn");
    expect(trigger).toHaveTextContent("2");

    // Opening and cancelling sends no requests.
    fireEvent.click(trigger);
    expect(screen.getByTestId("relay-batch-deliver-dialog")).toHaveTextContent("AGEN-1, AGEN-2");
    fireEvent.click(screen.getByTestId("relay-batch-deliver-cancel"));
    expect(apiMocks.updateIssueRelayDelivery).not.toHaveBeenCalled();
    expect(apiMocks.updateIssue).not.toHaveBeenCalled();

    // Confirming submits each eligible relay sequentially.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId("relay-batch-deliver-confirm"));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith("Confirmed delivery: 2 succeeded / 0 failed");
    });
    expect(callOrder).toEqual(["deliver:i1", "done:i1", "deliver:i2", "done:i2"]);
    expect(apiMocks.updateIssueRelayDelivery).toHaveBeenCalledWith("i1", {
      action: "mark_delivered",
    });
    expect(apiMocks.updateIssue).toHaveBeenCalledWith("i1", { status: "done" });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.workspaceRelaysAll() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.list("ws-1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.relay("i1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.detail("ws-1", "i2") });
  });

  it("continues after per-item failures and reports exact succeeded/failed counts", async () => {
    apiMocks.updateIssueRelayDelivery.mockImplementation(async (id: string) => {
      if (id === "i1") throw new Error("delivery failed");
      return relayStateFor(id, "delivered");
    });
    apiMocks.updateIssue.mockImplementation(async (id: string) => {
      if (id === "i2") throw new Error("status update failed");
      return issueFor(id, id.toUpperCase());
    });

    relayState.relays = [
      relay({
        id: "r1",
        issue_id: "i1",
        issue_identifier: "AGEN-1",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r2",
        issue_id: "i2",
        issue_identifier: "AGEN-2",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r3",
        issue_id: "i3",
        issue_identifier: "AGEN-3",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
    ];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-batch-deliver-btn"));
    fireEvent.click(screen.getByTestId("relay-batch-deliver-confirm"));

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalledWith("Confirmed delivery: 1 succeeded / 2 failed");
    });
    // Delivery failure on i1 must not mark i1 done.
    expect(apiMocks.updateIssue).not.toHaveBeenCalledWith("i1", expect.anything());
    // Failures on i1 and i2 must not stop i3.
    expect(apiMocks.updateIssueRelayDelivery).toHaveBeenCalledWith("i3", {
      action: "mark_delivered",
    });
    expect(apiMocks.updateIssue).toHaveBeenCalledWith("i3", { status: "done" });
  });

  it("reports toast.error when every item fails", async () => {
    apiMocks.updateIssueRelayDelivery.mockRejectedValue(new Error("boom"));

    relayState.relays = [
      relay({
        id: "r1",
        issue_id: "i1",
        issue_identifier: "AGEN-1",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
    ];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-batch-deliver-btn"));
    fireEvent.click(screen.getByTestId("relay-batch-deliver-confirm"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Confirmed delivery: 0 succeeded / 1 failed");
    });
    expect(apiMocks.updateIssue).not.toHaveBeenCalled();
  });

  it("still delivers toast and invalidates caches if the dialog unmounts mid-flight", async () => {
    let resolveDelivery!: (value: IssueRelayState) => void;
    apiMocks.updateIssueRelayDelivery.mockImplementation(
      () =>
        new Promise<IssueRelayState>((resolve) => {
          resolveDelivery = resolve;
        }),
    );
    apiMocks.updateIssue.mockResolvedValue(issueFor("i1", "AGEN-1"));
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    relayState.relays = [
      relay({
        id: "r1",
        issue_id: "i1",
        issue_identifier: "AGEN-1",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
    ];

    const { unmount } = render(
      wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );
    fireEvent.click(screen.getByTestId("relay-batch-deliver-btn"));
    fireEvent.click(screen.getByTestId("relay-batch-deliver-confirm"));

    await waitFor(() => {
      expect(apiMocks.updateIssueRelayDelivery).toHaveBeenCalledTimes(1);
    });
    unmount();

    await act(async () => {
      resolveDelivery(relayStateFor("i1", "delivered"));
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith("Confirmed delivery: 1 succeeded / 0 failed");
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.workspaceRelaysAll() });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.relay("i1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.detail("ws-1", "i1") });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: issueKeys.list("ws-1") });
  });
});

function queueItem(overrides: Partial<RelayQueueItem>): RelayQueueItem {
  return {
    issue_id: "q-1",
    issue_identifier: "AGEN-1",
    issue_title: "Queue item",
    issue_status: "todo",
    relay_run_id: "run-q1",
    stage: "queued_dependency",
    paused_from_stage: null,
    round: 1,
    max_total_rounds: 10,
    position: 1,
    blocked_by_issue_ids: [],
    can_reorder: true,
    can_skip: true,
    pending_b2_count: 0,
    blocked_reason: null,
    ...overrides,
  };
}

describe("RelayQueuePanel in overview dialog", () => {
  it("renders active head locked at top and allows reorder on queued items", async () => {
    const items: RelayQueueItem[] = [
      queueItem({
        issue_id: "head",
        issue_identifier: "AGEN-10",
        issue_title: "Running head",
        stage: "coding",
        position: 1,
        can_reorder: false,
        can_skip: false,
      }),
      queueItem({
        issue_id: "b2",
        issue_identifier: "AGEN-11",
        issue_title: "B2 blocked item",
        stage: "b2_blocked",
        position: 2,
        can_reorder: false,
        can_skip: true,
        pending_b2_count: 1,
      }),
      queueItem({
        issue_id: "q1",
        issue_identifier: "AGEN-12",
        issue_title: "First queued",
        position: 3,
        blocked_by_issue_ids: ["head"],
      }),
      queueItem({
        issue_id: "q2",
        issue_identifier: "AGEN-13",
        issue_title: "Second queued",
        position: 4,
        blocked_by_issue_ids: ["q1"],
      }),
      queueItem({
        issue_id: "q3",
        issue_identifier: "AGEN-14",
        issue_title: "Third queued",
        position: 5,
        blocked_by_issue_ids: ["q2"],
      }),
    ];
    relayState.queue = items;
    apiMocks.reorderWorkspaceRelayQueue.mockResolvedValue({
      items,
    } satisfies WorkspaceRelayQueueResponse);

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-overview-view-queue"));

    expect(screen.getByTestId("relay-queue-panel")).toBeInTheDocument();
    expect(screen.getByTestId("relay-queue-head-badge-head")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-queue-up-head")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-queue-skip-head")).not.toBeInTheDocument();

    // B2 item offers skip, never reorder.
    expect(screen.queryByTestId("relay-queue-up-b2")).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-queue-skip-b2")).toBeInTheDocument();

    // First queued cannot move up; last queued cannot move down.
    expect(screen.getByTestId("relay-queue-up-q1")).toBeDisabled();
    expect(screen.getByTestId("relay-queue-down-q3")).toBeDisabled();

    // Move q3 to front of queue.
    fireEvent.click(screen.getByTestId("relay-queue-move-top-q3"));
    await waitFor(() => {
      expect(apiMocks.reorderWorkspaceRelayQueue).toHaveBeenCalledWith("ws-1", [
        "q3",
        "q1",
        "q2",
      ]);
    });
    expect(toast.success).toHaveBeenCalledWith("Queue order updated.");

    // Move q2 up.
    fireEvent.click(screen.getByTestId("relay-queue-up-q2"));
    await waitFor(() => {
      expect(apiMocks.reorderWorkspaceRelayQueue).toHaveBeenCalledWith("ws-1", [
        "q2",
        "q1",
        "q3",
      ]);
    });

    // Move q1 down.
    fireEvent.click(screen.getByTestId("relay-queue-down-q1"));
    await waitFor(() => {
      expect(apiMocks.reorderWorkspaceRelayQueue).toHaveBeenCalledWith("ws-1", [
        "q2",
        "q1",
        "q3",
      ]);
    });
  });

  it("skips an item and delivers unmount-safe toast notification", async () => {
    let resolveSkip!: (value: SkipWorkspaceRelayQueueResponse) => void;
    apiMocks.skipWorkspaceRelayQueueItem.mockImplementation(
      () =>
        new Promise<SkipWorkspaceRelayQueueResponse>((resolve) => {
          resolveSkip = resolve;
        }),
    );

    relayState.queue = [
      queueItem({
        issue_id: "b2",
        issue_identifier: "AGEN-21",
        issue_title: "Blocked item",
        stage: "b2_blocked",
        position: 1,
        can_reorder: false,
        can_skip: true,
        pending_b2_count: 1,
      }),
      queueItem({
        issue_id: "q1",
        issue_identifier: "AGEN-22",
        issue_title: "Waiting item",
        stage: "queued_dependency",
        position: 2,
      }),
    ];

    const { unmount } = render(
      wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );
    fireEvent.click(screen.getByTestId("relay-overview-view-queue"));
    fireEvent.click(screen.getByTestId("relay-queue-skip-b2"));

    await waitFor(() => {
      expect(apiMocks.skipWorkspaceRelayQueueItem).toHaveBeenCalledWith("ws-1", "b2");
    });
    unmount();

    await act(async () => {
      resolveSkip({
        skipped_issue_id: "b2",
        skipped_stage: "paused",
        reconnected_issue_ids: ["q1"],
        released_issue_ids: ["q1"],
        items: [],
      });
    });

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        "Skipped AGEN-21; started 1 waiting relay(s).",
      );
    });
  });
});

describe("RelayDigestPanel in overview dialog", () => {
  it("switches to the morning digest view and displays workspace relays", () => {
    relayState.relays = [
      relay({
        id: "r-digest-1",
        issue_id: "i-digest-1",
        issue_identifier: "AGEN-27",
        issue_title: "Morning digest feature",
        stage: "approved",
        round: 2,
        pending_b2_count: 0,
        pending_b2_decision: null,
        updated_at: new Date().toISOString(),
        delivery: delivery({ status: "pending_review", commit_sha: "555a2345f4693" }),
      }),
    ];
    relayState.metrics = relayMetrics({
      total_input_tokens: 1200,
      total_output_tokens: 800,
      total_cost_usd_ticks: 5_000_000_000,
    });

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-overview-view-digest"));

    expect(screen.getByTestId("relay-overview-view-digest")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-digest-panel")).toBeInTheDocument();
    expect(screen.getByTestId("relay-digest-approved-section")).toHaveTextContent("AGEN-27");
    expect(document.querySelector('[data-digest-stat="cost-tokens"]')).toHaveTextContent(
      "$0.50 / 2.0K",
    );
  });
});

describe("RelayAnalyticsPanel in overview dialog", () => {
  it("switches to the analytics view and renders attribution data", () => {
    relayState.relays = [relay({})];
    relayState.analytics = {
      first_pass_rate: 0.5,
      avg_rounds_approved: 2,
      multi_round_runs: 1,
      failed_runs: 1,
      b2_blocked_runs: 0,
      revision_breakdown: {
        item_a_count: 2,
        b1_count: 1,
        b2_count: 0,
        full_test_fail_count: 1,
      },
      rework_hotspots: [
        {
          issue_id: "i-hot-1",
          identifier: "AGEN-32",
          title: "Quality analytics",
          stage: "failed",
          round: 4,
          b1_count: 1,
          b2_count: 0,
        },
      ],
      daily_trend: [
        { date: "2026-12-25", approved_count: 2, first_pass_count: 1, failed_count: 1 },
      ],
    };

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-overview-view-analytics"));

    expect(screen.getByTestId("relay-overview-view-analytics")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-analytics-panel")).toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-hotspots")).toHaveTextContent("AGEN-32");
  });
});

describe("RelayMissionControlWall in overview dialog", () => {
  it("switches to the Mission Control view and widens the dialog", () => {
    relayState.relays = [
      relay({
        id: "r-mission-1",
        issue_id: "i-mission-1",
        issue_identifier: "AGEN-52",
        issue_title: "Live Mission Control Wall",
        stage: "coding",
        round: 1,
        pending_b2_count: 0,
        pending_b2_decision: null,
        active_task: {
          id: "t-mission-1",
          status: "running",
          agent_id: "agent-1",
          runtime_id: "rt-1",
          branch_name: "selfdev/wave7-mission",
          work_dir: null,
          started_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        },
      }),
    ];
    relayState.health = {
      runtimes: [],
      directory_locks: [],
      summary: {
        online_runtimes: 1,
        total_runtimes: 1,
        active_tasks: 1,
        waiting_directory_tasks: 0,
        orphaned_relays: 0,
        pending_b2_decisions: 0,
      },
    };

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-overview-view-mission"));

    expect(screen.getByTestId("relay-overview-view-mission")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-mission-control-wall")).toBeInTheDocument();
    expect(screen.getByTestId("mission-station-i-mission-1")).toHaveTextContent("AGEN-52");
    expect(screen.getByRole("dialog").className).toContain("sm:max-w-5xl");
  });
});

describe("RelayOverviewDialog open full page and list filters", () => {
  it("renders an open-full-page link to /acme/relay and closes the dialog when clicked", () => {
    relayState.relays = [relay({})];
    const onOpenChange = vi.fn();

    render(wrap(<RelayOverviewDialog open onOpenChange={onOpenChange} wsId="ws-1" />));
    const link = screen.getByTestId("relay-overview-open-full-page");
    expect(link).toHaveAttribute("href", "/acme/relay");
    expect(link).toHaveTextContent("Open Full Page");

    fireEvent.click(link);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("filters only the all-relays section by stage pill and keyword search", () => {
    relayState.relays = [
      relay({
        id: "r-coding",
        issue_id: "i-coding",
        issue_identifier: "AGEN-10",
        issue_title: "Build pipeline view",
        stage: "coding",
        pending_b2_count: 0,
        pending_b2_decision: null,
      }),
      relay({
        id: "r-b2",
        issue_id: "i-b2",
        issue_identifier: "AGEN-20",
        issue_title: "Schema redline approval",
        stage: "b2_blocked",
        pending_b2_count: 1,
        pending_b2_decision: decision({ id: "dec-b2" }),
      }),
      relay({
        id: "r-delivery",
        issue_id: "i-delivery",
        issue_identifier: "AGEN-30",
        issue_title: "Ready for delivery",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "pending_review" }),
      }),
      relay({
        id: "r-delivered",
        issue_id: "i-delivered",
        issue_identifier: "AGEN-40",
        issue_title: "Shipped feature",
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
      relay({
        id: "r-failed",
        issue_id: "i-failed",
        issue_identifier: "AGEN-50",
        issue_title: "Broken build retry",
        stage: "failed",
        pending_b2_count: 0,
        pending_b2_decision: null,
      }),
    ];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const allSection = () => screen.getByTestId("relay-overview-all-section");
    const runIds = () =>
      Array.from(allSection().querySelectorAll("[data-relay-overview-run]")).map((el) =>
        el.getAttribute("data-relay-overview-run"),
      );

    expect(screen.getByTestId("relay-list-stage-filter")).toBeInTheDocument();
    expect(runIds()).toEqual(["r-coding", "r-b2", "r-delivery", "r-delivered", "r-failed"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-active"));
    expect(runIds()).toEqual(["r-coding", "r-b2"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-b2"));
    expect(runIds()).toEqual(["r-b2"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-delivery"));
    expect(runIds()).toEqual(["r-delivery"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-approved"));
    expect(runIds()).toEqual(["r-delivery", "r-delivered"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-failed"));
    expect(runIds()).toEqual(["r-failed"]);

    fireEvent.click(screen.getByTestId("relay-list-filter-all"));
    const search = screen.getByTestId("relay-list-search");
    fireEvent.change(search, { target: { value: "agen-30" } });
    expect(runIds()).toEqual(["r-delivery"]);

    fireEvent.change(search, { target: { value: "REDLINE" } });
    expect(runIds()).toEqual(["r-b2"]);

    fireEvent.change(search, { target: { value: "nonexistent-query" } });
    expect(runIds()).toEqual([]);
    expect(allSection()).toHaveTextContent("No relays match the current filter.");
    // The B2 section above remains unfiltered.
    expect(screen.getByTestId("relay-overview-b2-section")).toHaveTextContent("AGEN-20");
    expect(screen.queryByTestId("relay-list-show-more")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-list-show-all")).not.toBeInTheDocument();
  });

  it("excludes closed paused relays from B2 alerts, the b2 filter, and priority pinning", () => {
    const closedDonePaused = relay({
      id: "r-closed-done-paused",
      issue_id: "i-closed-done-paused",
      issue_identifier: "AGEN-810",
      issue_title: "Closed done relay with stale B2",
      issue_status: "done",
      stage: "paused",
      pending_b2_count: 1,
      pending_b2_decision: decision({ id: "dec-closed-done" }),
    });
    const closedCancelledPaused = relay({
      id: "r-closed-cancelled-paused",
      issue_id: "i-closed-cancelled-paused",
      issue_identifier: "AGEN-811",
      issue_title: "Closed cancelled relay with stale B2",
      issue_status: "cancelled",
      stage: "paused",
      pending_b2_count: 1,
      pending_b2_decision: decision({ id: "dec-closed-cancelled" }),
    });
    const deliveredApproved = relay({
      id: "r-delivered-approved",
      issue_id: "i-delivered-approved",
      issue_identifier: "AGEN-813",
      issue_title: "Delivered approved relay",
      issue_status: "done",
      stage: "approved",
      pending_b2_count: 0,
      pending_b2_decision: null,
      delivery: delivery({ status: "delivered" }),
    });
    const openB2 = relay({
      id: "r-open-b2",
      issue_id: "i-open-b2",
      issue_identifier: "AGEN-812",
      issue_title: "Open relay waiting on B2",
      issue_status: "in_progress",
      stage: "b2_blocked",
      pending_b2_count: 1,
      pending_b2_decision: decision({ id: "dec-open-b2" }),
    });

    relayState.relays = [closedDonePaused, closedCancelledPaused, deliveredApproved, openB2];
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const b2Section = screen.getByTestId("relay-overview-b2-section");
    const b2Items = Array.from(
      b2Section.querySelectorAll("[data-relay-overview-b2-item]"),
    ).map((el) => el.getAttribute("data-relay-overview-b2-item"));
    expect(b2Items).toEqual(["i-open-b2"]);
    expect(b2Section).toHaveTextContent("AGEN-812");
    expect(b2Section).not.toHaveTextContent("AGEN-810");
    expect(b2Section).not.toHaveTextContent("AGEN-811");

    const allSection = () => screen.getByTestId("relay-overview-all-section");
    const runIds = () =>
      Array.from(allSection().querySelectorAll("[data-relay-overview-run]")).map((el) =>
        el.getAttribute("data-relay-overview-run"),
      );

    // Only the open B2 relay is pinned ahead of the rest; closed paused rows keep their input order.
    expect(runIds()).toEqual([
      "r-open-b2",
      "r-closed-done-paused",
      "r-closed-cancelled-paused",
      "r-delivered-approved",
    ]);

    fireEvent.click(screen.getByTestId("relay-list-filter-b2"));
    expect(runIds()).toEqual(["r-open-b2"]);
  });

  it("paginates relays past 15, keeps priority items pinned first, and expands incrementally", () => {
    const completed = Array.from({ length: 18 }, (_, i) =>
      relay({
        id: `r-done-${i + 1}`,
        issue_id: `i-done-${i + 1}`,
        issue_identifier: `AGEN-${100 + i}`,
        issue_title: `Completed relay ${i + 1}`,
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
    );
    const active = relay({
      id: "r-active-pin",
      issue_id: "i-active-pin",
      issue_identifier: "AGEN-201",
      issue_title: "Active pinned relay",
      stage: "coding",
      pending_b2_count: 0,
      pending_b2_decision: null,
    });
    const pendingDelivery = relay({
      id: "r-delivery-pin",
      issue_id: "i-delivery-pin",
      issue_identifier: "AGEN-202",
      issue_title: "Pending delivery pinned relay",
      stage: "approved",
      pending_b2_count: 0,
      pending_b2_decision: null,
      delivery: delivery({ status: "pending_review" }),
    });
    // Put priority relays after historical rows to verify stable priority reordering.
    relayState.relays = [...completed, active, pendingDelivery];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const runIds = () =>
      Array.from(
        screen.getByTestId("relay-overview-all-section").querySelectorAll("[data-relay-overview-run]"),
      ).map((el) => el.getAttribute("data-relay-overview-run"));

    const visibleBefore = runIds();
    expect(visibleBefore).toHaveLength(15);
    expect(visibleBefore.slice(0, 2)).toEqual(["r-active-pin", "r-delivery-pin"]);
    expect(visibleBefore.slice(2)).toEqual(completed.slice(0, 13).map((r) => r.id));

    expect(screen.getByTestId("relay-list-show-more")).toHaveTextContent(
      "Show more (5 remaining)",
    );
    expect(screen.getByTestId("relay-list-show-all")).toHaveTextContent("Show all");

    fireEvent.click(screen.getByTestId("relay-list-show-more"));
    expect(runIds()).toHaveLength(20);
    expect(screen.queryByTestId("relay-list-show-more")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-list-show-all")).not.toBeInTheDocument();
  });

  it("expands all pages at once with Show all", () => {
    relayState.relays = Array.from({ length: 35 }, (_, i) =>
      relay({
        id: `r-hist-${i + 1}`,
        issue_id: `i-hist-${i + 1}`,
        issue_identifier: `AGEN-${300 + i}`,
        issue_title: `History relay ${i + 1}`,
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
    );

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const countRuns = () =>
      screen.getByTestId("relay-overview-all-section").querySelectorAll("[data-relay-overview-run]")
        .length;

    expect(countRuns()).toBe(15);
    expect(screen.getByTestId("relay-list-show-more")).toHaveTextContent(
      "Show more (20 remaining)",
    );

    fireEvent.click(screen.getByTestId("relay-list-show-all"));
    expect(countRuns()).toBe(35);
    expect(screen.queryByTestId("relay-list-show-more")).not.toBeInTheDocument();
    expect(screen.queryByTestId("relay-list-show-all")).not.toBeInTheDocument();
  });

  it("never collapses priority relays when there are more than 15", () => {
    const priority = Array.from({ length: 16 }, (_, i) =>
      relay({
        id: `r-prio-${i + 1}`,
        issue_id: `i-prio-${i + 1}`,
        issue_identifier: `AGEN-${400 + i}`,
        issue_title: `Active relay ${i + 1}`,
        stage: i === 0 ? "b2_blocked" : "coding",
        pending_b2_count: i === 0 ? 1 : 0,
        pending_b2_decision: i === 0 ? decision({ id: `dec-prio-${i}` }) : null,
      }),
    );
    const completed = Array.from({ length: 2 }, (_, i) =>
      relay({
        id: `r-tail-${i + 1}`,
        issue_id: `i-tail-${i + 1}`,
        issue_identifier: `AGEN-${450 + i}`,
        issue_title: `Completed tail ${i + 1}`,
        stage: "failed",
        pending_b2_count: 0,
        pending_b2_decision: null,
      }),
    );
    relayState.relays = [...completed, ...priority];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const runIds = () =>
      Array.from(
        screen.getByTestId("relay-overview-all-section").querySelectorAll("[data-relay-overview-run]"),
      ).map((el) => el.getAttribute("data-relay-overview-run"));

    expect(runIds()).toEqual(priority.map((r) => r.id));
    expect(screen.getByTestId("relay-list-show-more")).toHaveTextContent(
      "Show more (2 remaining)",
    );

    fireEvent.click(screen.getByTestId("relay-list-show-more"));
    expect(runIds()).toEqual([...priority, ...completed].map((r) => r.id));
    expect(screen.queryByTestId("relay-list-show-more")).not.toBeInTheDocument();
  });

  it("resets pagination back to 15 when stage filter or search changes", () => {
    relayState.relays = Array.from({ length: 20 }, (_, i) =>
      relay({
        id: `r-reset-${i + 1}`,
        issue_id: `i-reset-${i + 1}`,
        issue_identifier: `AGEN-${500 + i}`,
        issue_title: `Reset relay ${i + 1}`,
        stage: "approved",
        pending_b2_count: 0,
        pending_b2_decision: null,
        delivery: delivery({ status: "delivered" }),
      }),
    );

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const countRuns = () =>
      screen.getByTestId("relay-overview-all-section").querySelectorAll("[data-relay-overview-run]")
        .length;

    fireEvent.click(screen.getByTestId("relay-list-show-all"));
    expect(countRuns()).toBe(20);

    // Changing stage filter resets visibleCount.
    fireEvent.click(screen.getByTestId("relay-list-filter-failed"));
    fireEvent.click(screen.getByTestId("relay-list-filter-all"));
    expect(countRuns()).toBe(15);
    expect(screen.getByTestId("relay-list-show-more")).toHaveTextContent(
      "Show more (5 remaining)",
    );

    // Changing search query also resets visibleCount.
    fireEvent.click(screen.getByTestId("relay-list-show-all"));
    expect(countRuns()).toBe(20);

    const search = screen.getByTestId("relay-list-search");
    fireEvent.change(search, { target: { value: "AGEN-500" } });
    fireEvent.change(search, { target: { value: "" } });
    expect(countRuns()).toBe(15);
    expect(screen.getByTestId("relay-list-show-more")).toHaveTextContent(
      "Show more (5 remaining)",
    );
  });

  it("switches to the manager console view and renders safely with empty query mocks", () => {
    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));

    const managerTab = screen.getByTestId("relay-overview-view-manager");
    expect(managerTab).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(managerTab);

    expect(managerTab).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("relay-manager-console")).toBeInTheDocument();
    expect(screen.getByTestId("manager-console-agent-missing")).toBeInTheDocument();
    expect(screen.getByTestId("manager-console-submit")).toBeDisabled();
  });

  it("renders project badges and filters relays by project combined with stage and search", async () => {
    const user = userEvent.setup();
    relayState.relays = [
      relay({
        id: "r-proj-a1",
        issue_id: "i-proj-a1",
        issue_identifier: "AGEN-601",
        issue_title: "Alpha coding task",
        stage: "coding",
        project_id: "proj-alpha",
        project_title: "Alpha",
      }),
      relay({
        id: "r-proj-a2",
        issue_id: "i-proj-a2",
        issue_identifier: "AGEN-602",
        issue_title: "Alpha done task",
        stage: "approved",
        project_id: "proj-alpha",
        project_title: "Alpha",
        delivery: delivery({ status: "delivered" }),
      }),
      relay({
        id: "r-proj-b1",
        issue_id: "i-proj-b1",
        issue_identifier: "AGEN-603",
        issue_title: "Beta coding task",
        stage: "coding",
        project_id: "proj-beta",
        project_title: "Beta",
      }),
      relay({
        id: "r-proj-none",
        issue_id: "i-proj-none",
        issue_identifier: "AGEN-604",
        issue_title: "Unassigned coding task",
        stage: "coding",
      }),
    ];

    render(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    const allSection = () => screen.getByTestId("relay-overview-all-section");
    const runIds = () =>
      Array.from(allSection().querySelectorAll("[data-relay-overview-run]")).map((el) =>
        el.getAttribute("data-relay-overview-run"),
      );

    expect(screen.getByTestId("relay-overview-project-r-proj-a1")).toHaveTextContent("Alpha");
    expect(screen.getByTestId("relay-overview-project-r-proj-b1")).toHaveTextContent("Beta");
    expect(screen.queryByTestId("relay-overview-project-r-proj-none")).not.toBeInTheDocument();

    const trigger = screen.getByTestId("relay-list-project-filter");
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "Alpha" }));
    await waitFor(() => {
      expect(runIds()).toEqual(["r-proj-a1", "r-proj-a2"]);
    });

    // Combine project filter with stage filter.
    await user.click(screen.getByTestId("relay-list-filter-active"));
    expect(runIds()).toEqual(["r-proj-a1"]);

    // Switch to No project bucket.
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "No project" }));
    await waitFor(() => {
      expect(runIds()).toEqual(["r-proj-none"]);
    });

    // Combine with search query.
    fireEvent.change(screen.getByTestId("relay-list-search"), { target: { value: "alpha" } });
    expect(runIds()).toEqual([]);
  });

  it("resets stale project filter to all when selected project disappears or select unmounts", async () => {
    const user = userEvent.setup();
    const alphaRelay = relay({
      id: "r-stale-alpha",
      issue_id: "i-stale-alpha",
      issue_identifier: "AGEN-701",
      issue_title: "Alpha relay",
      stage: "coding",
      project_id: "proj-alpha",
      project_title: "Alpha",
    });
    const betaRelay = relay({
      id: "r-stale-beta",
      issue_id: "i-stale-beta",
      issue_identifier: "AGEN-702",
      issue_title: "Beta relay",
      stage: "coding",
      project_id: "proj-beta",
      project_title: "Beta",
    });
    const unassignedRelay = relay({
      id: "r-stale-none",
      issue_id: "i-stale-none",
      issue_identifier: "AGEN-703",
      issue_title: "Unassigned relay",
      stage: "coding",
    });

    relayState.relays = [alphaRelay, betaRelay, unassignedRelay];
    const { rerender } = render(
      wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />),
    );
    const allSection = () => screen.getByTestId("relay-overview-all-section");
    const runIds = () =>
      Array.from(allSection().querySelectorAll("[data-relay-overview-run]")).map((el) =>
        el.getAttribute("data-relay-overview-run"),
      );

    const trigger = screen.getByTestId("relay-list-project-filter");
    expect(trigger).toHaveAttribute("aria-label", "Filter relays by project");
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "Alpha" }));
    await waitFor(() => {
      expect(runIds()).toEqual(["r-stale-alpha"]);
    });

    // Removing Alpha's last relay while Beta remains resets the effective filter to All projects.
    relayState.relays = [betaRelay, unassignedRelay];
    rerender(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    expect(screen.getByTestId("relay-list-project-filter")).toHaveTextContent("All projects");
    expect(runIds()).toEqual(["r-stale-beta", "r-stale-none"]);

    // Selecting Beta and then removing all project-scoped relays unmounts the Select without trapping the list.
    await user.click(screen.getByTestId("relay-list-project-filter"));
    await user.click(await screen.findByRole("option", { name: "Beta" }));
    await waitFor(() => {
      expect(runIds()).toEqual(["r-stale-beta"]);
    });

    relayState.relays = [unassignedRelay];
    rerender(wrap(<RelayOverviewDialog open onOpenChange={() => {}} wsId="ws-1" />));
    expect(screen.queryByTestId("relay-list-project-filter")).not.toBeInTheDocument();
    expect(runIds()).toEqual(["r-stale-none"]);
  });
});

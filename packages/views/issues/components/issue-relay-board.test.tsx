import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, RelayDecision, WorkspaceRelaySummary } from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { IssueSurfaceActionsProvider, type IssueSurfaceActions } from "../surface/actions-context";
import { BoardCardContent } from "./board-card";
import { ListRow } from "./list-row";
import { RelayHeaderControls, RelayOverviewDialog } from "./relay-overview-dialog";

const relayState = vi.hoisted(() => ({
  relays: [] as WorkspaceRelaySummary[],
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
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
}));

vi.mock("@multica/core/issues/mutations", () => ({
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
}));

vi.mock("../../i18n", () => ({
  useLocale: () => "en",
  useT: () => ({ t: () => "Translated" }),
  useTimeAgo: () => () => "now",
}));

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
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

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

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
    <NavigationProvider value={navigation}>
      <IssueSurfaceActionsProvider actions={actions}>{children}</IssueSurfaceActionsProvider>
    </NavigationProvider>
  );
}

beforeEach(() => {
  relayState.relays = [];
  relayState.b2BlockedFilter = false;
  relayState.toggleB2BlockedFilter.mockClear();
  resolveMutation.isPending = false;
  resolveMutation.mutateAsync.mockReset().mockResolvedValue(undefined);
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
});

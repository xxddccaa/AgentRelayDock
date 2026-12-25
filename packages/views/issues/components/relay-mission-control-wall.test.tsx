import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RelayDelivery,
  RelayQueueItem,
  WorkspaceRelayHealth,
  WorkspaceRelayMetrics,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import {
  formatMissionStopwatch,
  RelayMissionControlWall,
} from "./relay-mission-control-wall";

const mockState = vi.hoisted(() => ({
  relays: [] as WorkspaceRelaySummary[],
  health: undefined as WorkspaceRelayHealth | undefined,
  queue: [] as RelayQueueItem[],
  metrics: undefined as WorkspaceRelayMetrics | undefined,
  reducedMotion: false,
  refetchRelays: vi.fn(),
  refetchHealth: vi.fn(),
  refetchQueue: vi.fn(),
}));

vi.mock("@multica/core/appearance", () => ({
  useReducedMotion: () => mockState.reducedMotion,
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({
    issueDetail: (id: string) => `/acme/issues/${id}`,
  }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayMap: () => ({
    relays: mockState.relays,
    relayByIssueId: new Map(mockState.relays.map((r) => [r.issue_id, r])),
    b2BlockedIssueIds: new Set(
      mockState.relays
        .filter((r) => r.stage === "b2_blocked" || r.pending_b2_count > 0)
        .map((r) => r.issue_id),
    ),
    b2BlockedCount: mockState.relays.reduce(
      (sum, r) =>
        r.stage === "b2_blocked" || r.pending_b2_count > 0
          ? sum + Math.max(r.pending_b2_count, r.pending_b2_decision ? 1 : 0)
          : sum,
      0,
    ),
    isLoading: false,
    isPending: false,
    isError: false,
    refetch: mockState.refetchRelays,
  }),
  useWorkspaceRelayHealth: () => ({
    health: mockState.health,
    isLoading: false,
    isError: false,
    refetch: mockState.refetchHealth,
  }),
  useWorkspaceRelayQueue: () => ({
    items: mockState.queue,
    data: { items: mockState.queue },
    isLoading: false,
    isPending: false,
    isError: false,
    refetch: mockState.refetchQueue,
  }),
  useWorkspaceRelayMetrics: () => ({
    metrics: mockState.metrics,
    isLoading: false,
    isError: false,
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
    useTimeAgo: () => (iso: string) => `ago(${iso.slice(11, 16)})`,
  };
});

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({
    children,
    href,
    className,
    ...rest
  }: {
    children: ReactNode;
    href: string;
    className?: string;
    "data-testid"?: string;
    "aria-label"?: string;
  }) => (
    <a href={href} className={className} {...rest}>
      {children}
    </a>
  ),
}));

function makeDelivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "delivered",
    commit_sha: "abc1234567890",
    branch: "selfdev/mission",
    diff_stat: "1 file changed",
    dirty_files: [],
    test_summary: "PASS",
    note: null,
    delivered_by_user_id: "user-1",
    delivered_at: "2026-12-25T03:00:00Z",
    ...overrides,
  };
}

function makeRelay(overrides: Partial<WorkspaceRelaySummary>): WorkspaceRelaySummary {
  return {
    id: "run-1",
    issue_id: "issue-1",
    coder_agent_id: "agent-1",
    reviewer_agent_id: "agent-2",
    lead_agent_id: "agent-3",
    stage: "coding",
    round: 1,
    max_context_rounds: 8,
    max_total_rounds: 10,
    focused_test_cmd: null,
    full_test_cmd: null,
    active_task_id: null,
    pending_handoff_note: null,
    last_summary: null,
    blocked_reason: null,
    paused_from_stage: null,
    revision: 1,
    created_by_user_id: "user-1",
    created_at: "2026-12-25T03:00:00Z",
    updated_at: "2026-12-25T03:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    issue_identifier: "AGEN-1",
    issue_title: "Mission task",
    issue_status: "in_progress",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<RelayQueueItem>): RelayQueueItem {
  return {
    issue_id: "q-1",
    issue_identifier: "AGEN-20",
    issue_title: "Queued task",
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

function makeMetrics(overrides: Partial<WorkspaceRelayMetrics> = {}): WorkspaceRelayMetrics {
  return {
    total_runs: 10,
    active_runs: 2,
    approved_runs: 6,
    failed_runs: 1,
    b2_blocked_runs: 1,
    paused_runs: 0,
    queued_dependency_runs: 2,
    first_pass_approved_runs: 4,
    round_nine_rescue_runs: 0,
    avg_approved_rounds: 1.5,
    b1_total: 2,
    b1_overridden: 0,
    b2_total: 2,
    b2_pending: 1,
    structured_submissions: 5,
    structured_submissions_reviewing: 2,
    structured_submissions_b1_pending: 1,
    structured_submissions_full_testing: 2,
    total_relay_tasks: 20,
    completed_relay_tasks: 18,
    total_duration_seconds: 600,
    total_input_tokens: 10000,
    total_output_tokens: 5000,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    total_cost_usd_ticks: 24_500_000_000,
    ...overrides,
  };
}

beforeEach(() => {
  mockState.relays = [];
  mockState.health = undefined;
  mockState.queue = [];
  mockState.metrics = undefined;
  mockState.reducedMotion = false;
  mockState.refetchRelays.mockReset().mockResolvedValue(undefined);
  mockState.refetchHealth.mockReset().mockResolvedValue(undefined);
  mockState.refetchQueue.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("formatMissionStopwatch", () => {
  it("formats seconds, minutes, hours, and clamps invalid values", () => {
    expect(formatMissionStopwatch(0)).toBe("00:00");
    expect(formatMissionStopwatch(65)).toBe("01:05");
    expect(formatMissionStopwatch(3661)).toBe("1:01:01");
    expect(formatMissionStopwatch(-10)).toBe("00:00");
    expect(formatMissionStopwatch(Number.NaN)).toBe("00:00");
  });
});

describe("RelayMissionControlWall", () => {
  it("renders empty states and does not start an interval when no relay is active", () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    render(<RelayMissionControlWall wsId="ws-1" />);

    expect(screen.getByTestId("relay-mission-control-wall")).toBeInTheDocument();
    expect(screen.queryByTestId("mission-b2-banner")).toBeNull();
    expect(screen.queryByTestId("mission-live-indicator")).toBeNull();
    expect(screen.getByTestId("mission-active-empty")).toBeInTheDocument();
    expect(screen.getByTestId("mission-locks-empty")).toBeInTheDocument();
    expect(screen.getByTestId("mission-queue-empty")).toBeInTheDocument();
    expect(screen.getByTestId("mission-completed-empty")).toBeInTheDocument();

    const kpiB2 = document.querySelector('[data-mission-kpi="b2-alerts"]');
    expect(kpiB2).toHaveAttribute("data-alert-active", "false");
    expect(kpiB2).toHaveTextContent("0");
    expect(intervalSpy.mock.calls.filter(([, delay]) => delay === 1000)).toHaveLength(0);
  });

  it("renders KPI strip, pinned B2 redline banner, active stations, locks, and queue", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T03:02:05Z"));

    mockState.relays = [
      makeRelay({
        id: "r-b2",
        issue_id: "i-b2",
        issue_identifier: "AGEN-50",
        issue_title: "Schema redline",
        stage: "b2_blocked",
        round: 3,
        pending_b2_count: 1,
        pending_b2_decision: {
          id: "d-1",
          relay_run_id: "r-b2",
          round: 3,
          category: "b2",
          title: "Confirm breaking contract",
          context_summary: "",
          options: [],
          status: "pending",
          decision_source: null,
          chosen_option: null,
          resolution_note: null,
          resolved_by_actor_type: null,
          resolved_by_actor_id: null,
          created_at: "2026-12-25T03:00:00Z",
          resolved_at: null,
        },
      }),
      makeRelay({
        id: "r-code",
        issue_id: "i-code",
        issue_identifier: "AGEN-52",
        issue_title: "Live Mission Control Wall",
        stage: "coding",
        round: 1,
        active_task: {
          id: "task-1",
          status: "running",
          agent_id: "agent-1",
          runtime_id: "rt-1",
          branch_name: "selfdev/wave7-mission",
          work_dir: "/work/wave7-mission",
          started_at: "2026-12-25T03:01:00Z",
          created_at: "2026-12-25T03:00:55Z",
        },
      }),
      makeRelay({
        id: "r-rev",
        issue_id: "i-rev",
        issue_identifier: "AGEN-53",
        issue_title: "Review pass",
        stage: "reviewing",
        round: 2,
        updated_at: "2026-12-25T03:01:55Z",
      }),
      makeRelay({
        id: "r-done",
        issue_id: "i-done",
        issue_identifier: "AGEN-51",
        issue_title: "Failover advisory",
        stage: "approved",
        updated_at: "2026-12-25T03:01:00Z",
        delivery: makeDelivery({ delivered_at: "2026-12-25T03:01:30Z", commit_sha: "a34e3c4abcdef" }),
      }),
    ];

    mockState.health = {
      runtimes: [
        {
          id: "rt-1",
          name: "Mac Studio",
          provider: "claude",
          status: "online",
          cli_version: "0.5.3",
          last_seen_at: "2026-12-25T03:02:00Z",
          active_task_count: 2,
        },
      ],
      directory_locks: [
        {
          lock_key: "dir-1",
          label: "wave7-mission",
          project_name: "Dock",
          runtime_id: "rt-1",
          runtime_name: "Mac Studio",
          execution_mode: "in_place",
          restricted: false,
          holder_issue_id: "i-code",
          holder_issue_identifier: "AGEN-52",
          holder_task_status: "running",
          waiting_issue_ids: ["i-q1", "i-q2"],
          waiting_issue_identifiers: ["AGEN-54", "AGEN-55"],
        },
        {
          lock_key: "dir-secret",
          label: "private-repo",
          project_name: "Secret",
          runtime_id: "rt-1",
          runtime_name: "Mac Studio",
          execution_mode: "in_place",
          restricted: true,
          holder_issue_id: null,
          holder_issue_identifier: null,
          holder_task_status: null,
          waiting_issue_ids: [],
          waiting_issue_identifiers: [],
        },
      ],
      summary: {
        online_runtimes: 1,
        total_runtimes: 2,
        active_tasks: 2,
        waiting_directory_tasks: 2,
        orphaned_relays: 0,
        pending_b2_decisions: 1,
      },
    };

    mockState.queue = [
      makeQueueItem({
        issue_id: "i-code",
        issue_identifier: "AGEN-52",
        stage: "coding",
        position: 1,
      }),
      makeQueueItem({
        issue_id: "i-q1",
        issue_identifier: "AGEN-54",
        issue_title: "Next queued item",
        stage: "queued_dependency",
        position: 2,
      }),
      makeQueueItem({
        issue_id: "i-q2",
        issue_identifier: "AGEN-55",
        issue_title: "Paused item",
        stage: "paused",
        position: 3,
      }),
    ];

    mockState.metrics = makeMetrics();

    render(<RelayMissionControlWall wsId="ws-1" />);

    // Pinned B2 alert banner & KPI card highlighted red and ordered first.
    const banner = screen.getByTestId("mission-b2-banner");
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent("1 B2 redline decision(s) awaiting human approval");
    const b2Link = screen.getByTestId("mission-b2-link-i-b2");
    expect(b2Link).toHaveAttribute("href", "/acme/issues/AGEN-50");
    expect(b2Link).toHaveTextContent("Confirm breaking contract");

    const kpiB2 = document.querySelector('[data-mission-kpi="b2-alerts"]');
    expect(kpiB2).toHaveAttribute("data-alert-active", "true");
    expect(kpiB2).toHaveClass("order-first");
    expect(kpiB2).toHaveTextContent("1");

    expect(document.querySelector('[data-mission-kpi="runtimes"]')).toHaveTextContent("1/2");
    expect(document.querySelector('[data-mission-kpi="active"]')).toHaveTextContent("2");
    expect(document.querySelector('[data-mission-kpi="queued"]')).toHaveTextContent("1");
    expect(document.querySelector('[data-mission-kpi="completed-cost"]')).toHaveTextContent("$2.45");
    expect(document.querySelector('[data-mission-kpi="completed-cost"]')).toHaveTextContent("6 done");

    // Active stations grid shows coding + reviewing cards with branch, round, and timer.
    const stationCode = screen.getByTestId("mission-station-i-code");
    expect(stationCode).toHaveTextContent("AGEN-52");
    expect(stationCode).toHaveTextContent("Live Mission Control Wall");
    expect(stationCode).toHaveTextContent("Coding");
    expect(stationCode).toHaveTextContent("R1/10");
    expect(stationCode).toHaveTextContent("selfdev/wave7-mission");
    expect(screen.getByTestId("mission-timer-i-code")).toHaveTextContent("01:05");
    expect(screen.getByTestId("mission-timer-i-rev")).toHaveTextContent("00:10");

    // Directory locks show holder, restricted redaction, and waiting length.
    const lock1 = screen.getByTestId("mission-lock-dir-1");
    expect(lock1).toHaveTextContent("wave7-mission");
    expect(lock1).toHaveTextContent("AGEN-52");
    expect(screen.getByTestId("mission-lock-waiting-dir-1")).toHaveTextContent("2 waiting");

    const lockSecret = screen.getByTestId("mission-lock-dir-secret");
    expect(lockSecret).toHaveTextContent("Restricted task");
    expect(lockSecret).toHaveTextContent("Restricted");

    // Upcoming queue skips active head and lists waiting items.
    const queueSection = screen.getByTestId("mission-queue-next");
    expect(within(queueSection).queryByTestId("mission-queue-item-i-code")).toBeNull();
    expect(within(queueSection).getByTestId("mission-queue-item-i-q1")).toHaveTextContent("AGEN-54");
    expect(within(queueSection).getByTestId("mission-queue-item-i-q2")).toHaveTextContent("AGEN-55");

    // Completed event stream shows short commit SHA and delivery status.
    const completed = screen.getByTestId("mission-completed-i-done");
    expect(completed).toHaveTextContent("AGEN-51");
    expect(completed).toHaveTextContent("a34e3c4");
    expect(completed).toHaveTextContent("Signed off");
  });

  it("caps recent completions at 8 sorted newest first", () => {
    mockState.relays = Array.from({ length: 10 }, (_, idx) =>
      makeRelay({
        id: `r-${idx}`,
        issue_id: `i-${idx}`,
        issue_identifier: `AGEN-${idx}`,
        issue_title: `Done ${idx}`,
        stage: "approved",
        updated_at: `2026-12-25T03:${String(idx).padStart(2, "0")}:00Z`,
        delivery: makeDelivery({
          delivered_at: `2026-12-25T03:${String(idx).padStart(2, "0")}:30Z`,
        }),
      }),
    );

    render(<RelayMissionControlWall wsId="ws-1" />);
    const container = screen.getByTestId("mission-recent-completed");
    const rows = container.querySelectorAll("[data-testid^='mission-completed-i-']");
    expect(rows).toHaveLength(8);
    expect(rows[0]).toHaveAttribute("data-testid", "mission-completed-i-9");
    expect(rows[7]).toHaveAttribute("data-testid", "mission-completed-i-2");
    expect(screen.queryByTestId("mission-completed-i-0")).toBeNull();
    expect(screen.queryByTestId("mission-completed-i-1")).toBeNull();
  });

  it("updates stopwatch every second and cleans up interval on unmount or idle transition", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T03:01:00Z"));
    const clearSpy = vi.spyOn(globalThis, "clearInterval");

    mockState.relays = [
      makeRelay({
        id: "r-live",
        issue_id: "i-live",
        issue_identifier: "AGEN-70",
        stage: "coding",
        active_task: {
          id: "t-live",
          status: "running",
          agent_id: "a-1",
          runtime_id: "rt-1",
          branch_name: "selfdev/live",
          work_dir: null,
          started_at: "2026-12-25T03:00:58Z",
          created_at: "2026-12-25T03:00:58Z",
        },
      }),
    ];

    const { rerender, unmount } = render(<RelayMissionControlWall wsId="ws-1" />);
    expect(screen.getByTestId("mission-timer-i-live")).toHaveTextContent("00:02");

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("mission-timer-i-live")).toHaveTextContent("00:05");

    // Transitioning to no active relays clears the active interval.
    const clearsBeforeIdle = clearSpy.mock.calls.length;
    mockState.relays = [];
    rerender(<RelayMissionControlWall wsId="ws-1" />);
    expect(screen.getByTestId("mission-active-empty")).toBeInTheDocument();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBeforeIdle);

    // Re-activating starts a timer that clears on unmount.
    mockState.relays = [
      makeRelay({
        id: "r-live-2",
        issue_id: "i-live-2",
        issue_identifier: "AGEN-71",
        stage: "full_testing",
        updated_at: "2026-12-25T03:01:03Z",
      }),
    ];
    rerender(<RelayMissionControlWall wsId="ws-1" />);
    const clearsBeforeUnmount = clearSpy.mock.calls.length;
    unmount();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBeforeUnmount);
  });

  it("omits pulsing animation when reduced motion is enabled", () => {
    mockState.reducedMotion = true;
    mockState.relays = [
      makeRelay({
        id: "r-rm",
        issue_id: "i-rm",
        issue_identifier: "AGEN-80",
        stage: "coding",
      }),
    ];

    render(<RelayMissionControlWall wsId="ws-1" />);
    const liveBadge = screen.getByTestId("mission-live-indicator");
    expect(liveBadge.querySelector(".animate-pulse")).toBeNull();
  });

  it("filters sections with toolbar view pills including B2 empty state", () => {
    mockState.relays = [
      makeRelay({
        id: "r-b2",
        issue_id: "i-b2",
        issue_identifier: "AGEN-50",
        stage: "b2_blocked",
        pending_b2_count: 1,
      }),
      makeRelay({
        id: "r-code",
        issue_id: "i-code",
        issue_identifier: "AGEN-52",
        stage: "coding",
      }),
      makeRelay({
        id: "r-done",
        issue_id: "i-done",
        issue_identifier: "AGEN-51",
        stage: "approved",
        delivery: makeDelivery(),
      }),
    ];

    const { rerender } = render(<RelayMissionControlWall wsId="ws-1" />);

    const allBtn = screen.getByTestId("mission-wall-filter-all");
    const activeBtn = screen.getByTestId("mission-wall-filter-active");
    const b2Btn = screen.getByTestId("mission-wall-filter-b2");

    expect(allBtn).toHaveAttribute("aria-pressed", "true");
    expect(activeBtn).toHaveAttribute("aria-pressed", "false");
    expect(b2Btn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("mission-b2-banner")).toBeInTheDocument();
    expect(screen.getByTestId("mission-kpi-strip")).toBeInTheDocument();
    expect(screen.getByTestId("mission-active-stations")).toBeInTheDocument();
    expect(screen.getByTestId("mission-locks-queue")).toBeInTheDocument();
    expect(screen.getByTestId("mission-recent-completed")).toBeInTheDocument();

    fireEvent.click(activeBtn);
    expect(activeBtn).toHaveAttribute("aria-pressed", "true");
    expect(allBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("mission-kpi-strip")).toBeInTheDocument();
    expect(screen.getByTestId("mission-active-stations")).toBeInTheDocument();
    expect(screen.queryByTestId("mission-b2-banner")).toBeNull();
    expect(screen.queryByTestId("mission-locks-queue")).toBeNull();
    expect(screen.queryByTestId("mission-recent-completed")).toBeNull();

    fireEvent.click(b2Btn);
    expect(b2Btn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("mission-kpi-strip")).toBeInTheDocument();
    expect(screen.getByTestId("mission-b2-banner")).toBeInTheDocument();
    expect(screen.queryByTestId("mission-b2-empty")).toBeNull();
    expect(screen.queryByTestId("mission-active-stations")).toBeNull();
    expect(screen.queryByTestId("mission-locks-queue")).toBeNull();
    expect(screen.queryByTestId("mission-recent-completed")).toBeNull();

    // Switching away from B2 alerts when none exist renders an empty state.
    mockState.relays = [
      makeRelay({
        id: "r-code-only",
        issue_id: "i-code-only",
        issue_identifier: "AGEN-55",
        stage: "coding",
      }),
    ];
    rerender(<RelayMissionControlWall wsId="ws-1" />);
    expect(screen.queryByTestId("mission-b2-banner")).toBeNull();
    expect(screen.getByTestId("mission-b2-empty")).toHaveTextContent(
      "No pending B2 redline decisions",
    );
    expect(screen.getByTestId("mission-kpi-strip")).toBeInTheDocument();
    expect(screen.queryByTestId("mission-active-stations")).toBeNull();
    expect(screen.queryByTestId("mission-locks-queue")).toBeNull();
    expect(screen.queryByTestId("mission-recent-completed")).toBeNull();
  });

  it("refreshes map, health, and queue in parallel and updates timestamp even if one fails", async () => {
    vi.useFakeTimers();
    const t0 = new Date(2026, 11, 25, 9, 10, 5);
    vi.setSystemTime(t0);

    let resolveRelays!: () => void;
    mockState.refetchRelays.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveRelays = resolve;
        }),
    );
    mockState.refetchHealth.mockRejectedValue(new Error("network blip"));
    mockState.refetchQueue.mockResolvedValue(undefined);

    render(<RelayMissionControlWall wsId="ws-1" />);

    const refreshBtn = screen.getByTestId("mission-wall-refresh");
    const timestamp = screen.getByTestId("mission-wall-last-updated");
    expect(timestamp).toHaveTextContent("Updated 09:10:05");

    vi.setSystemTime(new Date(2026, 11, 25, 9, 11, 42));
    fireEvent.click(refreshBtn);

    expect(refreshBtn).toBeDisabled();
    expect(mockState.refetchRelays).toHaveBeenCalledTimes(1);
    expect(mockState.refetchHealth).toHaveBeenCalledTimes(1);
    expect(mockState.refetchQueue).toHaveBeenCalledTimes(1);

    // Clicking again while refreshing does not issue duplicate calls.
    fireEvent.click(refreshBtn);
    expect(mockState.refetchRelays).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRelays();
    });

    expect(refreshBtn).not.toBeDisabled();
    expect(screen.getByTestId("mission-wall-last-updated")).toHaveTextContent(
      "Updated 09:11:42",
    );
  });

  it("renders elapsed warning badges based on active station duration thresholds", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T03:30:00Z"));

    mockState.relays = [
      makeRelay({
        id: "r-ok",
        issue_id: "i-ok",
        issue_identifier: "AGEN-90",
        stage: "coding",
        updated_at: "2026-12-25T03:20:00Z", // exactly 10m (600s)
      }),
      makeRelay({
        id: "r-warn",
        issue_id: "i-warn",
        issue_identifier: "AGEN-91",
        stage: "coding",
        updated_at: "2026-12-25T03:18:00Z", // 12m (720s)
      }),
      makeRelay({
        id: "r-warn-edge",
        issue_id: "i-warn-edge",
        issue_identifier: "AGEN-92",
        stage: "reviewing",
        updated_at: "2026-12-25T03:10:00Z", // exactly 20m (1200s)
      }),
      makeRelay({
        id: "r-crit",
        issue_id: "i-crit",
        issue_identifier: "AGEN-93",
        stage: "full_testing",
        updated_at: "2026-12-25T03:05:00Z", // 25m (1500s)
      }),
    ];

    render(<RelayMissionControlWall wsId="ws-1" />);

    const okCard = screen.getByTestId("mission-station-i-ok");
    expect(within(okCard).queryByTestId("mission-wall-elapsed-warning")).toBeNull();

    const warnCard = screen.getByTestId("mission-station-i-warn");
    const warnBadge = within(warnCard).getByTestId("mission-wall-elapsed-warning");
    expect(warnBadge).toHaveAttribute("data-warning-level", "warning");
    expect(warnBadge).toHaveTextContent(">10m");
    expect(warnBadge).toHaveClass("border-warning/40", "bg-warning/10", "text-warning");

    const warnEdgeCard = screen.getByTestId("mission-station-i-warn-edge");
    const warnEdgeBadge = within(warnEdgeCard).getByTestId(
      "mission-wall-elapsed-warning",
    );
    expect(warnEdgeBadge).toHaveAttribute("data-warning-level", "warning");
    expect(warnEdgeBadge).toHaveTextContent(">10m");

    const critCard = screen.getByTestId("mission-station-i-crit");
    const critBadge = within(critCard).getByTestId("mission-wall-elapsed-warning");
    expect(critBadge).toHaveAttribute("data-warning-level", "destructive");
    expect(critBadge).toHaveTextContent(">20m");
    expect(critBadge).toHaveClass(
      "border-destructive/40",
      "bg-destructive/10",
      "text-destructive",
    );
  });
});

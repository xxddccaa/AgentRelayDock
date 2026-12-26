import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type {
  RelayDecision,
  RelayDelivery,
  WorkspaceRelayMetrics,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import {
  buildConciseDigestSummary,
  buildRelayDigestMarkdown,
  computeDigestEfficiency,
  computeDigestWindowSince,
  computeRelayDigest,
  filterRelaysByWindow,
  formatDigestCostUsd,
  formatDigestTokens,
  RelayDigestPanel,
} from "./relay-digest-panel";

const localeState = vi.hoisted(() => ({ locale: "en" }));
const getWorkspaceRelayMetricsMock = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: {
    getWorkspaceRelayMetrics: getWorkspaceRelayMetricsMock,
  },
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

function renderPanel(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
}));

vi.mock("../../navigation", () => ({
  AppLink: ({
    children,
    href,
    className,
  }: {
    children: ReactNode;
    href: string;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

vi.mock("../../i18n", async () => {
  const { default: enIssues } = await import("../../locales/en/issues.json");
  const { default: zhIssues } = await import("../../locales/zh-Hans/issues.json");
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
  const enRoot = makeProxy(enIssues);
  const zhRoot = makeProxy(zhIssues);
  return {
    useLocale: () => localeState.locale,
    useT: () => ({
      t: (selector: (r: unknown) => string, params?: Record<string, string | number>) => {
        const root = localeState.locale.startsWith("zh") ? zhRoot : enRoot;
        const template = selector(root);
        if (typeof template !== "string") return "Translated";
        if (!params) return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_match, key) =>
          String(params[key] ?? ""),
        );
      },
    }),
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

function makeDecision(overrides: Partial<RelayDecision> = {}): RelayDecision {
  return {
    id: "decision-1",
    relay_run_id: "run-b2",
    round: 3,
    category: "b2",
    title: "Confirm breaking API contract",
    context_summary: "Needs human sign-off.",
    options: [],
    status: "pending",
    decision_source: null,
    chosen_option: null,
    resolution_note: null,
    resolved_by_actor_type: null,
    resolved_by_actor_id: null,
    created_at: "2026-12-24T20:00:00Z",
    resolved_at: null,
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<RelayDelivery> = {}): RelayDelivery {
  return {
    status: "pending_review",
    branch: "selfdev/wave4-relay",
    commit_sha: "555a2345f4693cf8e4fdc7e0574364f24b40f2b6",
    diff_stat: "2 files changed",
    dirty_files: [],
    test_summary: "PASS",
    note: null,
    delivered_by_user_id: null,
    delivered_at: null,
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
    stage: "approved",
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
    created_at: "2026-12-24T00:00:00Z",
    updated_at: "2026-12-24T20:00:00Z",
    force_fresh_session: false,
    can_resume: false,
    waiting_on_blockers: [],
    delivery: null,
    issue_identifier: "AGEN-1",
    issue_title: "Sample relay",
    issue_status: "in_progress",
    pending_b2_count: 0,
    pending_b2_decision: null,
    b1_decisions: [],
    ...overrides,
  };
}

function makeMetrics(overrides: Partial<WorkspaceRelayMetrics> = {}): WorkspaceRelayMetrics {
  return {
    total_runs: 6,
    active_runs: 1,
    approved_runs: 3,
    failed_runs: 1,
    b2_blocked_runs: 1,
    paused_runs: 1,
    queued_dependency_runs: 0,
    first_pass_approved_runs: 1,
    round_nine_rescue_runs: 0,
    avg_approved_rounds: 2,
    b1_total: 2,
    b1_overridden: 0,
    b2_total: 1,
    b2_pending: 1,
    structured_submissions: 4,
    structured_submissions_reviewing: 2,
    structured_submissions_b1_pending: 1,
    structured_submissions_full_testing: 1,
    total_relay_tasks: 12,
    completed_relay_tasks: 10,
    total_duration_seconds: 1800,
    total_input_tokens: 15000,
    total_output_tokens: 5000,
    total_cache_read_tokens: 0,
    total_cache_write_tokens: 0,
    total_cost_usd_ticks: 24_500_000_000,
    ...overrides,
  };
}

const FIXED_NOW = new Date("2026-12-25T02:00:00Z");

describe("relay digest pure helpers", () => {
  const sampleRelays: WorkspaceRelaySummary[] = [
    // 2h ago: approved pending sign-off, round 2 (reworked)
    makeRelay({
      id: "r-approved-recent",
      issue_id: "i-1",
      issue_identifier: "AGEN-11",
      issue_title: "Recent approved pending",
      stage: "approved",
      round: 2,
      updated_at: "2026-12-25T00:00:00Z",
      delivery: makeDelivery({ status: "pending_review", commit_sha: "aaaaaaa1111111" }),
    }),
    // 4h ago: B2 blocked with 2 pending decisions, round 3 (reworked)
    makeRelay({
      id: "r-b2",
      issue_id: "i-2",
      issue_identifier: "AGEN-12",
      issue_title: "Needs B2 decision",
      stage: "b2_blocked",
      round: 3,
      updated_at: "2026-12-24T22:00:00Z",
      pending_b2_count: 2,
      pending_b2_decision: makeDecision({ title: "Approve schema change" }),
    }),
    // 18h ago: approved already delivered, round 1 (first pass)
    makeRelay({
      id: "r-approved-18h",
      issue_id: "i-3",
      issue_identifier: "AGEN-13",
      issue_title: "Delivered overnight",
      stage: "approved",
      round: 1,
      updated_at: "2026-12-24T08:00:00Z",
      delivery: makeDelivery({ status: "delivered", commit_sha: "bbbbbbb2222222" }),
    }),
    // 3d ago: failed, round 4 (reworked)
    makeRelay({
      id: "r-failed-3d",
      issue_id: "i-4",
      issue_identifier: "AGEN-14",
      issue_title: "Failed test run",
      stage: "failed",
      round: 4,
      updated_at: "2026-12-22T02:00:00Z",
      blocked_reason: "Unit test timeout",
    }),
    // 10d ago: paused, round 1
    makeRelay({
      id: "r-paused-10d",
      issue_id: "i-5",
      issue_identifier: "AGEN-15",
      issue_title: "Old paused relay",
      stage: "paused",
      round: 1,
      updated_at: "2026-12-15T02:00:00Z",
      last_summary: "Waiting for dependency",
    }),
    // invalid timestamp: only included in "all"
    makeRelay({
      id: "r-invalid-ts",
      issue_id: "i-6",
      issue_identifier: "AGEN-16",
      issue_title: "Invalid timestamp relay",
      stage: "approved",
      round: 1,
      updated_at: "not-a-date",
    }),
  ];

  it("filters relays accurately across 12h, 24h, 7d, and all windows", () => {
    expect(filterRelaysByWindow(sampleRelays, "12h", FIXED_NOW).map((r) => r.id)).toEqual([
      "r-approved-recent",
      "r-b2",
    ]);
    expect(filterRelaysByWindow(sampleRelays, "24h", FIXED_NOW).map((r) => r.id)).toEqual([
      "r-approved-recent",
      "r-b2",
      "r-approved-18h",
    ]);
    expect(filterRelaysByWindow(sampleRelays, "7d", FIXED_NOW).map((r) => r.id)).toEqual([
      "r-approved-recent",
      "r-b2",
      "r-approved-18h",
      "r-failed-3d",
    ]);
    expect(filterRelaysByWindow(sampleRelays, "all", FIXED_NOW)).toHaveLength(6);
  });

  it("computes approved, reworked, B2, pending delivery, failed, and paused counts", () => {
    const digest24h = computeRelayDigest(sampleRelays, "24h", FIXED_NOW);
    expect(digest24h.approvedCount).toBe(2);
    expect(digest24h.reworkedCount).toBe(2); // r-approved-recent (R2) + r-b2 (R3)
    expect(digest24h.pendingB2Count).toBe(2);
    expect(digest24h.pendingDeliveryCount).toBe(1);
    expect(digest24h.failedCount).toBe(0);
    expect(digest24h.pausedCount).toBe(0);

    const digestAll = computeRelayDigest(sampleRelays, "all", FIXED_NOW);
    expect(digestAll.approvedCount).toBe(3);
    expect(digestAll.reworkedCount).toBe(3);
    expect(digestAll.failedCount).toBe(1);
    expect(digestAll.pausedCount).toBe(1);
    // Failed entries are ordered ahead of paused entries in alerts.
    expect(digestAll.alertRelays.map((r) => r.issue_identifier)).toEqual([
      "AGEN-14",
      "AGEN-15",
    ]);
  });

  it("counts a b2_blocked relay as at least 1 even when pending_b2_count is 0", () => {
    const digest = computeRelayDigest(
      [
        makeRelay({
          stage: "b2_blocked",
          pending_b2_count: 0,
          updated_at: "2026-12-25T01:00:00Z",
        }),
      ],
      "12h",
      FIXED_NOW,
    );
    expect(digest.pendingB2Count).toBe(1);
    expect(digest.b2Relays).toHaveLength(1);
  });

  it("formats token counts and USD costs cleanly", () => {
    expect(formatDigestTokens(450)).toBe("450");
    expect(formatDigestTokens(20_000)).toBe("20.0K");
    expect(formatDigestTokens(2_500_000)).toBe("2.5M");
    expect(formatDigestCostUsd(0)).toBe("$0");
    expect(formatDigestCostUsd(24_500_000_000)).toBe("$2.45");
  });

  it("generates Chinese and English Markdown digests with key details", () => {
    const digest = computeRelayDigest(sampleRelays, "7d", FIXED_NOW);
    const metrics = makeMetrics();

    const enMd = buildRelayDigestMarkdown({
      digest,
      metrics,
      locale: "en",
      now: FIXED_NOW,
    });
    expect(enMd).toContain("# 8+2 Relay Morning Digest (Last 7d)");
    expect(enMd).toContain("- Approved: 2");
    expect(enMd).toContain("- Reworked (R>1): 3");
    expect(enMd).toContain("- Pending B2 redlines: 2");
    expect(enMd).toContain("- Pending sign-off: 1");
    expect(enMd).toContain("$2.45 / 20.0K");
    expect(enMd).toContain("AGEN-12");
    expect(enMd).toContain("Approve schema change");
    expect(enMd).toContain("`aaaaaaa`");
    expect(enMd).toContain("Unit test timeout");

    const zhMd = buildRelayDigestMarkdown({
      digest,
      metrics,
      locale: "zh-Hans",
      now: FIXED_NOW,
    });
    expect(zhMd).toContain("# 8+2 接力晨报（近 7 天）");
    expect(zhMd).toContain("- 已通过：2");
    expect(zhMd).toContain("- 评审拦截返工 (R>1)：3");
    expect(zhMd).toContain("待签收");
    expect(zhMd).toContain("已签收");
    expect(zhMd).toContain("Unit test timeout");
  });

  it("computes efficiency metrics across normal, zero-approved, null-metrics, zero-cost, and >3 high-rework cases", () => {
    const digest7d = computeRelayDigest(sampleRelays, "7d", FIXED_NOW);
    const metrics = makeMetrics(); // 24_500_000_000 ticks ($2.45)

    // 7d has 2 approved relays (AGEN-11 round 2, AGEN-13 round 1) and 2 high-rework relays (AGEN-14 round 4, AGEN-12 round 3).
    const eff = computeDigestEfficiency(digest7d, metrics);
    expect(eff.avgCostUsdTicks).toBe(12_250_000_000);
    expect(eff.firstPassApprovedCount).toBe(1);
    expect(eff.firstPassRate).toBe(0.5);
    expect(eff.avgApprovedRounds).toBe(1.5);
    expect(eff.highReworkRelays.map((r) => r.issue_identifier)).toEqual([
      "AGEN-14",
      "AGEN-12",
    ]);

    // Zero approved relays -> null ratios and avg cost.
    const emptyDigest = computeRelayDigest([], "24h", FIXED_NOW);
    const emptyEff = computeDigestEfficiency(emptyDigest, metrics);
    expect(emptyEff.avgCostUsdTicks).toBeNull();
    expect(emptyEff.firstPassApprovedCount).toBe(0);
    expect(emptyEff.firstPassRate).toBeNull();
    expect(emptyEff.avgApprovedRounds).toBeNull();
    expect(emptyEff.highReworkRelays).toEqual([]);

    // Null metrics -> avgCostUsdTicks is null while round stats remain computed.
    const nullMetricsEff = computeDigestEfficiency(digest7d, null);
    expect(nullMetricsEff.avgCostUsdTicks).toBeNull();
    expect(nullMetricsEff.firstPassApprovedCount).toBe(1);
    expect(nullMetricsEff.firstPassRate).toBe(0.5);
    expect(nullMetricsEff.avgApprovedRounds).toBe(1.5);

    // Zero cost ticks -> avgCostUsdTicks is 0 (formats as "$0").
    const zeroCostEff = computeDigestEfficiency(
      digest7d,
      makeMetrics({ total_cost_usd_ticks: 0 }),
    );
    expect(zeroCostEff.avgCostUsdTicks).toBe(0);
    expect(formatDigestCostUsd(zeroCostEff.avgCostUsdTicks ?? -1)).toBe("$0");

    // More than 3 relays with round >= 3 -> sorted by round desc, then updated_at desc, capped at 3.
    const reworkRelays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "rw-3-old",
        issue_identifier: "AGEN-51",
        round: 3,
        updated_at: "2026-12-24T10:00:00Z",
      }),
      makeRelay({
        id: "rw-5",
        issue_identifier: "AGEN-52",
        round: 5,
        updated_at: "2026-12-24T12:00:00Z",
      }),
      makeRelay({
        id: "rw-3-new",
        issue_identifier: "AGEN-53",
        round: 3,
        updated_at: "2026-12-25T01:00:00Z",
      }),
      makeRelay({
        id: "rw-4",
        issue_identifier: "AGEN-54",
        round: 4,
        updated_at: "2026-12-24T18:00:00Z",
      }),
      makeRelay({
        id: "rw-2",
        issue_identifier: "AGEN-55",
        round: 2,
        updated_at: "2026-12-25T01:30:00Z",
      }),
    ];
    const reworkEff = computeDigestEfficiency(
      computeRelayDigest(reworkRelays, "all", FIXED_NOW),
      metrics,
    );
    expect(reworkEff.highReworkRelays.map((r) => r.issue_identifier)).toEqual([
      "AGEN-52",
      "AGEN-54",
      "AGEN-53",
    ]);
  });

  it("builds concise 5-8 line plain-text briefs for Chinese, English, empty, and crowded windows", () => {
    const digest24h = computeRelayDigest(sampleRelays, "24h", FIXED_NOW);
    const metrics = makeMetrics();

    const enBrief = buildConciseDigestSummary({
      digest: digest24h,
      metrics,
      locale: "en",
      now: FIXED_NOW,
    });
    const enLines = enBrief.split("\n");
    expect(enLines.length).toBeGreaterThanOrEqual(5);
    expect(enLines.length).toBeLessThanOrEqual(8);
    expect(enBrief).not.toMatch(/^#/m);
    expect(enBrief).toContain("Last 24h");
    expect(enBrief).toContain("Approved 2");
    expect(enBrief).toContain("Reworked (R>1) 2");
    expect(enBrief).toContain("B2 blocked 2");
    expect(enBrief).toContain("$2.45 / 20.0K");
    expect(enBrief).toContain("$1.23");
    expect(enBrief).toContain("AGEN-11");
    expect(enBrief).toContain("aaaaaaa");
    expect(enBrief).toContain("AGEN-12 (R3/10)");

    const zhBrief = buildConciseDigestSummary({
      digest: digest24h,
      metrics,
      locale: "zh-Hans",
      now: FIXED_NOW,
    });
    const zhLines = zhBrief.split("\n");
    expect(zhLines.length).toBeGreaterThanOrEqual(5);
    expect(zhLines.length).toBeLessThanOrEqual(8);
    expect(zhBrief).not.toMatch(/^#/m);
    expect(zhBrief).toContain("近 24 小时");
    expect(zhBrief).toContain("通过 2");
    expect(zhBrief).toContain("返工(R>1) 2");
    expect(zhBrief).toContain("B2 阻塞 2");
    expect(zhBrief).toContain("$2.45 / 20.0K");
    expect(zhBrief).toContain("工作区累计");
    expect(zhBrief).toContain("AGEN-11");
    expect(zhBrief).toContain("高返工关注：AGEN-12 (R3/10)");

    // Empty window with null metrics still produces 5-8 clean lines.
    const emptyDigest = computeRelayDigest([], "12h", FIXED_NOW);
    const emptyEn = buildConciseDigestSummary({
      digest: emptyDigest,
      metrics: null,
      locale: "en",
      now: FIXED_NOW,
    });
    const emptyEnLines = emptyEn.split("\n");
    expect(emptyEnLines.length).toBeGreaterThanOrEqual(5);
    expect(emptyEnLines.length).toBeLessThanOrEqual(8);
    expect(emptyEn).toContain("Key deliveries: None");
    expect(emptyEn).toContain("Last 12h");

    const emptyZh = buildConciseDigestSummary({
      digest: emptyDigest,
      metrics: null,
      locale: "zh-Hans",
      now: FIXED_NOW,
    });
    expect(emptyZh.split("\n").length).toBeGreaterThanOrEqual(5);
    expect(emptyZh.split("\n").length).toBeLessThanOrEqual(8);
    expect(emptyZh).toContain("关键交付：无");

    // Many approved + high rework relays are capped to stay within 5-8 lines.
    const crowdedRelays = [
      ...Array.from({ length: 5 }, (_, idx) =>
        makeRelay({
          id: `c-${idx}`,
          issue_id: `ci-${idx}`,
          issue_identifier: `AGEN-6${idx}`,
          issue_title: `Crowded delivery ${idx}`,
          stage: "approved",
          round: idx === 0 ? 4 : 1,
          updated_at: `2026-12-25T0${idx % 2}:00:00Z`,
          delivery: makeDelivery({ commit_sha: `111111${idx}abcdef` }),
        }),
      ),
    ];
    const crowdedBrief = buildConciseDigestSummary({
      digest: computeRelayDigest(crowdedRelays, "all", FIXED_NOW),
      metrics,
      locale: "en",
      now: FIXED_NOW,
    });
    const crowdedLines = crowdedBrief.split("\n");
    expect(crowdedLines.length).toBeGreaterThanOrEqual(5);
    expect(crowdedLines.length).toBeLessThanOrEqual(8);
    expect(crowdedBrief).toContain("All time");
    expect(crowdedBrief).toContain("AGEN-60 (R4/10)");
  });

  it("rounds finite window cutoffs to the minute and strips workspace-total labels when metrics are window-scoped", () => {
    const jitterNow = new Date("2026-12-25T02:00:47.987Z");
    expect(computeDigestWindowSince("12h", jitterNow)).toBe("2026-12-24T14:00:00.000Z");
    expect(computeDigestWindowSince("24h", jitterNow)).toBe("2026-12-24T02:00:00.000Z");
    expect(computeDigestWindowSince("7d", jitterNow)).toBe("2026-12-18T02:00:00.000Z");
    expect(computeDigestWindowSince("all", jitterNow)).toBeUndefined();

    const digest24h = computeRelayDigest(sampleRelays, "24h", FIXED_NOW);
    const metrics = makeMetrics({ total_cost_usd_ticks: 40_000_000_000 });

    const enMd = buildRelayDigestMarkdown({
      digest: digest24h,
      metrics,
      locale: "en",
      now: FIXED_NOW,
      isWindowMetrics: true,
    });
    expect(enMd).toContain("- Cost / Tokens (Last 24h): $4.00 / 20.0K");
    expect(enMd).not.toContain("workspace total");

    const zhMd = buildRelayDigestMarkdown({
      digest: digest24h,
      metrics,
      locale: "zh-Hans",
      now: FIXED_NOW,
      isWindowMetrics: true,
    });
    expect(zhMd).toContain("- 费用 / Token（近 24 小时）：$4.00 / 20.0K");
    expect(zhMd).not.toContain("工作区累计");

    const enBrief = buildConciseDigestSummary({
      digest: digest24h,
      metrics,
      locale: "en",
      now: FIXED_NOW,
      isWindowMetrics: true,
    });
    expect(enBrief).toContain("Cost: $4.00 / 20.0K (avg $2.00/approved)");
    expect(enBrief).not.toContain("workspace total");

    const zhBrief = buildConciseDigestSummary({
      digest: digest24h,
      metrics,
      locale: "zh-Hans",
      now: FIXED_NOW,
      isWindowMetrics: true,
    });
    expect(zhBrief).toContain("费用：$4.00 / 20.0K（单均 $2.00）");
    expect(zhBrief).not.toContain("工作区累计");
  });
});

describe("RelayDigestPanel interactions", () => {
  const writeText = vi.fn();

  beforeEach(() => {
    localeState.locale = "en";
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders summary cards, switches time windows, and links directly to issues", () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-21",
        issue_title: "Recent B2 item",
        stage: "b2_blocked",
        round: 3,
        updated_at: "2026-12-25T00:00:00Z",
        pending_b2_count: 1,
        pending_b2_decision: makeDecision({ title: "Pick auth strategy" }),
      }),
      makeRelay({
        id: "r-2",
        issue_id: "i-2",
        issue_identifier: "AGEN-22",
        issue_title: "Recent approved item",
        stage: "approved",
        round: 2,
        updated_at: "2026-12-24T10:00:00Z",
        delivery: makeDelivery({ status: "pending_review", commit_sha: "abcdef1234567" }),
      }),
      makeRelay({
        id: "r-3",
        issue_id: "i-3",
        issue_identifier: "AGEN-23",
        issue_title: "Older failed item",
        stage: "failed",
        round: 4,
        updated_at: "2026-12-20T00:00:00Z",
        blocked_reason: "Flaky CI",
      }),
    ];

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

    // Default window is 24h: AGEN-21 and AGEN-22 included, AGEN-23 excluded.
    expect(screen.getByTestId("relay-digest-window-24h")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(document.querySelector('[data-digest-stat="approved"]')).toHaveTextContent("1");
    expect(document.querySelector('[data-digest-stat="reworked"]')).toHaveTextContent("2");
    expect(document.querySelector('[data-digest-stat="pending-b2"]')).toHaveTextContent("1");
    expect(
      document.querySelector('[data-digest-stat="pending-delivery"]'),
    ).toHaveTextContent("1");
    expect(document.querySelector('[data-digest-stat="cost-tokens"]')).toHaveTextContent(
      "$2.45 / 20.0K",
    );

    const b2Section = screen.getByTestId("relay-digest-b2-section");
    expect(b2Section).toHaveTextContent("AGEN-21");
    expect(b2Section).toHaveTextContent("Pick auth strategy");
    const link = screen.getAllByRole("link", { name: "AGEN-21" })[0];
    expect(link).toHaveAttribute("href", "/acme/issues/AGEN-21");

    const approvedSection = screen.getByTestId("relay-digest-approved-section");
    expect(approvedSection).toHaveTextContent("AGEN-22");
    expect(approvedSection).toHaveTextContent("abcdef1");
    expect(approvedSection).toHaveTextContent("selfdev/wave4-relay");
    expect(approvedSection).toHaveTextContent("Awaiting sign-off");

    expect(screen.getByTestId("relay-digest-alerts-section")).not.toHaveTextContent(
      "AGEN-23",
    );

    // Switch to 7d: AGEN-23 appears in alerts.
    fireEvent.click(screen.getByTestId("relay-digest-window-7d"));
    expect(screen.getByTestId("relay-digest-window-7d")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-digest-alerts-section")).toHaveTextContent("AGEN-23");
    expect(screen.getByTestId("relay-digest-alerts-section")).toHaveTextContent("Flaky CI");
    expect(document.querySelector('[data-digest-stat="reworked"]')).toHaveTextContent("3");

    // Switch to 12h: only AGEN-21 remains.
    fireEvent.click(screen.getByTestId("relay-digest-window-12h"));
    expect(document.querySelector('[data-digest-stat="approved"]')).toHaveTextContent("0");
    expect(screen.getByTestId("relay-digest-b2-section")).toHaveTextContent("AGEN-21");
    expect(screen.getByTestId("relay-digest-approved-section")).not.toHaveTextContent(
      "AGEN-22",
    );
  });

  it("copies Markdown digest to clipboard and shows success toast", async () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-30",
        issue_title: "Ship morning digest",
        stage: "approved",
        round: 2,
        updated_at: "2026-12-25T01:00:00Z",
        delivery: makeDelivery({ status: "delivered", commit_sha: "1234567890" }),
      }),
    ];

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-digest-copy-btn"));
    });

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0]?.[0]).toContain("AGEN-30");
    expect(writeText.mock.calls[0]?.[0]).toContain("`1234567`");
    expect(toast.success).toHaveBeenCalledWith("Digest copied as Markdown");
  });

  it("shows an error toast when clipboard copy fails", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    writeText.mockRejectedValueOnce(new Error("Permission denied"));

    renderPanel(<RelayDigestPanel relays={[]} metrics={null} />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-digest-copy-btn"));
    });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("Could not copy digest");
    });
    consoleErrorSpy.mockRestore();
  });

  it("toggles release notes preview, switches Changelog/PR formats, and copies output with toast feedback", async () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-feat",
        issue_id: "i-1",
        issue_identifier: "AGEN-39",
        issue_title: "feat(relay): add release notes preview",
        stage: "approved",
        round: 2,
        updated_at: "2026-12-25T01:00:00Z",
        delivery: makeDelivery({
          status: "pending_review",
          branch: "selfdev/wave6-workbench",
          commit_sha: "abcdef1234567890",
          diff_stat: "3 files changed, 90 insertions(+)",
          test_summary: "PASS (14 tests)",
        }),
      }),
      makeRelay({
        id: "r-fix",
        issue_id: "i-2",
        issue_identifier: "AGEN-40",
        issue_title: "fix: repair copy tooltip",
        stage: "approved",
        round: 1,
        updated_at: "2026-12-24T12:00:00Z",
        delivery: makeDelivery({
          status: "delivered",
          branch: "fix/copy-tooltip",
          commit_sha: "9876543210abcdef",
          diff_stat: "1 file changed, 4 insertions(-)",
          test_summary: "PASS (4 tests)",
        }),
      }),
      makeRelay({
        id: "r-old",
        issue_id: "i-3",
        issue_identifier: "AGEN-41",
        issue_title: "Old approved item",
        stage: "approved",
        round: 1,
        updated_at: "2026-12-20T00:00:00Z",
        delivery: makeDelivery({ commit_sha: "00000001111111" }),
      }),
    ];

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

    expect(screen.queryByTestId("relay-release-notes-panel")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("relay-release-notes-toggle"));
    expect(screen.getByTestId("relay-release-notes-panel")).toBeInTheDocument();
    expect(screen.getByTestId("relay-release-notes-format-changelog")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const preview = screen.getByTestId("relay-release-notes-preview");
    expect(preview).toHaveTextContent("# Release Notes (24h)");
    expect(preview).toHaveTextContent("AGEN-39");
    expect(preview).toHaveTextContent("AGEN-40");
    expect(preview).not.toHaveTextContent("AGEN-41");

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-release-notes-copy-btn"));
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0]?.[0]).toContain("# Release Notes (24h)");
    expect(toast.success).toHaveBeenCalledWith("Changelog copied as Markdown");

    fireEvent.click(screen.getByTestId("relay-release-notes-format-pr"));
    expect(screen.getByTestId("relay-release-notes-format-pr")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(preview).toHaveTextContent("## Summary");
    expect(preview).toHaveTextContent("## Verification");
    expect(preview).toHaveTextContent("- [x] **AGEN-39** — PASS (14 tests)");

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-release-notes-copy-btn"));
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2);
    });
    expect(writeText.mock.calls[1]?.[0]).toContain("## Summary");
    expect(toast.success).toHaveBeenCalledWith("PR description copied as Markdown");

    // Switching window updates the preview content dynamically.
    fireEvent.click(screen.getByTestId("relay-digest-window-7d"));
    expect(preview).toHaveTextContent("AGEN-41");

    fireEvent.click(screen.getByTestId("relay-release-notes-close-btn"));
    expect(screen.queryByTestId("relay-release-notes-panel")).not.toBeInTheDocument();
  });

  it("switches release notes preview to MR format and copies the 4-section description", async () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-feat-mr",
        issue_id: "i-1",
        issue_identifier: "AGEN-39",
        issue_title: "feat(relay): add release notes preview",
        stage: "approved",
        round: 2,
        updated_at: "2026-12-25T01:00:00Z",
        last_summary: "Added MR description builder",
        delivery: makeDelivery({
          status: "pending_review",
          branch: "selfdev/wave6-workbench",
          commit_sha: "abcdef1234567890",
          diff_stat: "3 files changed, 90 insertions(+)",
          test_summary: "PASS (12 tests, 0 failed)",
        }),
      }),
      makeRelay({
        id: "r-fix-mr",
        issue_id: "i-2",
        issue_identifier: "AGEN-40",
        issue_title: "fix: repair copy tooltip",
        stage: "approved",
        round: 1,
        updated_at: "2026-12-24T12:00:00Z",
        delivery: makeDelivery({
          status: "delivered",
          branch: "fix/copy-tooltip",
          commit_sha: "9876543210abcdef",
          diff_stat: "1 file changed, 4 insertions(-)",
          test_summary: "PASS (4 tests)",
        }),
      }),
    ];

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

    fireEvent.click(screen.getByTestId("relay-release-notes-toggle"));
    fireEvent.click(screen.getByTestId("relay-release-notes-format-mr"));

    expect(screen.getByTestId("relay-release-notes-format-mr")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("relay-release-notes-format-changelog")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    const preview = screen.getByTestId("relay-release-notes-preview");
    expect(preview).toHaveTextContent(
      "### MR Description (Why / What & How / Impact / Verification)",
    );
    expect(preview).toHaveTextContent("- **Why**:");
    expect(preview).toHaveTextContent("- **What & How**:");
    expect(preview).toHaveTextContent("- **Impact**:");
    expect(preview).toHaveTextContent("- **Verification**:");
    expect(preview).toHaveTextContent("Added MR description builder");
    expect(preview).toHaveTextContent("- [x] **AGEN-39** — PASS (12 tests, 0 failed)");

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-release-notes-copy-btn"));
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copied = writeText.mock.calls[0]?.[0] as string;
    expect(copied).toContain(
      "### MR Description (Why / What & How / Impact / Verification)",
    );
    expect(copied).toContain("- **Why**:");
    expect(copied).toContain("- **What & How**:");
    expect(copied).toContain("- **Impact**:");
    expect(copied).toContain("- **Verification**:");
    expect(toast.success).toHaveBeenCalledWith("MR description copied as Markdown");
  });

  it("shows localized Chinese labels and error toast when release notes copy fails", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    localeState.locale = "zh-Hans";
    writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));

    renderPanel(<RelayDigestPanel relays={[]} metrics={null} />);

    fireEvent.click(screen.getByTestId("relay-release-notes-toggle"));
    expect(screen.getByTestId("relay-release-notes-preview")).toHaveTextContent(
      "# 发版日志（近 24 小时）",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("relay-release-notes-copy-btn"));
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("复制发版日志失败");
    });
    consoleErrorSpy.mockRestore();
  });

  it("renders efficiency metrics row, updates with window switches, and links high-rework items", () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-71",
        issue_title: "First-pass delivery",
        stage: "approved",
        round: 1,
        updated_at: "2026-12-25T01:00:00Z",
      }),
      makeRelay({
        id: "r-2",
        issue_id: "i-2",
        issue_identifier: "AGEN-72",
        issue_title: "Approved after rework",
        stage: "approved",
        round: 3,
        updated_at: "2026-12-24T12:00:00Z",
      }),
      makeRelay({
        id: "r-3",
        issue_id: "i-3",
        issue_identifier: "AGEN-73",
        issue_title: "Older high-rework failure",
        stage: "failed",
        round: 5,
        updated_at: "2026-12-20T00:00:00Z",
      }),
    ];

    renderPanel(
      <RelayDigestPanel
        relays={relays}
        metrics={makeMetrics({ total_cost_usd_ticks: 20_000_000_000 })}
      />,
    );

    const effRow = screen.getByTestId("relay-digest-efficiency");
    expect(effRow.querySelector('[data-digest-efficiency-stat="avg-cost"]')).toHaveTextContent(
      "$1.00",
    );
    expect(effRow.querySelector('[data-digest-efficiency-stat="avg-cost"]')).toHaveTextContent(
      "(workspace total)",
    );
    expect(
      effRow.querySelector('[data-digest-efficiency-stat="first-pass-rate"]'),
    ).toHaveTextContent("50%");
    expect(effRow.querySelector('[data-digest-efficiency-stat="avg-rounds"]')).toHaveTextContent(
      "2.0",
    );
    expect(effRow.querySelector('[data-digest-high-rework-item="i-2"]')).toHaveTextContent(
      "AGEN-72",
    );
    expect(effRow.querySelector('[data-digest-high-rework-item="i-2"]')).toHaveTextContent(
      "R3/10",
    );
    const reworkLink = effRow.querySelector(
      '[data-digest-high-rework-item="i-2"] a',
    ) as HTMLAnchorElement | null;
    expect(reworkLink).toHaveAttribute("href", "/acme/issues/AGEN-72");
    expect(effRow).not.toHaveTextContent("AGEN-73");

    // Switching to 7d brings AGEN-73 (R5/10) to the top of high rework items.
    fireEvent.click(screen.getByTestId("relay-digest-window-7d"));
    const items7d = Array.from(effRow.querySelectorAll("[data-digest-high-rework-item]"));
    expect(items7d.map((el) => el.getAttribute("data-digest-high-rework-item"))).toEqual([
      "i-3",
      "i-2",
    ]);

    // Switching to 12h leaves only AGEN-71 (round 1): 100% first-pass, avg 1.0, avg cost $2.00, no high rework.
    fireEvent.click(screen.getByTestId("relay-digest-window-12h"));
    expect(effRow.querySelector('[data-digest-efficiency-stat="avg-cost"]')).toHaveTextContent(
      "$2.00",
    );
    expect(
      effRow.querySelector('[data-digest-efficiency-stat="first-pass-rate"]'),
    ).toHaveTextContent("100%");
    expect(effRow.querySelector('[data-digest-efficiency-stat="avg-rounds"]')).toHaveTextContent(
      "1.0",
    );
    expect(effRow.querySelectorAll("[data-digest-high-rework-item]")).toHaveLength(0);
  });

  it("copies concise brief to clipboard with success, failure, and Chinese localization", async () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-1",
        issue_id: "i-1",
        issue_identifier: "AGEN-80",
        issue_title: "Ship concise brief",
        stage: "approved",
        round: 1,
        updated_at: "2026-12-25T01:00:00Z",
        delivery: makeDelivery({ commit_sha: "fedcba987654321" }),
      }),
    ];

    const { unmount } = renderPanel(
      <RelayDigestPanel relays={relays} metrics={makeMetrics()} />,
    );

    const briefBtn = screen.getByTestId("relay-digest-copy-brief");
    expect(briefBtn).toHaveTextContent("Copy Brief");

    await act(async () => {
      fireEvent.click(briefBtn);
    });
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const enCopied = writeText.mock.calls[0]?.[0] as string;
    expect(enCopied).toContain("8+2 Relay Brief (Last 24h");
    expect(enCopied).toContain("AGEN-80");
    expect(enCopied).toContain("fedcba9");
    expect(enCopied.split("\n").length).toBeGreaterThanOrEqual(5);
    expect(enCopied.split("\n").length).toBeLessThanOrEqual(8);
    expect(toast.success).toHaveBeenCalledWith("Brief copied to clipboard");
    unmount();

    // Chinese locale & clipboard failure path.
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    localeState.locale = "zh-Hans";
    writeText.mockReset().mockResolvedValueOnce(undefined);

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);
    const zhBriefBtn = screen.getByTestId("relay-digest-copy-brief");
    expect(zhBriefBtn).toHaveTextContent("复制简版通知");
    expect(screen.getByTestId("relay-digest-efficiency")).toHaveTextContent("单均费用");
    expect(screen.getByTestId("relay-digest-efficiency")).toHaveTextContent("一次通过率");
    expect(screen.getByTestId("relay-digest-efficiency")).toHaveTextContent("平均通过轮次");

    await act(async () => {
      fireEvent.click(zhBriefBtn);
    });
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith("已复制简版通知");
    });
    const zhCopied = writeText.mock.calls[0]?.[0] as string;
    expect(zhCopied).toContain("8+2 接力简报（近 24 小时");
    expect(zhCopied).toContain("AGEN-80");

    writeText.mockRejectedValueOnce(new Error("Clipboard denied"));
    await act(async () => {
      fireEvent.click(zhBriefBtn);
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("复制简版通知失败");
    });
    consoleErrorSpy.mockRestore();
  });

  it("mounts relay-board-cleanup-bar with full unfiltered relays list", () => {
    const relays: WorkspaceRelaySummary[] = [
      makeRelay({
        id: "r-old-delivered",
        issue_id: "i-old-delivered",
        issue_identifier: "AGEN-90",
        issue_title: "Old delivered open item",
        issue_status: "in_review",
        stage: "approved",
        updated_at: "2026-12-10T00:00:00Z",
        delivery: makeDelivery({ status: "delivered" }),
      }),
      makeRelay({
        id: "r-recent-pending",
        issue_id: "i-recent-pending",
        issue_identifier: "AGEN-91",
        issue_title: "Recent pending item",
        issue_status: "in_review",
        stage: "approved",
        updated_at: "2026-12-25T01:00:00Z",
        delivery: makeDelivery({ status: "pending_review" }),
      }),
    ];

    renderPanel(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

    const cleanupBar = screen.getByTestId("relay-board-cleanup-bar");
    expect(cleanupBar).toBeInTheDocument();
    expect(screen.getByTestId("relay-board-cleanup-trigger")).toBeInTheDocument();
    expect(screen.getByTestId("relay-board-cleanup-status")).toHaveTextContent(
      "1 delivered open",
    );
  });

  it("falls back to execCommand copy in non-HTTPS environments without navigator.clipboard", async () => {
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;
    const execCommandMock = vi.fn(() => true);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommandMock,
    });

    try {
      renderPanel(<RelayDigestPanel relays={[]} metrics={null} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId("relay-digest-copy-brief"));
      });
      await waitFor(() => {
        expect(execCommandMock).toHaveBeenCalledWith("copy");
      });
      expect(toast.success).toHaveBeenCalledWith("Brief copied to clipboard");

      await act(async () => {
        fireEvent.click(screen.getByTestId("relay-digest-copy-btn"));
      });
      await waitFor(() => {
        expect(toast.success).toHaveBeenCalledWith("Digest copied as Markdown");
      });

      fireEvent.click(screen.getByTestId("relay-release-notes-toggle"));
      await act(async () => {
        fireEvent.click(screen.getByTestId("relay-release-notes-copy-btn"));
      });
      await waitFor(() => {
        expect(toast.success).toHaveBeenCalledWith("Changelog copied as Markdown");
      });
      expect(execCommandMock).toHaveBeenCalledTimes(3);
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: originalExecCommand,
      });
    }
  });

  it("fetches matching windowed metrics for 24h and 12h when wsId is provided and computes avg cost from window ticks", async () => {
    vi.setSystemTime(new Date("2026-12-25T02:00:45.789Z"));
    const metrics24h = makeMetrics({
      total_input_tokens: 12_000,
      total_output_tokens: 8_000,
      total_cost_usd_ticks: 40_000_000_000,
    });
    const metrics12h = makeMetrics({
      total_input_tokens: 5_000,
      total_output_tokens: 3_000,
      total_cost_usd_ticks: 15_000_000_000,
    });
    const allTimeMetrics = makeMetrics({
      total_input_tokens: 90_000,
      total_output_tokens: 10_000,
      total_cost_usd_ticks: 100_000_000_000,
    });

    getWorkspaceRelayMetricsMock.mockReset().mockImplementation(async (_wsId, options) => {
      if (options?.since === "2026-12-24T02:00:00.000Z") return metrics24h;
      if (options?.since === "2026-12-24T14:00:00.000Z") return metrics12h;
      throw new Error(`unexpected since: ${options?.since}`);
    });

    try {
      const relays: WorkspaceRelaySummary[] = [
        makeRelay({
          id: "r-win-1",
          issue_id: "i-win-1",
          issue_identifier: "AGEN-101",
          issue_title: "Recent approved",
          stage: "approved",
          round: 1,
          updated_at: "2026-12-25T00:00:00Z",
        }),
        makeRelay({
          id: "r-win-2",
          issue_id: "i-win-2",
          issue_identifier: "AGEN-102",
          issue_title: "Earlier 24h approved",
          stage: "approved",
          round: 2,
          updated_at: "2026-12-24T10:00:00Z",
        }),
      ];

      renderPanel(
        <RelayDigestPanel wsId="ws-1" relays={relays} metrics={allTimeMetrics} />,
      );

      await waitFor(() => {
        expect(document.querySelector('[data-digest-stat="cost-tokens"]')).toHaveTextContent(
          "$4.00 / 20.0K",
        );
      });
      expect(getWorkspaceRelayMetricsMock).toHaveBeenCalledWith("ws-1", {
        since: "2026-12-24T02:00:00.000Z",
      });
      expect(document.querySelector('[data-digest-stat="cost-tokens"]')).not.toHaveTextContent(
        "Workspace total",
      );
      const avgCostEl = document.querySelector('[data-digest-efficiency-stat="avg-cost"]');
      expect(avgCostEl).toHaveTextContent("$2.00");
      expect(avgCostEl).not.toHaveTextContent("workspace total");

      // Switch to 12h: only AGEN-101 is approved; avg cost uses 12h window ticks / 1.
      fireEvent.click(screen.getByTestId("relay-digest-window-12h"));
      await waitFor(() => {
        expect(document.querySelector('[data-digest-stat="cost-tokens"]')).toHaveTextContent(
          "$1.50 / 8.0K",
        );
      });
      expect(getWorkspaceRelayMetricsMock).toHaveBeenCalledWith("ws-1", {
        since: "2026-12-24T14:00:00.000Z",
      });
      expect(document.querySelector('[data-digest-efficiency-stat="avg-cost"]')).toHaveTextContent(
        "$1.50",
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId("relay-digest-copy-btn"));
      });
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      expect(writeText.mock.calls[0]?.[0]).toContain("$1.50 / 8.0K");
      expect(writeText.mock.calls[0]?.[0]).not.toContain("workspace total");

      await act(async () => {
        fireEvent.click(screen.getByTestId("relay-digest-copy-brief"));
      });
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(2);
      });
      expect(writeText.mock.calls[1]?.[0]).toContain("Cost: $1.50 / 8.0K (avg $1.50/approved)");
      expect(writeText.mock.calls[1]?.[0]).not.toContain("workspace total");

      // Switching to all reuses the parent metrics prop without another network call.
      const callsBeforeAll = getWorkspaceRelayMetricsMock.mock.calls.length;
      fireEvent.click(screen.getByTestId("relay-digest-window-all"));
      expect(document.querySelector('[data-digest-stat="cost-tokens"]')).toHaveTextContent(
        "$10.00 / 100.0K",
      );
      expect(document.querySelector('[data-digest-efficiency-stat="avg-cost"]')).toHaveTextContent(
        "$5.00",
      );
      expect(getWorkspaceRelayMetricsMock).toHaveBeenCalledTimes(callsBeforeAll);
    } finally {
      getWorkspaceRelayMetricsMock.mockReset();
    }
  });
});

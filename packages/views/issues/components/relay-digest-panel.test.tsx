import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  buildRelayDigestMarkdown,
  computeRelayDigest,
  filterRelaysByWindow,
  formatDigestCostUsd,
  formatDigestTokens,
  RelayDigestPanel,
} from "./relay-digest-panel";

const localeState = vi.hoisted(() => ({ locale: "en" }));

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

    render(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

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

    render(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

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

    render(<RelayDigestPanel relays={[]} metrics={null} />);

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

    render(<RelayDigestPanel relays={relays} metrics={makeMetrics()} />);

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

  it("shows localized Chinese labels and error toast when release notes copy fails", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    localeState.locale = "zh-Hans";
    writeText.mockRejectedValueOnce(new Error("Clipboard blocked"));

    render(<RelayDigestPanel relays={[]} metrics={null} />);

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
});

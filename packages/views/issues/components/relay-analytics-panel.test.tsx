import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRelayAnalytics } from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { RelayAnalyticsPanel } from "./relay-analytics-panel";

const analyticsHookState = vi.hoisted(() => ({
  analytics: undefined as WorkspaceRelayAnalytics | undefined,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));

vi.mock("@multica/core/paths", () => ({
  issueRouteRef: (issue: { id: string; identifier?: string | null }) =>
    issue.identifier || issue.id,
  useWorkspacePaths: () => ({ issueDetail: (id: string) => `/acme/issues/${id}` }),
}));

vi.mock("../hooks/use-workspace-relays", () => ({
  useWorkspaceRelayAnalytics: () => analyticsHookState,
}));

vi.mock("./relay-prompt-ab-card", () => ({
  RelayPromptAbCard: ({ wsId }: { wsId: string }) => (
    <div data-testid="relay-prompt-ab-card-stub" data-ws-id={wsId} />
  ),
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
  };
});

vi.mock("../../navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../navigation")>()),
  AppLink: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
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

function wrap(children: ReactNode) {
  return <NavigationProvider value={navigation}>{children}</NavigationProvider>;
}

function emptyAnalytics(): WorkspaceRelayAnalytics {
  return {
    first_pass_rate: 0,
    avg_rounds_approved: 0,
    multi_round_runs: 0,
    failed_runs: 0,
    b2_blocked_runs: 0,
    revision_breakdown: {
      item_a_count: 0,
      b1_count: 0,
      b2_count: 0,
      full_test_fail_count: 0,
    },
    rework_hotspots: [],
    daily_trend: [
      { date: "2026-12-12", approved_count: 0, first_pass_count: 0, failed_count: 0 },
      { date: "2026-12-13", approved_count: 0, first_pass_count: 0, failed_count: 0 },
    ],
  };
}

beforeEach(() => {
  analyticsHookState.analytics = undefined;
  analyticsHookState.isLoading = false;
  analyticsHookState.isError = false;
  analyticsHookState.refetch.mockClear();
});

describe("RelayAnalyticsPanel", () => {
  it("renders a loading state while fetching analytics", () => {
    analyticsHookState.isLoading = true;
    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-prompt-ab-card-stub")).not.toBeInTheDocument();
  });

  it("renders an error state and retries on click", () => {
    analyticsHookState.isError = true;
    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-error")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-prompt-ab-card-stub")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relay-analytics-retry"));
    expect(analyticsHookState.refetch).toHaveBeenCalledTimes(1);
  });

  it("renders an empty state when the workspace has no relay data", () => {
    analyticsHookState.analytics = emptyAnalytics();
    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-prompt-ab-card-stub")).not.toBeInTheDocument();
  });

  it("renders summary KPIs, attribution bars, daily trend, and clickable hotspots", () => {
    analyticsHookState.analytics = {
      first_pass_rate: 0.6667,
      avg_rounds_approved: 2.33,
      multi_round_runs: 4,
      failed_runs: 1,
      b2_blocked_runs: 2,
      revision_breakdown: {
        item_a_count: 5,
        b1_count: 3,
        b2_count: 1,
        full_test_fail_count: 1,
      },
      rework_hotspots: [
        {
          issue_id: "issue-hotspot-1",
          identifier: "AGEN-42",
          title: "Fix flaky scheduler",
          stage: "failed",
          round: 6,
          b1_count: 2,
          b2_count: 1,
        },
        {
          issue_id: "issue-hotspot-2",
          identifier: "AGEN-43",
          title: "Tighten relay parser",
          stage: "b2_blocked",
          round: 3,
          b1_count: 1,
          b2_count: 2,
        },
      ],
      daily_trend: [
        { date: "2026-12-23", approved_count: 2, first_pass_count: 1, failed_count: 1 },
        { date: "2026-12-24", approved_count: 3, first_pass_count: 3, failed_count: 0 },
      ],
    };

    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));

    expect(screen.getByTestId("relay-analytics-panel")).toBeInTheDocument();
    expect(screen.getByTestId("relay-prompt-ab-card-stub")).toHaveAttribute("data-ws-id", "ws-1");
    expect(document.querySelector('[data-analytics-stat="first-pass-rate"]')).toHaveTextContent(
      "67%",
    );
    expect(document.querySelector('[data-analytics-stat="avg-rounds"]')).toHaveTextContent(
      "2.3",
    );
    expect(document.querySelector('[data-analytics-stat="multi-round"]')).toHaveTextContent("4");
    expect(document.querySelector('[data-analytics-stat="failed"]')).toHaveTextContent("1");
    expect(document.querySelector('[data-analytics-stat="b2-blocked"]')).toHaveTextContent("2");

    const breakdown = screen.getByTestId("relay-analytics-breakdown");
    expect(breakdown).toHaveTextContent("10 total");
    expect(breakdown).toHaveTextContent("5 (50%)");
    expect(breakdown).toHaveTextContent("3 (30%)");
    expect(screen.getByTestId("relay-analytics-breakdown-bar-item_a")).toHaveStyle({
      width: "50%",
    });
    expect(screen.getByTestId("relay-analytics-breakdown-bar-b1")).toHaveStyle({
      width: "30%",
    });
    expect(screen.getByTestId("relay-analytics-breakdown-bar-b2")).toHaveStyle({
      width: "10%",
    });
    expect(screen.getByTestId("relay-analytics-breakdown-bar-full_test_fail")).toHaveStyle({
      width: "10%",
    });

    const trendBar = screen.getByTestId("relay-analytics-trend-bar-2026-12-23");
    expect(trendBar).toHaveAttribute(
      "aria-label",
      "2026-12-23: 2 approved (1 first-pass), 1 failed",
    );
    expect(screen.getByTestId("relay-analytics-trend-bar-2026-12-24")).toBeInTheDocument();

    const hotspot = screen.getByTestId("relay-analytics-hotspot-issue-hotspot-1");
    expect(hotspot).toHaveTextContent("AGEN-42");
    expect(hotspot).toHaveTextContent("Fix flaky scheduler");
    expect(hotspot).toHaveTextContent("R6");
    expect(hotspot).toHaveTextContent("B1: 2");
    expect(hotspot).toHaveTextContent("B2: 1");
    const links = hotspot.querySelectorAll("a");
    expect(links[0]).toHaveAttribute("href", "/acme/issues/AGEN-42");
    expect(links[1]).toHaveAttribute("href", "/acme/issues/AGEN-42");
  });

  it("defaults to 14d trend window and switches to 7d with recalculated totals", () => {
    const dailyTrend = Array.from({ length: 14 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, "0");
      return {
        date: `2026-12-${day}`,
        approved_count: idx < 7 ? 2 : 1,
        first_pass_count: idx < 7 ? 1 : 1,
        failed_count: idx < 7 ? 1 : 0,
      };
    });

    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      daily_trend: dailyTrend,
    };

    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));

    const rangeGroup = screen.getByTestId("relay-analytics-trend-range");
    const btn7d = rangeGroup.querySelectorAll("button")[0]!;
    const btn14d = rangeGroup.querySelectorAll("button")[1]!;

    expect(btn14d).toHaveAttribute("aria-pressed", "true");
    expect(btn7d).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelectorAll('[data-testid^="relay-analytics-trend-bar-"]')).toHaveLength(
      14,
    );
    expect(screen.getByTestId("relay-analytics-trend-totals")).toHaveTextContent(
      "Approved 21 · Failed 7",
    );
    expect(screen.getByTestId("relay-analytics-trend")).toHaveTextContent("12-01");
    expect(screen.getByTestId("relay-analytics-trend")).toHaveTextContent("12-14");

    fireEvent.click(btn7d);

    expect(btn7d).toHaveAttribute("aria-pressed", "true");
    expect(btn14d).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelectorAll('[data-testid^="relay-analytics-trend-bar-"]')).toHaveLength(
      7,
    );
    expect(screen.queryByTestId("relay-analytics-trend-bar-2026-12-07")).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-trend-bar-2026-12-08")).toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-trend-bar-2026-12-14")).toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-trend-totals")).toHaveTextContent(
      "Approved 7 · Failed 0",
    );
    expect(screen.getByTestId("relay-analytics-trend")).toHaveTextContent("12-08");
  });

  it("keeps the panel mounted when switching to an all-zero 7d window if older data exists", () => {
    const dailyTrend = Array.from({ length: 14 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, "0");
      return {
        date: `2026-12-${day}`,
        approved_count: idx === 0 ? 1 : 0,
        first_pass_count: idx === 0 ? 1 : 0,
        failed_count: 0,
      };
    });

    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      daily_trend: dailyTrend,
    };

    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    fireEvent.click(screen.getByTestId("relay-analytics-trend-range").querySelectorAll("button")[0]!);

    expect(screen.getByTestId("relay-analytics-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-analytics-empty")).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-trend-totals")).toHaveTextContent(
      "Approved 0 · Failed 0",
    );
  });

  it("filters rework hotspots by All / Open / Approved and shows a filter empty state", () => {
    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      rework_hotspots: [
        {
          issue_id: "h-open",
          identifier: "AGEN-50",
          title: "Unfinished task",
          stage: "coding",
          round: 4,
          b1_count: 1,
          b2_count: 0,
        },
        {
          issue_id: "h-approved",
          identifier: "AGEN-51",
          title: "Shipped task",
          stage: "approved",
          round: 3,
          b1_count: 0,
          b2_count: 0,
        },
      ],
    };

    const { rerender } = render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));

    const filterGroup = screen.getByTestId("relay-analytics-hotspot-filter");
    const [allBtn, openBtn, approvedBtn] = Array.from(filterGroup.querySelectorAll("button"));

    expect(allBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("relay-analytics-hotspot-h-open")).toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-hotspot-h-approved")).toBeInTheDocument();

    fireEvent.click(openBtn!);
    expect(openBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("relay-analytics-hotspot-h-open")).toBeInTheDocument();
    expect(screen.queryByTestId("relay-analytics-hotspot-h-approved")).not.toBeInTheDocument();

    fireEvent.click(approvedBtn!);
    expect(approvedBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("relay-analytics-hotspot-h-open")).not.toBeInTheDocument();
    expect(screen.getByTestId("relay-analytics-hotspot-h-approved")).toBeInTheDocument();

    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      rework_hotspots: [
        {
          issue_id: "h-only-open",
          identifier: "AGEN-52",
          title: "Still open",
          stage: "failed",
          round: 5,
          b1_count: 2,
          b2_count: 1,
        },
      ],
    };
    rerender(wrap(<RelayAnalyticsPanel wsId="ws-1" />));

    expect(screen.getByTestId("relay-analytics-hotspots-filter-empty")).toHaveTextContent(
      "No hotspot issues match this filter",
    );
  });

  it("hides the model efficiency table when missing or empty", () => {
    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      failed_runs: 1,
    };
    const { rerender } = render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-panel")).toBeInTheDocument();
    expect(
      screen.queryByTestId("relay-analytics-model-efficiency"),
    ).not.toBeInTheDocument();

    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      failed_runs: 1,
      model_efficiency: [],
    };
    rerender(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-panel")).toBeInTheDocument();
    expect(
      screen.queryByTestId("relay-analytics-model-efficiency"),
    ).not.toBeInTheDocument();
  });

  it("renders model efficiency rows when it is the only data present and supports header sorting", () => {
    analyticsHookState.analytics = {
      ...emptyAnalytics(),
      model_efficiency: [
        {
          provider: "anthropic",
          model: "claude-sonnet-5",
          role: "coder",
          task_count: 5,
          first_pass_rate: 0.8,
          avg_duration_seconds: 95,
          total_cost_usd_ticks: 25_000_000_000,
          avg_cost_usd_ticks: 5_000_000_000,
        },
        {
          provider: "openai",
          model: "gpt-5.4",
          role: "reviewer",
          task_count: 2,
          first_pass_rate: 0.5,
          avg_duration_seconds: 240,
          total_cost_usd_ticks: 24_000_000_000,
          avg_cost_usd_ticks: 12_000_000_000,
        },
        {
          provider: "google",
          model: "gemini-3-flash",
          role: "lead",
          task_count: 9,
          first_pass_rate: 0,
          avg_duration_seconds: 30,
          total_cost_usd_ticks: 500_000_000,
          avg_cost_usd_ticks: 55_555_555,
        },
      ],
    };

    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));

    const section = screen.getByTestId("relay-analytics-model-efficiency");
    expect(section).toBeInTheDocument();
    expect(screen.queryByTestId("relay-analytics-empty")).not.toBeInTheDocument();
    expect(section).toHaveTextContent("3 rows");

    const rowIds = () =>
      Array.from(section.querySelectorAll("tbody tr")).map((tr) =>
        tr.getAttribute("data-testid"),
      );

    // Default sort: avg_cost_usd_ticks DESC
    const avgCostBtn = screen.getByTestId("relay-analytics-eff-sort-avg_cost_usd_ticks");
    const avgDurationBtn = screen.getByTestId(
      "relay-analytics-eff-sort-avg_duration_seconds",
    );
    const taskCountBtn = screen.getByTestId("relay-analytics-eff-sort-task_count");

    expect(avgCostBtn.closest("th")).toHaveAttribute("aria-sort", "descending");
    expect(avgDurationBtn.closest("th")).toHaveAttribute("aria-sort", "none");
    expect(taskCountBtn.closest("th")).toHaveAttribute("aria-sort", "none");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
    ]);

    const coderRow = screen.getByTestId(
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
    );
    expect(coderRow).toHaveTextContent("anthropic / claude-sonnet-5");
    expect(coderRow).toHaveTextContent("Coder");
    expect(coderRow).toHaveTextContent("5");
    expect(coderRow).toHaveTextContent("80%");
    expect(coderRow).toHaveTextContent("1m 35s");
    expect(coderRow).toHaveTextContent("$2.50");
    expect(coderRow).toHaveTextContent("$0.50");

    const leadRow = screen.getByTestId("relay-analytics-eff-row-google:gemini-3-flash:lead");
    expect(leadRow).toHaveTextContent("$0.0056");
    expect(leadRow).toHaveTextContent("30s");

    // Toggle Avg Cost -> ascending
    fireEvent.click(avgCostBtn);
    expect(avgCostBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
    ]);

    // Switch to Avg Duration -> descending, then toggle -> ascending
    fireEvent.click(avgDurationBtn);
    expect(avgDurationBtn.closest("th")).toHaveAttribute("aria-sort", "descending");
    expect(avgCostBtn.closest("th")).toHaveAttribute("aria-sort", "none");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
    ]);

    fireEvent.click(avgDurationBtn);
    expect(avgDurationBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
    ]);

    // Switch to Tasks -> descending, then toggle -> ascending
    fireEvent.click(taskCountBtn);
    expect(taskCountBtn.closest("th")).toHaveAttribute("aria-sort", "descending");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
    ]);

    fireEvent.click(taskCountBtn);
    expect(taskCountBtn.closest("th")).toHaveAttribute("aria-sort", "ascending");
    expect(rowIds()).toEqual([
      "relay-analytics-eff-row-openai:gpt-5.4:reviewer",
      "relay-analytics-eff-row-anthropic:claude-sonnet-5:coder",
      "relay-analytics-eff-row-google:gemini-3-flash:lead",
    ]);
  });
});

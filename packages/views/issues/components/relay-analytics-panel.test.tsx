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
  });

  it("renders an error state and retries on click", () => {
    analyticsHookState.isError = true;
    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-error")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("relay-analytics-retry"));
    expect(analyticsHookState.refetch).toHaveBeenCalledTimes(1);
  });

  it("renders an empty state when the workspace has no relay data", () => {
    analyticsHookState.analytics = emptyAnalytics();
    render(wrap(<RelayAnalyticsPanel wsId="ws-1" />));
    expect(screen.getByTestId("relay-analytics-empty")).toBeInTheDocument();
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
});

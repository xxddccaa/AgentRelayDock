import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import {
  EMPTY_RUNTIME_FAILOVER_ADVISORY_RESPONSE,
  RuntimeFailoverAdvisoryResponseSchema,
} from "@multica/core/api/schemas";
import { parseWithFallback } from "@multica/core/api/schema";
import { runtimeFailoverAdvisoryOptions } from "@multica/core/runtimes/queries";
import type { RuntimeFailoverAdvisoryResponse } from "@multica/core/runtimes";
import enRuntimes from "../../locales/en/runtimes.json";
import zhHansRuntimes from "../../locales/zh-Hans/runtimes.json";
import { RuntimeFailoverCard } from "./runtime-failover-card";

const TEST_RESOURCES = {
  en: { runtimes: enRuntimes },
  "zh-Hans": { runtimes: zhHansRuntimes },
};
const WS = "ws-test";

function renderCard(
  data: RuntimeFailoverAdvisoryResponse,
  locale: "en" | "zh-Hans" = "en",
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(runtimeFailoverAdvisoryOptions(WS).queryKey, data);

  return render(
    <QueryClientProvider client={qc}>
      <I18nProvider locale={locale} resources={TEST_RESOURCES}>
        <RuntimeFailoverCard workspaceId={WS} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe("RuntimeFailoverCard", () => {
  it("renders nothing when there are no visible runtimes and no advisories", () => {
    const { container } = renderCard(EMPTY_RUNTIME_FAILOVER_ADVISORY_RESPONSE);
    expect(container.firstChild).toBeNull();
  });

  it("shows green healthy status when all visible runtimes are online", () => {
    renderCard({
      threshold: 3,
      total_runtimes: 2,
      online_runtimes: 2,
      offline_runtimes: 0,
      affected_runtimes: 0,
      advisories: [],
    });

    expect(
      screen.getByRole("region", { name: "Failover & disaster recovery" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("All online · No failover alerts"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "2 of 2 visible runtimes online with consecutive failures below 3.",
      ),
    ).toBeInTheDocument();
  });

  it("renders healthy copy in zh-Hans", () => {
    renderCard(
      {
        threshold: 3,
        total_runtimes: 3,
        online_runtimes: 3,
        offline_runtimes: 0,
        affected_runtimes: 0,
        advisories: [],
      },
      "zh-Hans",
    );

    expect(
      screen.getByRole("region", { name: "故障切换与容灾建议" }),
    ).toBeInTheDocument();
    expect(screen.getByText("全部在线无容灾告警")).toBeInTheDocument();
  });

  it("highlights offline and consecutive-failure runtimes with recommended backups", () => {
    renderCard({
      threshold: 3,
      total_runtimes: 4,
      online_runtimes: 3,
      offline_runtimes: 1,
      affected_runtimes: 2,
      advisories: [
        {
          runtime_id: "rt-off",
          runtime_name: "Claude Primary",
          provider: "claude",
          status: "offline",
          reason: "runtime_offline",
          consecutive_failures: 0,
          threshold: 3,
          recommended: {
            id: "rt-backup",
            name: "Claude Backup",
            provider: "claude",
            same_provider: true,
          },
          candidates: [
            {
              id: "rt-backup",
              name: "Claude Backup",
              provider: "claude",
              same_provider: true,
            },
          ],
        },
        {
          runtime_id: "rt-flaky",
          runtime_name: "Codex Runner",
          provider: "codex",
          status: "online",
          reason: "consecutive_failures",
          consecutive_failures: 4,
          threshold: 3,
          recommended: {
            id: "rt-backup",
            name: "Claude Backup",
            provider: "claude",
            same_provider: false,
          },
          candidates: [
            {
              id: "rt-backup",
              name: "Claude Backup",
              provider: "claude",
              same_provider: false,
            },
          ],
        },
      ],
    });

    expect(screen.getByText("2 alerts")).toBeInTheDocument();
    expect(screen.getByText("Claude Primary")).toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();
    expect(screen.getByText("Same provider")).toBeInTheDocument();
    expect(screen.getByText("Codex Runner")).toBeInTheDocument();
    expect(screen.getByText("4 consecutive failures")).toBeInTheDocument();
    expect(screen.getByText("Cross provider")).toBeInTheDocument();
    expect(screen.getAllByText("Claude Backup")).toHaveLength(2);
    expect(
      screen.getByText(
        "Failover is advisory only — agents are never silently rebound to another machine.",
      ),
    ).toBeInTheDocument();
  });

  it("shows explicit message when no healthy backup runtime exists", () => {
    renderCard({
      threshold: 3,
      total_runtimes: 1,
      online_runtimes: 0,
      offline_runtimes: 1,
      affected_runtimes: 1,
      advisories: [
        {
          runtime_id: "rt-only",
          runtime_name: "Solo Host",
          provider: "claude",
          status: "offline",
          reason: "runtime_offline",
          consecutive_failures: 0,
          threshold: 3,
          recommended: null,
          candidates: [],
        },
      ],
    });

    expect(screen.getByText("Solo Host")).toBeInTheDocument();
    expect(
      screen.getByText("No healthy backup runtime available"),
    ).toBeInTheDocument();
  });

  it("falls back safely via parseWithFallback on malformed API payloads", () => {
    const parsed = parseWithFallback(
      { bad: true },
      RuntimeFailoverAdvisoryResponseSchema,
      EMPTY_RUNTIME_FAILOVER_ADVISORY_RESPONSE,
      { endpoint: "GET /api/workspaces/:id/runtimes/failover-advisory" },
    );
    expect(parsed.advisories).toEqual([]);
    expect(parsed.threshold).toBe(3);

    const { container } = renderCard(parsed);
    expect(container.firstChild).toBeNull();
  });
});

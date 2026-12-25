"use client";

import { useState } from "react";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type {
  RelayModelEfficiencyRow,
  RelayStage,
  WorkspaceRelayAnalytics,
} from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Loader2,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useT } from "../../i18n";
import { useWorkspaceRelayAnalytics } from "../hooks/use-workspace-relays";
import { RelayPromptAbCard } from "./relay-prompt-ab-card";

type TrendRange = "7d" | "14d";
type HotspotFilter = "all" | "open" | "approved";
type EfficiencySortKey =
  | "avg_cost_usd_ticks"
  | "avg_duration_seconds"
  | "task_count";
type SortDirection = "asc" | "desc";

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio < 0) return "0%";
  return `${Math.round(Math.min(ratio, 1) * 100)}%`;
}

function formatCostUsd(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return "$0.00";
  const usd = ticks / 1e10;
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) {
    const mins = Math.floor(seconds / 60);
    const secs = Math.round(seconds % 60);
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  return `${(seconds / 3600).toFixed(1)}h`;
}

function roleLabelForLanguage(role: string, isZh: boolean): string {
  switch (role) {
    case "coder":
      return isZh ? "开发" : "Coder";
    case "reviewer":
      return isZh ? "评审" : "Reviewer";
    case "lead":
      return isZh ? "队长" : "Lead";
    case "other":
      return isZh ? "其他" : "Other";
    default:
      return role;
  }
}

function sortModelEfficiency(
  rows: RelayModelEfficiencyRow[],
  key: EfficiencySortKey,
  dir: SortDirection,
): RelayModelEfficiencyRow[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const diff = a[key] - b[key];
    if (diff !== 0) return diff * factor;
    if (a.total_cost_usd_ticks !== b.total_cost_usd_ticks) {
      return b.total_cost_usd_ticks - a.total_cost_usd_ticks;
    }
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    if (a.model !== b.model) return a.model.localeCompare(b.model);
    return a.role.localeCompare(b.role);
  });
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  return `${parts[1]}-${parts[2]}`;
}

function stageBadgeClass(stage: RelayStage | string): string {
  if (stage === "failed" || stage === "b2_blocked") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (stage === "approved") {
    return "border-success/40 bg-success/10 text-success";
  }
  if (stage === "paused") {
    return "border-warning/40 bg-warning/10 text-warning";
  }
  return "border-border bg-muted/40 text-muted-foreground";
}

function hasAnyAnalyticsData(analytics: WorkspaceRelayAnalytics): boolean {
  const b = analytics.revision_breakdown;
  const breakdownTotal = b.item_a_count + b.b1_count + b.b2_count + b.full_test_fail_count;
  const trendTotal = analytics.daily_trend.reduce(
    (sum, point) => sum + point.approved_count + point.failed_count,
    0,
  );
  return (
    analytics.first_pass_rate > 0 ||
    analytics.avg_rounds_approved > 0 ||
    analytics.multi_round_runs > 0 ||
    analytics.failed_runs > 0 ||
    analytics.b2_blocked_runs > 0 ||
    breakdownTotal > 0 ||
    analytics.rework_hotspots.length > 0 ||
    trendTotal > 0 ||
    (analytics.model_efficiency?.length ?? 0) > 0
  );
}

/**
 * Pure CSS quality review & failure attribution view inside the relay overview
 * dialog. Displays KPI ratios, `[A]`/`[B1]`/`[B2]`/full-test-fail bars, a
 * 14-day UTC outcome trend, and clickable Top 10 rework hotspot issues.
 */
export function RelayAnalyticsPanel({ wsId }: { wsId: string }) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const paths = useWorkspacePaths();
  const { analytics, isLoading, isError, refetch } = useWorkspaceRelayAnalytics(wsId);
  const [trendRange, setTrendRange] = useState<TrendRange>("14d");
  const [hotspotFilter, setHotspotFilter] = useState<HotspotFilter>("all");
  const [efficiencySort, setEfficiencySort] = useState<{
    key: EfficiencySortKey;
    dir: SortDirection;
  }>({ key: "avg_cost_usd_ticks", dir: "desc" });

  const handleEfficiencySort = (key: EfficiencySortKey) => {
    setEfficiencySort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "desc" ? "asc" : "desc" }
        : { key, dir: "desc" },
    );
  };

  const stageLabel = (stage: RelayStage | string): string => {
    switch (stage) {
      case "coding":
        return t(($) => $.relay.stages.coding);
      case "reviewing":
        return t(($) => $.relay.stages.reviewing);
      case "b1_pending":
        return t(($) => $.relay.stages.b1_pending);
      case "b2_blocked":
        return t(($) => $.relay.stages.b2_blocked);
      case "full_testing":
        return t(($) => $.relay.stages.full_testing);
      case "approved":
        return t(($) => $.relay.stages.approved);
      case "paused":
        return t(($) => $.relay.stages.paused);
      case "failed":
        return t(($) => $.relay.stages.failed);
      case "queued_dependency":
        return t(($) => $.relay.stages.queued_dependency);
      default:
        return stage;
    }
  };

  if (isLoading && !analytics) {
    return (
      <div
        className="flex items-center justify-center gap-2 rounded-md border bg-background/60 px-4 py-10 text-caption text-muted-foreground"
        data-testid="relay-analytics-loading"
      >
        <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
        <span>{t(($) => $.relay.overview.analytics.loading)}</span>
      </div>
    );
  }

  if (isError && !analytics) {
    return (
      <div
        className="flex flex-col items-center justify-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-4 py-8 text-center"
        data-testid="relay-analytics-error"
      >
        <p className="flex items-center gap-1.5 text-body text-destructive">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          <span>{t(($) => $.relay.overview.analytics.load_failed)}</span>
        </p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="relay-analytics-retry"
          onClick={() => refetch()}
        >
          {t(($) => $.relay.overview.analytics.retry)}
        </Button>
      </div>
    );
  }

  if (!analytics || !hasAnyAnalyticsData(analytics)) {
    return (
      <div
        className="flex flex-col items-center justify-center gap-1.5 rounded-md border bg-background/60 px-4 py-10 text-center text-caption text-muted-foreground"
        data-testid="relay-analytics-empty"
      >
        <BarChart3 className="size-5 shrink-0 opacity-60" aria-hidden />
        <p>{t(($) => $.relay.overview.analytics.empty)}</p>
      </div>
    );
  }

  const breakdownItems = [
    {
      key: "item_a",
      label: t(($) => $.relay.overview.analytics.breakdown.item_a),
      count: analytics.revision_breakdown.item_a_count,
      barClass: "bg-info",
      textClass: "text-info",
    },
    {
      key: "b1",
      label: t(($) => $.relay.overview.analytics.breakdown.b1),
      count: analytics.revision_breakdown.b1_count,
      barClass: "bg-warning",
      textClass: "text-warning",
    },
    {
      key: "b2",
      label: t(($) => $.relay.overview.analytics.breakdown.b2),
      count: analytics.revision_breakdown.b2_count,
      barClass: "bg-destructive",
      textClass: "text-destructive",
    },
    {
      key: "full_test_fail",
      label: t(($) => $.relay.overview.analytics.breakdown.full_test_fail),
      count: analytics.revision_breakdown.full_test_fail_count,
      barClass: "bg-primary",
      textClass: "text-primary",
    },
  ];
  const breakdownTotal = breakdownItems.reduce((sum, item) => sum + item.count, 0);

  const visibleTrend =
    trendRange === "7d" ? analytics.daily_trend.slice(-7) : analytics.daily_trend.slice(-14);
  const trendMax = Math.max(
    1,
    ...visibleTrend.map((point) => point.approved_count + point.failed_count),
  );
  const trendApprovedTotal = visibleTrend.reduce((sum, point) => sum + point.approved_count, 0);
  const trendFailedTotal = visibleTrend.reduce((sum, point) => sum + point.failed_count, 0);
  const trendFirstDate = visibleTrend[0]?.date;
  const trendLastDate = visibleTrend[visibleTrend.length - 1]?.date;

  const visibleHotspots =
    hotspotFilter === "all"
      ? analytics.rework_hotspots
      : hotspotFilter === "approved"
        ? analytics.rework_hotspots.filter((item) => item.stage === "approved")
        : analytics.rework_hotspots.filter((item) => item.stage !== "approved");

  const modelEfficiencyRows = sortModelEfficiency(
    analytics.model_efficiency ?? [],
    efficiencySort.key,
    efficiencySort.dir,
  );
  const efficiencyTitle = isZh
    ? "模型 × 角色效能对比"
    : "Model × Role efficiency";
  const colModelLabel = isZh ? "模型" : "Provider / Model";
  const colRoleLabel = isZh ? "角色" : "Role";
  const colTasksLabel = isZh ? "任务数" : "Tasks";
  const colFirstPassLabel = isZh ? "一次通过率" : "First-pass";
  const colAvgDurationLabel = isZh ? "平均耗时" : "Avg duration";
  const colTotalCostLabel = isZh ? "总费用" : "Total cost";
  const colAvgCostLabel = isZh ? "单均费用" : "Avg cost";
  const ariaSortFor = (key: EfficiencySortKey): "ascending" | "descending" | "none" =>
    efficiencySort.key === key
      ? efficiencySort.dir === "asc"
        ? "ascending"
        : "descending"
      : "none";
  const renderSortIcon = (key: EfficiencySortKey) => {
    if (efficiencySort.key !== key) {
      return <ArrowUpDown className="size-3 shrink-0 opacity-50" aria-hidden />;
    }
    return efficiencySort.dir === "asc" ? (
      <ArrowUp className="size-3 shrink-0" aria-hidden />
    ) : (
      <ArrowDown className="size-3 shrink-0" aria-hidden />
    );
  };
  const efficiencyRowCountLabel = isZh
    ? `${modelEfficiencyRows.length} 组`
    : `${modelEfficiencyRows.length} rows`;

  const summaryTiles = [
    {
      key: "first-pass-rate",
      label: t(($) => $.relay.overview.analytics.summary.first_pass_rate),
      value: formatPercent(analytics.first_pass_rate),
      valueClass: "text-success",
    },
    {
      key: "avg-rounds",
      label: t(($) => $.relay.overview.analytics.summary.avg_rounds),
      value:
        analytics.avg_rounds_approved > 0
          ? analytics.avg_rounds_approved.toFixed(1)
          : "—",
      valueClass: "",
    },
    {
      key: "multi-round",
      label: t(($) => $.relay.overview.analytics.summary.multi_round),
      value: String(analytics.multi_round_runs),
      valueClass: analytics.multi_round_runs > 0 ? "text-warning" : "",
    },
    {
      key: "failed",
      label: t(($) => $.relay.overview.analytics.summary.failed),
      value: String(analytics.failed_runs),
      valueClass: analytics.failed_runs > 0 ? "text-destructive" : "",
    },
    {
      key: "b2-blocked",
      label: t(($) => $.relay.overview.analytics.summary.b2_blocked),
      value: String(analytics.b2_blocked_runs),
      valueClass: analytics.b2_blocked_runs > 0 ? "text-destructive" : "",
    },
  ];

  return (
    <div className="min-w-0 space-y-4" data-testid="relay-analytics-panel">
      <section
        className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-5"
        data-testid="relay-analytics-summary"
      >
        {summaryTiles.map((tile) => (
          <div
            key={tile.key}
            className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
            data-analytics-stat={tile.key}
          >
            <p className="truncate text-caption text-muted-foreground">{tile.label}</p>
            <p className={`truncate text-body font-semibold tabular-nums ${tile.valueClass}`}>
              {tile.value}
            </p>
          </div>
        ))}
      </section>

      <section
        className="min-w-0 space-y-2.5 rounded-md border bg-background/60 p-3"
        data-testid="relay-analytics-breakdown"
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <h3 className="text-label font-medium">
            {t(($) => $.relay.overview.analytics.breakdown.title)}
          </h3>
          <span className="shrink-0 font-mono text-caption text-muted-foreground tabular-nums">
            {t(($) => $.relay.overview.analytics.breakdown.total, {
              count: breakdownTotal,
            })}
          </span>
        </div>

        <div className="min-w-0 space-y-2">
          {breakdownItems.map((item) => {
            const widthPct =
              breakdownTotal > 0 ? Math.round((item.count / breakdownTotal) * 100) : 0;
            return (
              <div key={item.key} className="min-w-0 space-y-1">
                <div className="flex min-w-0 items-center justify-between gap-2 text-caption">
                  <span className={`min-w-0 truncate font-medium ${item.textClass}`}>
                    {item.label}
                  </span>
                  <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                    {item.count}
                    {breakdownTotal > 0 ? ` (${widthPct}%)` : ""}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full ${item.barClass}`}
                    style={{ width: `${item.count > 0 ? Math.max(widthPct, 2) : 0}%` }}
                    data-testid={`relay-analytics-breakdown-bar-${item.key}`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section
        className="min-w-0 space-y-2.5 rounded-md border bg-background/60 p-3"
        data-testid="relay-analytics-trend"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="text-label font-medium">
              {t(($) => $.relay.overview.analytics.trend.title)}
            </h3>
            <span
              className="shrink-0 font-mono text-caption text-muted-foreground tabular-nums"
              data-testid="relay-analytics-trend-totals"
            >
              {isZh
                ? `通过 ${trendApprovedTotal} · 失败 ${trendFailedTotal}`
                : `Approved ${trendApprovedTotal} · Failed ${trendFailedTotal}`}
            </span>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-3 text-caption text-muted-foreground">
            <div
              className="inline-flex items-center gap-1 rounded-md border bg-muted/40 p-0.5"
              data-testid="relay-analytics-trend-range"
              role="group"
              aria-label={t(($) => $.relay.overview.analytics.trend.range_label)}
            >
              <Button
                type="button"
                size="xs"
                variant={trendRange === "7d" ? "secondary" : "ghost"}
                aria-pressed={trendRange === "7d"}
                onClick={() => setTrendRange("7d")}
              >
                {isZh ? "近 7 天" : "7d"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant={trendRange === "14d" ? "secondary" : "ghost"}
                aria-pressed={trendRange === "14d"}
                onClick={() => setTrendRange("14d")}
              >
                {isZh ? "近 14 天" : "14d"}
              </Button>
            </div>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-sm bg-success" aria-hidden />
              {t(($) => $.relay.overview.analytics.trend.first_pass)}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-sm bg-success/45" aria-hidden />
              {t(($) => $.relay.overview.analytics.trend.reworked_approved)}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-sm bg-destructive" aria-hidden />
              {t(($) => $.relay.overview.analytics.trend.failed)}
            </span>
          </div>
        </div>

        <div className="flex h-28 items-end gap-1 pt-2">
          {visibleTrend.map((point) => {
            const reworkedApproved = Math.max(
              0,
              point.approved_count - point.first_pass_count,
            );
            const total = point.approved_count + point.failed_count;
            const totalPct = total > 0 ? Math.max(Math.round((total / trendMax) * 100), 8) : 0;
            const firstPassShare = total > 0 ? (point.first_pass_count / total) * 100 : 0;
            const reworkedShare = total > 0 ? (reworkedApproved / total) * 100 : 0;
            const failedShare = total > 0 ? (point.failed_count / total) * 100 : 0;
            const tooltip = t(($) => $.relay.overview.analytics.trend.tooltip, {
              date: point.date,
              approved: point.approved_count,
              firstPass: point.first_pass_count,
              failed: point.failed_count,
            });
            return (
              <div
                key={point.date}
                className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1"
                title={tooltip}
                aria-label={tooltip}
                data-testid={`relay-analytics-trend-bar-${point.date}`}
              >
                <div className="flex h-full w-full items-end">
                  {total > 0 ? (
                    <div
                      className="flex w-full flex-col-reverse overflow-hidden rounded-t-sm"
                      style={{ height: `${totalPct}%` }}
                    >
                      {point.first_pass_count > 0 && (
                        <div
                          className="w-full bg-success"
                          style={{ height: `${firstPassShare}%` }}
                        />
                      )}
                      {reworkedApproved > 0 && (
                        <div
                          className="w-full bg-success/45"
                          style={{ height: `${reworkedShare}%` }}
                        />
                      )}
                      {point.failed_count > 0 && (
                        <div
                          className="w-full bg-destructive"
                          style={{ height: `${failedShare}%` }}
                        />
                      )}
                    </div>
                  ) : (
                    <div className="h-0.5 w-full rounded-full bg-muted" />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {trendFirstDate && trendLastDate && (
          <div className="flex items-center justify-between font-mono text-caption text-muted-foreground tabular-nums">
            <span>{formatShortDate(trendFirstDate)}</span>
            <span>{formatShortDate(trendLastDate)}</span>
          </div>
        )}
      </section>

      {modelEfficiencyRows.length > 0 && (
        <section
          className="min-w-0 space-y-2 rounded-md border bg-background/60 p-3"
          data-testid="relay-analytics-model-efficiency"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h3 className="text-label font-medium">{efficiencyTitle}</h3>
            <span className="shrink-0 font-mono text-caption text-muted-foreground tabular-nums">
              {efficiencyRowCountLabel}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[540px] border-collapse text-left text-caption">
              <thead>
                <tr className="border-b text-muted-foreground">
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    {colModelLabel}
                  </th>
                  <th scope="col" className="py-1.5 pr-3 font-medium">
                    {colRoleLabel}
                  </th>
                  <th
                    scope="col"
                    className="py-1.5 pr-3 text-right font-medium"
                    aria-sort={ariaSortFor("task_count")}
                  >
                    <button
                      type="button"
                      className="inline-flex items-center justify-end gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      data-testid="relay-analytics-eff-sort-task_count"
                      onClick={() => handleEfficiencySort("task_count")}
                    >
                      <span>{colTasksLabel}</span>
                      {renderSortIcon("task_count")}
                    </button>
                  </th>
                  <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                    {colFirstPassLabel}
                  </th>
                  <th
                    scope="col"
                    className="py-1.5 pr-3 text-right font-medium"
                    aria-sort={ariaSortFor("avg_duration_seconds")}
                  >
                    <button
                      type="button"
                      className="inline-flex items-center justify-end gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      data-testid="relay-analytics-eff-sort-avg_duration_seconds"
                      onClick={() => handleEfficiencySort("avg_duration_seconds")}
                    >
                      <span>{colAvgDurationLabel}</span>
                      {renderSortIcon("avg_duration_seconds")}
                    </button>
                  </th>
                  <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                    {colTotalCostLabel}
                  </th>
                  <th
                    scope="col"
                    className="py-1.5 text-right font-medium"
                    aria-sort={ariaSortFor("avg_cost_usd_ticks")}
                  >
                    <button
                      type="button"
                      className="inline-flex items-center justify-end gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      data-testid="relay-analytics-eff-sort-avg_cost_usd_ticks"
                      onClick={() => handleEfficiencySort("avg_cost_usd_ticks")}
                    >
                      <span>{colAvgCostLabel}</span>
                      {renderSortIcon("avg_cost_usd_ticks")}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {modelEfficiencyRows.map((row) => {
                  const rowKey = `${row.provider}:${row.model}:${row.role}`;
                  const displayRole = roleLabelForLanguage(row.role, isZh);
                  const modelText = row.provider
                    ? `${row.provider} / ${row.model}`
                    : row.model;
                  return (
                    <tr
                      key={rowKey}
                      data-testid={`relay-analytics-eff-row-${rowKey}`}
                    >
                      <td className="max-w-[220px] truncate py-1.5 pr-3 font-mono text-foreground">
                        {modelText}
                      </td>
                      <td className="py-1.5 pr-3">
                        <span className="inline-flex rounded-full border border-border bg-muted/40 px-1.5 py-0.5 text-caption text-muted-foreground">
                          {displayRole}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                        {row.task_count}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono text-success tabular-nums">
                        {formatPercent(row.first_pass_rate)}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono tabular-nums text-muted-foreground">
                        {formatDurationSeconds(row.avg_duration_seconds)}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                        {formatCostUsd(row.total_cost_usd_ticks)}
                      </td>
                      <td className="py-1.5 text-right font-mono tabular-nums font-medium">
                        {formatCostUsd(row.avg_cost_usd_ticks)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="min-w-0 space-y-2" data-testid="relay-analytics-hotspots">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h3 className="text-label font-medium">
            {t(($) => $.relay.overview.analytics.hotspots.title)}
          </h3>
          {analytics.rework_hotspots.length > 0 && (
            <div
              className="inline-flex shrink-0 items-center gap-1 rounded-md border bg-muted/40 p-0.5"
              data-testid="relay-analytics-hotspot-filter"
              role="group"
              aria-label={t(($) => $.relay.overview.analytics.hotspots.filter_label)}
            >
              {(
                [
                  { key: "all", label: isZh ? "全部" : "All" },
                  { key: "open", label: isZh ? "未完成" : "Open" },
                  { key: "approved", label: isZh ? "已通过" : "Approved" },
                ] as const
              ).map((option) => (
                <Button
                  key={option.key}
                  type="button"
                  size="xs"
                  variant={hotspotFilter === option.key ? "secondary" : "ghost"}
                  aria-pressed={hotspotFilter === option.key}
                  onClick={() => setHotspotFilter(option.key)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          )}
        </div>
        {analytics.rework_hotspots.length === 0 ? (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.relay.overview.analytics.hotspots.empty)}
          </p>
        ) : visibleHotspots.length === 0 ? (
          <p
            className="rounded-md border bg-background/60 px-3 py-4 text-center text-caption text-muted-foreground"
            data-testid="relay-analytics-hotspots-filter-empty"
          >
            {isZh ? "当前筛选无匹配热点问题单" : "No hotspot issues match this filter"}
          </p>
        ) : (
          <div className="min-w-0 space-y-1.5">
            {visibleHotspots.map((item) => (
              <div
                key={item.issue_id}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-background/60 px-3 py-2 text-caption"
                data-testid={`relay-analytics-hotspot-${item.issue_id}`}
              >
                <AppLink
                  href={paths.issueDetail(
                    issueRouteRef({ id: item.issue_id, identifier: item.identifier }),
                  )}
                  className="shrink-0 font-mono text-muted-foreground hover:text-foreground"
                >
                  {item.identifier}
                </AppLink>
                <AppLink
                  href={paths.issueDetail(
                    issueRouteRef({ id: item.issue_id, identifier: item.identifier }),
                  )}
                  className="min-w-0 flex-1 truncate font-medium hover:underline"
                >
                  {item.title}
                </AppLink>
                <span
                  className={`shrink-0 rounded-full border px-1.5 py-0.5 text-caption ${stageBadgeClass(
                    item.stage,
                  )}`}
                >
                  {stageLabel(item.stage)}
                </span>
                <span className="shrink-0 rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground tabular-nums">
                  {t(($) => $.relay.overview.analytics.hotspots.round_label, {
                    round: item.round,
                  })}
                </span>
                <span className="shrink-0 font-mono text-caption text-warning tabular-nums">
                  {t(($) => $.relay.overview.analytics.hotspots.b1_label, {
                    count: item.b1_count,
                  })}
                </span>
                <span className="shrink-0 font-mono text-caption text-destructive tabular-nums">
                  {t(($) => $.relay.overview.analytics.hotspots.b2_label, {
                    count: item.b2_count,
                  })}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <RelayPromptAbCard wsId={wsId} />
    </div>
  );
}

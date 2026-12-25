"use client";

import { useEffect, useMemo, useState } from "react";
import { useReducedMotion } from "@multica/core/appearance";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type {
  RelayQueueItem,
  RelayStage,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Coins,
  GitBranch,
  Layers,
  ListOrdered,
  Lock,
  RefreshCw,
  Server,
  Shield,
  Zap,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useT, useTimeAgo } from "../../i18n";
import {
  useWorkspaceRelayHealth,
  useWorkspaceRelayMap,
  useWorkspaceRelayMetrics,
  useWorkspaceRelayQueue,
} from "../hooks/use-workspace-relays";

const ACTIVE_STAGES = new Set<RelayStage>([
  "coding",
  "reviewing",
  "b1_pending",
  "full_testing",
]);

const MAX_QUEUE_PREVIEW = 6;
const MAX_RECENT_COMPLETED = 8;
const STOPWATCH_TICK_MS = 1000;
const ELAPSED_WARNING_SECONDS = 600;
const ELAPSED_CRITICAL_SECONDS = 1200;

type MissionWallFilter = "all" | "active" | "b2";
type ElapsedWarningLevel = "warning" | "destructive";

function getElapsedWarningLevel(
  elapsedSeconds: number,
): ElapsedWarningLevel | null {
  if (elapsedSeconds > ELAPSED_CRITICAL_SECONDS) return "destructive";
  if (elapsedSeconds > ELAPSED_WARNING_SECONDS) return "warning";
  return null;
}

function formatLastUpdatedTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getStartedTimestampMs(relay: WorkspaceRelaySummary): number | null {
  return (
    parseTimestampMs(relay.active_task?.started_at) ??
    parseTimestampMs(relay.active_task?.created_at) ??
    parseTimestampMs(relay.updated_at)
  );
}

function getCompletedTimestampMs(relay: WorkspaceRelaySummary): number | null {
  return (
    parseTimestampMs(relay.delivery?.delivered_at) ??
    parseTimestampMs(relay.updated_at)
  );
}

export function formatMissionStopwatch(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return "00:00";
  const rounded = Math.floor(totalSeconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

function formatCostUsd(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return "$0";
  return `$${(ticks / 1e10).toFixed(2)}`;
}

function shortCommitSha(sha: string | null | undefined): string {
  const trimmed = sha?.trim() ?? "";
  return trimmed ? trimmed.slice(0, 7) : "";
}

function stageBadgeClass(stage: RelayStage | string): string {
  switch (stage) {
    case "coding":
      return "border-info/40 bg-info/10 text-info";
    case "reviewing":
      return "border-primary/40 bg-primary/10 text-primary";
    case "b1_pending":
      return "border-warning/40 bg-warning/10 text-warning";
    case "full_testing":
      return "border-brand/40 bg-brand/10 text-brand";
    case "b2_blocked":
    case "failed":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "approved":
      return "border-success/40 bg-success/10 text-success";
    case "paused":
      return "border-warning/40 bg-warning/10 text-warning";
    default:
      return "border-border bg-muted/40 text-muted-foreground";
  }
}

function isB2Relay(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "b2_blocked" || relay.pending_b2_count > 0;
}

function isUpcomingQueueItem(item: RelayQueueItem): boolean {
  return !ACTIVE_STAGES.has(item.stage) && item.stage !== "approved";
}

/**
 * High-density live mission control wall inside the relay overview dialog.
 * Reuses existing TanStack Query caches and WebSocket invalidation hooks with
 * zero additional backend endpoints or client stores.
 */
export function RelayMissionControlWall({ wsId }: { wsId: string }) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const timeAgo = useTimeAgo();
  const paths = useWorkspacePaths();
  const reducedMotion = useReducedMotion();

  const {
    relays,
    b2BlockedCount,
    refetch: refetchRelays,
  } = useWorkspaceRelayMap(wsId);
  const { health, refetch: refetchHealth } = useWorkspaceRelayHealth(wsId);
  const { items: queueItems, refetch: refetchQueue } =
    useWorkspaceRelayQueue(wsId);
  const { metrics } = useWorkspaceRelayMetrics(wsId);

  const [filter, setFilter] = useState<MissionWallFilter>("all");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date>(() => new Date());

  const activeRelays = useMemo(
    () =>
      relays
        .filter((relay) => ACTIVE_STAGES.has(relay.stage))
        .sort((a, b) => {
          const sa = getStartedTimestampMs(a);
          const sb = getStartedTimestampMs(b);
          if (sa !== null && sb !== null && sa !== sb) return sa - sb;
          if (sa !== null && sb === null) return -1;
          if (sa === null && sb !== null) return 1;
          return a.issue_identifier.localeCompare(b.issue_identifier);
        }),
    [relays],
  );

  const b2Relays = useMemo(() => relays.filter(isB2Relay), [relays]);

  const recentCompleted = useMemo(
    () =>
      relays
        .filter((relay) => relay.stage === "approved")
        .sort((a, b) => {
          const ta = getCompletedTimestampMs(a);
          const tb = getCompletedTimestampMs(b);
          if (ta === null && tb === null) return 0;
          if (ta === null) return 1;
          if (tb === null) return -1;
          return tb - ta;
        })
        .slice(0, MAX_RECENT_COMPLETED),
    [relays],
  );

  const upcomingQueue = useMemo(
    () => queueItems.filter(isUpcomingQueueItem).slice(0, MAX_QUEUE_PREVIEW),
    [queueItems],
  );

  const hasActiveRelays = activeRelays.length > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasActiveRelays) return;
    const timer = globalThis.setInterval(() => {
      setNowMs(Date.now());
    }, STOPWATCH_TICK_MS);
    return () => globalThis.clearInterval(timer);
  }, [hasActiveRelays]);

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

  const deliveryStatusLabel = (relay: WorkspaceRelaySummary): string => {
    switch (relay.delivery?.status) {
      case "delivered":
        return t(($) => $.relay.overview.mission.completed.delivered);
      case "pending_review":
        return t(($) => $.relay.overview.mission.completed.pending_review);
      case "dismissed":
        return t(($) => $.relay.overview.mission.completed.dismissed);
      default:
        return t(($) => $.relay.overview.mission.completed.approved);
    }
  };

  const effectiveB2Count = Math.max(
    b2BlockedCount,
    health?.summary.pending_b2_decisions ?? 0,
  );
  const hasB2Alert = effectiveB2Count > 0;

  const queuedCount =
    queueItems.length > 0
      ? queueItems.filter((item) => item.stage === "queued_dependency").length
      : (metrics?.queued_dependency_runs ??
        relays.filter((relay) => relay.stage === "queued_dependency").length);

  const completedCount = metrics
    ? metrics.approved_runs
    : relays.filter((relay) => relay.stage === "approved").length;

  const runtimeRatio = health
    ? `${health.summary.online_runtimes}/${health.summary.total_runtimes}`
    : "—";

  const locks = health?.directory_locks ?? [];
  const totalWaitingLocks = locks.reduce(
    (sum, lock) => sum + lock.waiting_issue_ids.length,
    0,
  );
  const handleRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      await Promise.allSettled([
        refetchRelays(),
        refetchHealth(),
        refetchQueue(),
      ]);
      setLastUpdatedAt(new Date());
    } finally {
      setIsRefreshing(false);
    }
  };

  const showB2Banner = (filter === "all" || filter === "b2") && hasB2Alert;
  const showB2Empty = filter === "b2" && !hasB2Alert;
  const showActiveStations = filter === "all" || filter === "active";
  const showLocksQueue = filter === "all";
  const showRecentCompleted = filter === "all";

  const filterOptions: ReadonlyArray<{
    value: MissionWallFilter;
    label: string;
  }> = [
    { value: "all", label: isZh ? "全部" : "All" },
    { value: "active", label: isZh ? "仅活跃" : "Active" },
    { value: "b2", label: isZh ? "仅待决 B2" : "B2 Alerts" },
  ];

  const livePulseClass = reducedMotion ? "" : "animate-pulse motion-reduce:animate-none";
  const refreshSpinClass =
    isRefreshing && !reducedMotion ? "animate-spin motion-reduce:animate-none" : "";

  return (
    <div
      className="min-w-0 space-y-3"
      data-testid="relay-mission-control-wall"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
          role="group"
          // eslint-disable-next-line no-restricted-syntax -- bilingual inline label; locales/** is locked for this scoped change
          aria-label={isZh ? "视图筛选" : "View filter"}
          data-testid="mission-wall-filter"
        >
          {filterOptions.map((option) => (
            <Button
              key={option.value}
              type="button"
              size="xs"
              variant={filter === option.value ? "default" : "ghost"}
              aria-pressed={filter === option.value}
              data-testid={`mission-wall-filter-${option.value}`}
              onClick={() => setFilter(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            className="font-mono text-micro text-muted-foreground tabular-nums"
            data-testid="mission-wall-last-updated"
          >
            {isZh
              ? `更新于 ${formatLastUpdatedTime(lastUpdatedAt)}`
              : `Updated ${formatLastUpdatedTime(lastUpdatedAt)}`}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isRefreshing}
            data-testid="mission-wall-refresh"
            onClick={() => void handleRefresh()}
          >
            <RefreshCw
              className={`size-3.5 shrink-0 ${refreshSpinClass}`}
              aria-hidden
            />
            {isZh ? "刷新" : "Refresh"}
          </Button>
        </div>
      </div>

      {showB2Banner && (
        <section
          role="alert"
          data-testid="mission-b2-banner"
          className="min-w-0 space-y-2 rounded-md border border-destructive/60 bg-destructive/10 px-3 py-2.5"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-destructive">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            <span className="text-label font-semibold">
              {t(($) => $.relay.overview.mission.b2_banner_title, {
                count: effectiveB2Count,
              })}
            </span>
          </div>
          {b2Relays.length > 0 && (
            <div className="flex min-w-0 flex-wrap gap-1.5">
              {b2Relays.map((relay) => {
                const reason =
                  relay.pending_b2_decision?.title ||
                  relay.blocked_reason ||
                  t(($) => $.relay.overview.mission.b2_banner_empty_reason);
                return (
                  <AppLink
                    key={relay.id}
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: relay.issue_id,
                        identifier: relay.issue_identifier,
                      }),
                    )}
                    data-testid={`mission-b2-link-${relay.issue_id}`}
                    className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded border border-destructive/40 bg-background/80 px-2 py-1 text-caption transition-colors hover:bg-background motion-reduce:transition-none"
                  >
                    <span className="shrink-0 font-mono font-semibold text-destructive">
                      {relay.issue_identifier}
                    </span>
                    <span className="min-w-0 truncate text-foreground">
                      {reason}
                    </span>
                    <ArrowUpRight
                      className="size-3 shrink-0 text-destructive"
                      aria-hidden
                    />
                  </AppLink>
                );
              })}
            </div>
          )}
        </section>
      )}

      {showB2Empty && (
        <section
          data-testid="mission-b2-empty"
          className="flex min-h-32 flex-col items-center justify-center gap-1.5 rounded-md border border-dashed bg-background/40 px-4 py-6 text-center text-caption text-muted-foreground"
        >
          <Shield className="size-5 shrink-0 text-faint-foreground" aria-hidden />
          <p>
            {isZh
              ? "当前没有待决的 B2 红线决策"
              : "No pending B2 redline decisions"}
          </p>
        </section>
      )}

      <section
        className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5"
        data-testid="mission-kpi-strip"
      >
        <div
          className={`min-w-0 space-y-0.5 rounded-md border px-3 py-2 ${
            hasB2Alert
              ? "order-first border-destructive/60 bg-destructive/10 text-destructive"
              : "bg-background/60"
          }`}
          data-mission-kpi="b2-alerts"
          data-alert-active={hasB2Alert ? "true" : "false"}
        >
          <div className="flex items-center gap-1.5 text-caption">
            <Shield
              className={`size-3.5 shrink-0 ${
                hasB2Alert ? "text-destructive" : "text-muted-foreground"
              }`}
              aria-hidden
            />
            <span
              className={`truncate ${
                hasB2Alert ? "font-medium text-destructive" : "text-muted-foreground"
              }`}
            >
              {t(($) => $.relay.overview.mission.kpi.b2_alerts)}
            </span>
          </div>
          <p className="truncate text-title-sm font-semibold tabular-nums">
            {effectiveB2Count}
          </p>
          <p
            className={`truncate text-micro ${
              hasB2Alert ? "text-destructive" : "text-muted-foreground"
            }`}
          >
            {hasB2Alert
              ? t(($) => $.relay.overview.mission.kpi.b2_action_required)
              : t(($) => $.relay.overview.mission.kpi.b2_clear)}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-mission-kpi="runtimes"
        >
          <div className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <Server className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">
              {t(($) => $.relay.overview.mission.kpi.online_runtimes)}
            </span>
          </div>
          <p className="truncate text-title-sm font-semibold tabular-nums">
            {runtimeRatio}
          </p>
          <p className="truncate text-micro text-muted-foreground tabular-nums">
            {health
              ? t(($) => $.relay.overview.mission.kpi.tasks_hint, {
                  count: health.summary.active_tasks,
                })
              : "—"}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-mission-kpi="active"
        >
          <div className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <Zap className="size-3.5 shrink-0 text-info" aria-hidden />
            <span className="truncate">
              {t(($) => $.relay.overview.mission.kpi.active_relays)}
            </span>
          </div>
          <p className="truncate text-title-sm font-semibold tabular-nums text-foreground">
            {activeRelays.length}
          </p>
          <p className="truncate text-micro text-muted-foreground tabular-nums">
            {health
              ? t(($) => $.relay.overview.mission.kpi.tasks_hint, {
                  count: health.summary.active_tasks,
                })
              : "—"}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-mission-kpi="queued"
        >
          <div className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <ListOrdered className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">
              {t(($) => $.relay.overview.mission.kpi.queued)}
            </span>
          </div>
          <p className="truncate text-title-sm font-semibold tabular-nums">
            {queuedCount}
          </p>
          <p className="truncate text-micro text-muted-foreground tabular-nums">
            {totalWaitingLocks > 0
              ? t(($) => $.relay.overview.mission.locks.waiting_count, {
                  count: totalWaitingLocks,
                })
              : "—"}
          </p>
        </div>

        <div
          className="min-w-0 space-y-0.5 rounded-md border bg-background/60 px-3 py-2"
          data-mission-kpi="completed-cost"
        >
          <div className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <Coins className="size-3.5 shrink-0 text-success" aria-hidden />
            <span className="truncate">
              {t(($) => $.relay.overview.mission.kpi.completed_cost)}
            </span>
          </div>
          <p className="truncate text-title-sm font-semibold tabular-nums">
            {metrics ? formatCostUsd(metrics.total_cost_usd_ticks) : "—"}
          </p>
          <p className="truncate text-micro text-muted-foreground tabular-nums">
            {t(($) => $.relay.overview.mission.kpi.completed_value, {
              count: completedCount,
            })}
          </p>
        </div>
      </section>

      {(showActiveStations || showLocksQueue) && (
        <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-3">
          {showActiveStations && (
            <section
              className={`min-w-0 space-y-2 rounded-md border bg-background/60 p-3 ${
                showLocksQueue ? "lg:col-span-2" : "lg:col-span-3"
              }`}
              data-testid="mission-active-stations"
            >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="text-label font-semibold">
                {t(($) => $.relay.overview.mission.active_stations.title)}
              </h3>
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-micro text-muted-foreground tabular-nums">
                {activeRelays.length}
              </span>
            </div>
            {hasActiveRelays && (
              <span
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-success/40 bg-success/10 px-2 py-0.5 text-micro font-medium text-success"
                data-testid="mission-live-indicator"
              >
                <span
                  className={`size-1.5 rounded-full bg-success ${livePulseClass}`}
                  aria-hidden
                />
                {t(($) => $.relay.overview.mission.active_stations.live_badge)}
              </span>
            )}
          </div>

          {activeRelays.length === 0 ? (
            <div
              className="flex min-h-32 flex-col items-center justify-center gap-1.5 rounded-md border border-dashed bg-background/40 px-4 py-6 text-center text-caption text-muted-foreground"
              data-testid="mission-active-empty"
            >
              <Layers className="size-5 shrink-0 text-faint-foreground" aria-hidden />
              <p>{t(($) => $.relay.overview.mission.active_stations.empty)}</p>
            </div>
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
              {activeRelays.map((relay) => {
                const startedMs = getStartedTimestampMs(relay);
                const elapsedSeconds =
                  startedMs !== null ? Math.max(0, (nowMs - startedMs) / 1000) : 0;
                const warningLevel = getElapsedWarningLevel(elapsedSeconds);
                const branch = relay.active_task?.branch_name;
                const issueHref = paths.issueDetail(
                  issueRouteRef({
                    id: relay.issue_id,
                    identifier: relay.issue_identifier,
                  }),
                );
                return (
                  <article
                    key={relay.id}
                    data-testid={`mission-station-${relay.issue_id}`}
                    data-relay-stage={relay.stage}
                    className="flex min-w-0 flex-col justify-between gap-2 rounded-md border bg-card p-2.5 transition-colors hover:border-ring/60 motion-reduce:transition-none"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <AppLink
                          href={issueHref}
                          className="inline-flex min-w-0 items-center gap-1 font-mono text-caption font-semibold text-foreground hover:underline"
                          aria-label={t(
                            ($) => $.relay.overview.mission.active_stations.open_issue,
                            { identifier: relay.issue_identifier },
                          )}
                        >
                          <span
                            className={`size-1.5 shrink-0 rounded-full bg-info ${livePulseClass}`}
                            aria-hidden
                          />
                          <span className="truncate">{relay.issue_identifier}</span>
                        </AppLink>
                        <AppLink
                          href={issueHref}
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          aria-label={t(
                            ($) => $.relay.overview.mission.active_stations.open_issue,
                            { identifier: relay.issue_identifier },
                          )}
                        >
                          <ArrowUpRight className="size-3.5" aria-hidden />
                        </AppLink>
                      </div>

                      <p className="truncate text-label font-medium text-foreground">
                        {relay.issue_title}
                      </p>

                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span
                          className={`shrink-0 rounded-full border px-1.5 py-0.5 text-micro font-medium ${stageBadgeClass(
                            relay.stage,
                          )}`}
                        >
                          {stageLabel(relay.stage)}
                        </span>
                        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-micro text-muted-foreground tabular-nums">
                          {t(($) => $.relay.overview.round_badge, {
                            round: relay.round,
                            total: relay.max_total_rounds,
                          })}
                        </span>
                        {warningLevel && (
                          <span
                            data-testid="mission-wall-elapsed-warning"
                            data-warning-level={warningLevel}
                            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro font-medium tabular-nums ${
                              warningLevel === "destructive"
                                ? "border-destructive/40 bg-destructive/10 text-destructive"
                                : "border-warning/40 bg-warning/10 text-warning"
                            }`}
                          >
                            {warningLevel === "destructive" ? (
                              <AlertTriangle className="size-3 shrink-0" aria-hidden />
                            ) : (
                              <Clock className="size-3 shrink-0" aria-hidden />
                            )}
                            {warningLevel === "destructive"
                              ? isZh
                                ? "超时 >20m"
                                : ">20m"
                              : isZh
                                ? "耗时 >10m"
                                : ">10m"}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex min-w-0 items-center justify-between gap-2 border-t pt-1.5 text-micro text-muted-foreground">
                      <span
                        className="flex min-w-0 items-center gap-1 font-mono"
                        title={branch ?? relay.active_task?.work_dir ?? undefined}
                      >
                        <GitBranch className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">
                          {branch ||
                            t(
                              ($) =>
                                $.relay.overview.mission.active_stations.no_branch,
                            )}
                        </span>
                      </span>
                      <span
                        className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono font-medium text-foreground tabular-nums"
                        data-testid={`mission-timer-${relay.issue_id}`}
                      >
                        <Clock className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                        {formatMissionStopwatch(elapsedSeconds)}
                      </span>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          </section>
          )}

          {showLocksQueue && (
            <aside
              className="flex min-w-0 flex-col gap-3"
              data-testid="mission-locks-queue"
            >
          <section
            className="min-w-0 space-y-2 rounded-md border bg-background/60 p-3"
            data-testid="mission-directory-locks"
          >
            <div className="flex min-w-0 items-center justify-between gap-2">
              <h3 className="flex min-w-0 items-center gap-1.5 text-label font-semibold">
                <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">
                  {t(($) => $.relay.overview.mission.locks.title)}
                </span>
              </h3>
              <span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
                {locks.length}
              </span>
            </div>

            {locks.length === 0 ? (
              <p
                className="text-caption text-muted-foreground"
                data-testid="mission-locks-empty"
              >
                {t(($) => $.relay.overview.mission.locks.empty)}
              </p>
            ) : (
              <div className="space-y-1.5">
                {locks.map((lock) => {
                  const waitingCount = lock.waiting_issue_ids.length;
                  return (
                    <div
                      key={lock.lock_key}
                      data-testid={`mission-lock-${lock.lock_key}`}
                      className="min-w-0 space-y-1 rounded border bg-card px-2 py-1.5 text-caption"
                    >
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span className="min-w-0 truncate font-mono font-medium text-foreground">
                          {lock.label}
                        </span>
                        {waitingCount > 0 && (
                          <span
                            className="shrink-0 rounded-full bg-warning/15 px-1.5 py-0.5 text-micro font-medium text-warning tabular-nums"
                            data-testid={`mission-lock-waiting-${lock.lock_key}`}
                          >
                            {t(($) => $.relay.overview.mission.locks.waiting_count, {
                              count: waitingCount,
                            })}
                          </span>
                        )}
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-micro text-muted-foreground">
                        <span>{t(($) => $.relay.overview.mission.locks.holder_label)}:</span>
                        {lock.holder_issue_id && lock.holder_issue_identifier ? (
                          <AppLink
                            href={paths.issueDetail(
                              issueRouteRef({
                                id: lock.holder_issue_id,
                                identifier: lock.holder_issue_identifier,
                              }),
                            )}
                            className="font-mono font-medium text-foreground hover:underline"
                          >
                            {lock.holder_issue_identifier}
                          </AppLink>
                        ) : lock.restricted ? (
                          <span>
                            {t(($) => $.relay.overview.mission.locks.restricted_holder)}
                          </span>
                        ) : (
                          <span>{t(($) => $.relay.overview.mission.locks.idle)}</span>
                        )}
                        {lock.restricted && (
                          <span className="rounded bg-warning/15 px-1 py-0.5 text-warning">
                            {t(($) => $.relay.overview.mission.locks.restricted)}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section
            className="min-w-0 space-y-2 rounded-md border bg-background/60 p-3"
            data-testid="mission-queue-next"
          >
            <div className="flex min-w-0 items-center justify-between gap-2">
              <h3 className="flex min-w-0 items-center gap-1.5 text-label font-semibold">
                <ListOrdered
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="truncate">
                  {t(($) => $.relay.overview.mission.queue.title)}
                </span>
              </h3>
              <span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
                {upcomingQueue.length}
              </span>
            </div>

            {upcomingQueue.length === 0 ? (
              <p
                className="text-caption text-muted-foreground"
                data-testid="mission-queue-empty"
              >
                {t(($) => $.relay.overview.mission.queue.empty)}
              </p>
            ) : (
              <div className="space-y-1">
                {upcomingQueue.map((item) => (
                  <div
                    key={item.issue_id}
                    data-testid={`mission-queue-item-${item.issue_id}`}
                    className="flex min-w-0 items-center gap-1.5 rounded border bg-card px-2 py-1.5 text-caption"
                  >
                    <span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
                      #{item.position}
                    </span>
                    <AppLink
                      href={paths.issueDetail(
                        issueRouteRef({
                          id: item.issue_id,
                          identifier: item.issue_identifier,
                        }),
                      )}
                      className="min-w-0 flex-1 truncate hover:underline"
                    >
                      <span className="font-mono text-muted-foreground">
                        {item.issue_identifier}
                      </span>{" "}
                      <span className="text-foreground">{item.issue_title}</span>
                    </AppLink>
                    <span
                      className={`shrink-0 rounded-full border px-1.5 py-0.5 text-micro ${stageBadgeClass(
                        item.stage,
                      )}`}
                    >
                      {stageLabel(item.stage)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
            </aside>
          )}
        </div>
      )}

      {showRecentCompleted && (
        <section
          className="min-w-0 space-y-2 rounded-md border bg-background/60 p-3"
          data-testid="mission-recent-completed"
        >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <h3 className="flex min-w-0 items-center gap-1.5 text-label font-semibold">
            <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden />
            <span>{t(($) => $.relay.overview.mission.completed.title)}</span>
          </h3>
          <span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
            {recentCompleted.length}
          </span>
        </div>

        {recentCompleted.length === 0 ? (
          <p
            className="text-caption text-muted-foreground"
            data-testid="mission-completed-empty"
          >
            {t(($) => $.relay.overview.mission.completed.empty)}
          </p>
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-1.5 sm:grid-cols-2">
            {recentCompleted.map((relay) => {
              const sha = shortCommitSha(relay.delivery?.commit_sha);
              const ts = relay.delivery?.delivered_at ?? relay.updated_at;
              return (
                <div
                  key={relay.id}
                  data-testid={`mission-completed-${relay.issue_id}`}
                  className="flex min-w-0 items-center gap-2 rounded border bg-card px-2.5 py-1.5 text-caption"
                >
                  <CheckCircle2
                    className="size-3.5 shrink-0 text-success"
                    aria-hidden
                  />
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: relay.issue_id,
                        identifier: relay.issue_identifier,
                      }),
                    )}
                    className="min-w-0 flex-1 truncate hover:underline"
                  >
                    <span className="font-mono text-muted-foreground">
                      {relay.issue_identifier}
                    </span>{" "}
                    <span className="text-foreground">{relay.issue_title}</span>
                  </AppLink>
                  {sha && (
                    <span className="hidden shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-micro text-muted-foreground sm:inline">
                      {sha}
                    </span>
                  )}
                  <span className="shrink-0 rounded-full border border-success/40 bg-success/10 px-1.5 py-0.5 text-micro text-success">
                    {deliveryStatusLabel(relay)}
                  </span>
                  <span className="shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
                    {ts ? timeAgo(ts) : "—"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        </section>
      )}
    </div>
  );
}

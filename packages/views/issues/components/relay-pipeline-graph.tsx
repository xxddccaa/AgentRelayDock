"use client";

import { useId, useMemo, useState } from "react";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import type { RelayStage, WorkspaceRelaySummary } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { AlertTriangle, ArrowRight, Shield } from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useT } from "../../i18n";
import { IssueRelayBadge } from "./issue-relay-badge";

type RelayPipelineFilterMode = "all" | "active";

const ACTIVE_WORKING_STAGES = new Set<RelayStage>([
  "coding",
  "reviewing",
  "b1_pending",
  "full_testing",
]);

function isRelayB2Blocked(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "b2_blocked" || relay.pending_b2_count > 0;
}

function isRelayActive(relay: WorkspaceRelaySummary): boolean {
  return ACTIVE_WORKING_STAGES.has(relay.stage);
}

function isRelayIncomplete(relay: WorkspaceRelaySummary): boolean {
  return (
    relay.stage !== "approved" ||
    relay.delivery?.status === "pending_review" ||
    isRelayB2Blocked(relay)
  );
}

interface RelayPipelineStageCounts {
  active: number;
  queued: number;
  completed: number;
}

function countRelayStages(
  relays: readonly WorkspaceRelaySummary[],
): RelayPipelineStageCounts {
  let active = 0;
  let queued = 0;
  let completed = 0;
  for (const relay of relays) {
    const b2Blocked = isRelayB2Blocked(relay);
    if (isRelayActive(relay) || b2Blocked) {
      active += 1;
    } else if (relay.stage === "queued_dependency") {
      queued += 1;
    }
    if (!isRelayIncomplete(relay)) {
      completed += 1;
    }
  }
  return { active, queued, completed };
}

function compareRelays(a: WorkspaceRelaySummary, b: WorkspaceRelaySummary): number {
  const b2Delta = Number(isRelayB2Blocked(b)) - Number(isRelayB2Blocked(a));
  if (b2Delta !== 0) return b2Delta;
  const idDelta = a.issue_identifier.localeCompare(b.issue_identifier, undefined, {
    numeric: true,
    sensitivity: "base",
  });
  if (idDelta !== 0) return idDelta;
  return a.issue_id.localeCompare(b.issue_id);
}

function stageDotClass(relay: WorkspaceRelaySummary): string {
  if (isRelayB2Blocked(relay)) return "bg-destructive";
  if (relay.stage === "approved") return "bg-success";
  if (relay.stage === "paused" || relay.stage === "failed") return "bg-warning";
  if (isRelayActive(relay)) return "bg-info";
  return "bg-muted-foreground/50";
}

export interface RelayPipelineEdge {
  fromIssueId: string;
  toIssueId: string;
  fromIdentifier: string;
  toIdentifier: string;
}

export interface RelayPipelineLayout {
  columns: WorkspaceRelaySummary[][];
  standalone: WorkspaceRelaySummary[];
  edges: RelayPipelineEdge[];
  upstreamByIssueId: Map<string, WorkspaceRelaySummary[]>;
  downstreamByIssueId: Map<string, WorkspaceRelaySummary[]>;
  cyclicIssueIds: Set<string>;
}

/**
 * Partitions workspace relays into topological dependency columns using Kahn's
 * algorithm with longest-path depth assignment. Relays with no edge to another
 * visible relay are separated into `standalone`. Self-loops are ignored, and
 * cycles never loop infinitely or drop nodes: cyclic nodes are collected into
 * `cyclicIssueIds` and placed deterministically after acyclic predecessors.
 */
export function buildRelayPipelineLayout(
  relays: readonly WorkspaceRelaySummary[],
): RelayPipelineLayout {
  const byIssueId = new Map<string, WorkspaceRelaySummary>();
  for (const relay of relays) {
    byIssueId.set(relay.issue_id, relay);
  }

  const upstreamIds = new Map<string, string[]>();
  const downstreamIds = new Map<string, string[]>();
  for (const relay of relays) {
    upstreamIds.set(relay.issue_id, []);
    downstreamIds.set(relay.issue_id, []);
  }

  const edges: RelayPipelineEdge[] = [];
  for (const relay of relays) {
    const seen = new Set<string>();
    const rawDeps = relay.blocked_by_issue_ids ?? [];
    for (const depId of rawDeps) {
      if (depId === relay.issue_id || seen.has(depId)) continue;
      const upstream = byIssueId.get(depId);
      if (!upstream) continue;
      seen.add(depId);
      upstreamIds.get(relay.issue_id)!.push(depId);
      downstreamIds.get(depId)!.push(relay.issue_id);
      edges.push({
        fromIssueId: depId,
        toIssueId: relay.issue_id,
        fromIdentifier: upstream.issue_identifier,
        toIdentifier: relay.issue_identifier,
      });
    }
  }

  const connectedIds = new Set<string>();
  const standalone: WorkspaceRelaySummary[] = [];
  for (const relay of relays) {
    const hasEdge =
      (upstreamIds.get(relay.issue_id)?.length ?? 0) > 0 ||
      (downstreamIds.get(relay.issue_id)?.length ?? 0) > 0;
    if (hasEdge) {
      connectedIds.add(relay.issue_id);
    } else {
      standalone.push(relay);
    }
  }
  standalone.sort(compareRelays);

  const upstreamByIssueId = new Map<string, WorkspaceRelaySummary[]>();
  const downstreamByIssueId = new Map<string, WorkspaceRelaySummary[]>();
  for (const relay of relays) {
    upstreamByIssueId.set(
      relay.issue_id,
      (upstreamIds.get(relay.issue_id) ?? [])
        .map((id) => byIssueId.get(id)!)
        .sort(compareRelays),
    );
    downstreamByIssueId.set(
      relay.issue_id,
      (downstreamIds.get(relay.issue_id) ?? [])
        .map((id) => byIssueId.get(id)!)
        .sort(compareRelays),
    );
  }

  if (connectedIds.size === 0) {
    return {
      columns: [],
      standalone,
      edges,
      upstreamByIssueId,
      downstreamByIssueId,
      cyclicIssueIds: new Set<string>(),
    };
  }

  const inDegree = new Map<string, number>();
  const layer = new Map<string, number>();
  const queue: string[] = [];

  for (const id of connectedIds) {
    const degree = upstreamIds.get(id)!.length;
    inDegree.set(id, degree);
    if (degree === 0) {
      layer.set(id, 0);
      queue.push(id);
    }
  }

  const processed = new Set<string>();
  let maxAssignedLayer = -1;
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    processed.add(currentId);
    const currentLayer = layer.get(currentId) ?? 0;
    if (currentLayer > maxAssignedLayer) {
      maxAssignedLayer = currentLayer;
    }
    for (const nextId of downstreamIds.get(currentId)!) {
      const nextLayer = Math.max(layer.get(nextId) ?? 0, currentLayer + 1);
      layer.set(nextId, nextLayer);
      const remaining = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, remaining);
      if (remaining === 0) {
        queue.push(nextId);
      }
    }
  }

  const cyclicIssueIds = new Set<string>();
  if (processed.size < connectedIds.size) {
    const cycleLayer = maxAssignedLayer + 1;
    for (const id of connectedIds) {
      if (!processed.has(id)) {
        cyclicIssueIds.add(id);
        layer.set(id, cycleLayer);
      }
    }
  }

  const columnMap = new Map<number, WorkspaceRelaySummary[]>();
  for (const id of connectedIds) {
    const col = layer.get(id) ?? 0;
    let bucket = columnMap.get(col);
    if (!bucket) {
      bucket = [];
      columnMap.set(col, bucket);
    }
    bucket.push(byIssueId.get(id)!);
  }

  const columns = [...columnMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, items]) => items.sort(compareRelays));

  return {
    columns,
    standalone,
    edges,
    upstreamByIssueId,
    downstreamByIssueId,
    cyclicIssueIds,
  };
}

function RelayPipelineNode({
  relay,
  upstream,
  downstream,
  isCyclic,
  isContextOnly = false,
}: {
  relay: WorkspaceRelaySummary;
  upstream: readonly WorkspaceRelaySummary[];
  downstream: readonly WorkspaceRelaySummary[];
  isCyclic: boolean;
  isContextOnly?: boolean;
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const href = paths.issueDetail(
    issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
  );
  const b2Blocked = isRelayB2Blocked(relay);
  const active = isRelayActive(relay);
  const roundLabel = t(($) => $.relay.overview.round_badge, {
    round: relay.round,
    total: relay.max_total_rounds,
  });

  return (
    <article
      data-testid={`relay-pipeline-node-${relay.issue_id}`}
      data-relay-stage={relay.stage}
      data-b2-blocked={b2Blocked ? "true" : "false"}
      data-context-only={isContextOnly ? "true" : "false"}
      className={`min-w-0 space-y-2 rounded-md border px-3 py-2.5 transition-colors ${
        b2Blocked
          ? "border-destructive/60 bg-destructive/10 ring-1 ring-destructive/30"
          : isContextOnly
            ? "border-dashed border-border bg-muted/40 opacity-65"
            : "border-border bg-background/80"
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {active && (
          <span
            data-testid="relay-pipeline-active-pulse"
            aria-label={t(($) => $.relay.overview.pipeline.active_indicator)}
            title={t(($) => $.relay.overview.pipeline.active_indicator)}
            className="size-2 shrink-0 rounded-full bg-info animate-pulse motion-reduce:animate-none"
          />
        )}
        <AppLink
          href={href}
          className="shrink-0 font-mono text-caption font-medium text-muted-foreground hover:text-foreground hover:underline"
        >
          {relay.issue_identifier}
        </AppLink>
        <span
          data-testid="relay-pipeline-round"
          className="ml-auto shrink-0 rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-micro text-muted-foreground tabular-nums"
        >
          {roundLabel}
        </span>
      </div>

      <AppLink
        href={href}
        className="block min-w-0 truncate text-body font-medium hover:underline"
        title={relay.issue_title}
      >
        {relay.issue_title}
      </AppLink>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <IssueRelayBadge relay={relay} />
        {b2Blocked && (
          <span
            data-testid="relay-pipeline-b2-alert"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/40 bg-destructive/15 px-1.5 py-0.5 text-micro font-medium text-destructive"
          >
            <Shield aria-hidden className="size-3 shrink-0" />
            <span>
              {relay.pending_b2_count > 0
                ? t(($) => $.relay.overview.pipeline.b2_pending_badge, {
                    count: relay.pending_b2_count,
                  })
                : t(($) => $.relay.overview.pipeline.b2_blocked_badge)}
            </span>
          </span>
        )}
        {isCyclic && (
          <span
            data-testid="relay-pipeline-cycle-warning"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-micro font-medium text-warning"
          >
            <AlertTriangle aria-hidden className="size-3 shrink-0" />
            <span>{t(($) => $.relay.overview.pipeline.cycle_badge)}</span>
          </span>
        )}
      </div>

      {(upstream.length > 0 || downstream.length > 0) && (
        <div className="space-y-1 border-t border-border/60 pt-1.5 text-micro text-muted-foreground">
          {upstream.length > 0 && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-1"
              data-testid={`relay-pipeline-upstream-${relay.issue_id}`}
            >
              <span className="shrink-0">
                {t(($) => $.relay.overview.pipeline.upstream_label)}
              </span>
              {upstream.map((dep) => (
                <span
                  key={dep.issue_id}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-muted/70 px-1.5 py-0.5 font-mono"
                >
                  <span aria-hidden className={`size-1.5 rounded-full ${stageDotClass(dep)}`} />
                  <span>{dep.issue_identifier}</span>
                </span>
              ))}
            </div>
          )}
          {downstream.length > 0 && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-1"
              data-testid={`relay-pipeline-downstream-${relay.issue_id}`}
            >
              <ArrowRight aria-hidden className="size-3 shrink-0" />
              {downstream.map((next) => (
                <span
                  key={next.issue_id}
                  className="inline-flex shrink-0 items-center gap-1 rounded bg-muted/50 px-1.5 py-0.5 font-mono"
                >
                  <span>{next.issue_identifier}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * Dependency-ordered pipeline DAG view for workspace relays. Connected runs are
 * grouped into topological stage columns left-to-right; independent runs stay
 * in a separate section below so the critical path remains easy to scan.
 */
export function RelayPipelineGraph({
  relays,
}: {
  relays: readonly WorkspaceRelaySummary[];
}) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const filterLabelId = useId();
  const [filterMode, setFilterMode] = useState<RelayPipelineFilterMode>("all");

  const stageCounts = useMemo(() => countRelayStages(relays), [relays]);

  const { visibleRelays, contextOnlyIds } = useMemo(() => {
    if (filterMode === "all") {
      return {
        visibleRelays: relays,
        contextOnlyIds: new Set<string>(),
      };
    }

    const byIssueId = new Map<string, WorkspaceRelaySummary>();
    for (const relay of relays) {
      byIssueId.set(relay.issue_id, relay);
    }

    const keptIds = new Set<string>();
    const contextIds = new Set<string>();
    const incompleteRelays: WorkspaceRelaySummary[] = [];

    for (const relay of relays) {
      if (isRelayIncomplete(relay)) {
        keptIds.add(relay.issue_id);
        incompleteRelays.push(relay);
      }
    }

    // Keep completed direct prerequisites so active blocking chains stay legible.
    for (const relay of incompleteRelays) {
      for (const depId of relay.blocked_by_issue_ids ?? []) {
        if (depId === relay.issue_id || !byIssueId.has(depId)) continue;
        if (!keptIds.has(depId)) {
          keptIds.add(depId);
          contextIds.add(depId);
        }
      }
    }

    return {
      visibleRelays: relays.filter((relay) => keptIds.has(relay.issue_id)),
      contextOnlyIds: contextIds,
    };
  }, [relays, filterMode]);

  const layout = useMemo(
    () => buildRelayPipelineLayout(visibleRelays),
    [visibleRelays],
  );

  if (relays.length === 0) {
    return (
      <p
        className="text-caption text-muted-foreground"
        data-testid="relay-pipeline-empty"
      >
        {t(($) => $.relay.overview.empty_all)}
      </p>
    );
  }

  return (
    <div className="min-w-0 space-y-5" data-testid="relay-pipeline-graph">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          data-testid="relay-pipeline-stage-counts"
          className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 py-1 text-caption text-muted-foreground tabular-nums"
        >
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-1.5 rounded-full bg-info" />
            <span>{isZh ? `活跃 ${stageCounts.active}` : `Active ${stageCounts.active}`}</span>
          </span>
          <span aria-hidden className="text-muted-foreground/60">{" · "}</span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/50" />
            <span>{isZh ? `排队 ${stageCounts.queued}` : `Queued ${stageCounts.queued}`}</span>
          </span>
          <span aria-hidden className="text-muted-foreground/60">{" · "}</span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="size-1.5 rounded-full bg-success" />
            <span>{isZh ? `已完成 ${stageCounts.completed}` : `Done ${stageCounts.completed}`}</span>
          </span>
        </div>

        <div
          className="inline-flex min-w-0 flex-wrap items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
          role="group"
          aria-labelledby={filterLabelId}
          data-testid="relay-pipeline-filter-toggle"
        >
          <span id={filterLabelId} className="sr-only">
            {isZh ? "筛选流水线节点" : "Filter pipeline nodes"}
          </span>
          <Button
            type="button"
            size="xs"
            variant={filterMode === "all" ? "default" : "ghost"}
            aria-pressed={filterMode === "all"}
            data-testid="relay-pipeline-filter-all"
            onClick={() => setFilterMode("all")}
          >
            {isZh ? "全部" : "All"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant={filterMode === "active" ? "default" : "ghost"}
            aria-pressed={filterMode === "active"}
            data-testid="relay-pipeline-filter-active"
            onClick={() => setFilterMode("active")}
          >
            {isZh ? "仅看未完成" : "Active Only"}
          </Button>
        </div>
      </div>

      {filterMode === "active" && visibleRelays.length === 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed border-border bg-muted/25 px-4 py-6 text-caption text-muted-foreground"
          data-testid="relay-pipeline-active-empty"
        >
          <span>
            {isZh
              ? "当前没有未完成的接力任务"
              : "No active or pending relays right now"}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="relay-pipeline-show-all"
            onClick={() => setFilterMode("all")}
          >
            {isZh ? "查看全部" : "Show all"}
          </Button>
        </div>
      )}

      {layout.cyclicIssueIds.size > 0 && (
        <div
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-caption text-warning"
          data-testid="relay-pipeline-cycle-banner"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{t(($) => $.relay.overview.pipeline.cycle_banner)}</span>
        </div>
      )}

      {layout.columns.length > 0 && (
        <section className="min-w-0 space-y-2" data-testid="relay-pipeline-dag-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-label font-medium">
              {t(($) => $.relay.overview.pipeline.dag_section)}
            </h3>
            <span className="text-caption text-muted-foreground tabular-nums">
              {t(($) => $.relay.overview.pipeline.edge_count, {
                count: layout.edges.length,
              })}
            </span>
          </div>

          <div className="overflow-x-auto pb-2">
            <div className="flex min-w-max items-start gap-2">
              {layout.columns.map((column, columnIndex) => (
                <div
                  key={columnIndex}
                  className="flex items-start gap-2"
                  data-testid={`relay-pipeline-column-${columnIndex}`}
                >
                  {columnIndex > 0 && (
                    <div
                      aria-hidden
                      className="flex h-16 shrink-0 items-center text-muted-foreground/70"
                    >
                      <ArrowRight className="size-4" />
                    </div>
                  )}
                  <div className="w-60 shrink-0 space-y-2">
                    <div className="flex items-center justify-between rounded bg-muted/60 px-2.5 py-1 text-caption font-medium text-muted-foreground">
                      <span>
                        {t(($) => $.relay.overview.pipeline.stage_column, {
                          index: columnIndex + 1,
                        })}
                      </span>
                      <span className="tabular-nums">{column.length}</span>
                    </div>
                    <div className="space-y-2">
                      {column.map((relay) => (
                        <RelayPipelineNode
                          key={relay.id}
                          relay={relay}
                          upstream={layout.upstreamByIssueId.get(relay.issue_id) ?? []}
                          downstream={layout.downstreamByIssueId.get(relay.issue_id) ?? []}
                          isCyclic={layout.cyclicIssueIds.has(relay.issue_id)}
                          isContextOnly={contextOnlyIds.has(relay.issue_id)}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {layout.standalone.length > 0 && (
        <section
          className="min-w-0 space-y-2"
          data-testid="relay-pipeline-standalone-section"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-label font-medium">
              {t(($) => $.relay.overview.pipeline.standalone_section)}
            </h3>
            <span className="text-caption text-muted-foreground tabular-nums">
              {layout.standalone.length}
            </span>
          </div>
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {layout.standalone.map((relay) => (
              <RelayPipelineNode
                key={relay.id}
                relay={relay}
                upstream={[]}
                downstream={[]}
                isCyclic={false}
                isContextOnly={contextOnlyIds.has(relay.issue_id)}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

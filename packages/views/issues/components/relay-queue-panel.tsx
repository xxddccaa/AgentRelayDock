"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import {
  useReorderWorkspaceRelayQueue,
  useSkipWorkspaceRelayQueueItem,
} from "@multica/core/issues/mutations";
import type { RelayQueueItem, RelayStage } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Loader2,
  Shield,
  SkipForward,
  Sparkles,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { useT } from "../../i18n";
import { useWorkspaceRelayQueue } from "../hooks/use-workspace-relays";
import { RelayEpicDecomposeDialog } from "./relay-epic-decompose-dialog";

function isActiveHead(stage: RelayStage | string): boolean {
  return (
    stage === "coding" ||
    stage === "reviewing" ||
    stage === "b1_pending" ||
    stage === "full_testing"
  );
}

function stageBadgeClass(stage: RelayStage | string): string {
  if (stage === "b2_blocked") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (isActiveHead(stage)) {
    return "border-primary/40 bg-primary/10 text-primary";
  }
  if (stage === "failed") {
    return "border-destructive/40 bg-destructive/5 text-destructive";
  }
  if (stage === "paused") {
    return "border-warning/40 bg-warning/10 text-warning";
  }
  return "border-border bg-muted/40 text-muted-foreground";
}

function moveItem(ids: string[], fromIndex: number, toIndex: number): string[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return ids;
  if (fromIndex >= ids.length || toIndex >= ids.length) return ids;
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return ids;
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Ordered 8+2 relay queue panel inside the overview dialog. Active running
 * heads stay anchored at the top while queued, paused, and failed items can be
 * moved up, moved down, moved to the front of the queue, or skipped.
 */
export function RelayQueuePanel({
  wsId,
  projectId,
}: {
  wsId: string;
  projectId?: string;
}) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const paths = useWorkspacePaths();
  const [decomposeOpen, setDecomposeOpen] = useState(false);
  const { items, isLoading, isError } = useWorkspaceRelayQueue(wsId, {
    projectId,
  });
  const reorder = useReorderWorkspaceRelayQueue(wsId);
  const skip = useSkipWorkspaceRelayQueueItem(wsId);

  const busy = reorder.isPending || skip.isPending;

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

  const reorderableIds = useMemo(
    () => items.filter((item) => item.can_reorder).map((item) => item.issue_id),
    [items],
  );
  const reorderIndexByIssueId = useMemo(
    () => new Map(reorderableIds.map((id, idx) => [id, idx])),
    [reorderableIds],
  );
  const identifierByIssueId = useMemo(
    () => new Map(items.map((item) => [item.issue_id, item.issue_identifier])),
    [items],
  );

  const handleReorder = (nextIds: string[]) => {
    if (busy || nextIds.length < 2) return;
    // Attach toast feedback to the promise so closing the dialog mid-flight
    // never drops the result.
    reorder.mutateAsync(nextIds).then(
      () => {
        toast.success(t(($) => $.relay.overview.queue.reorder_success));
      },
      () => {
        toast.error(t(($) => $.relay.overview.queue.reorder_failed));
      },
    );
  };

  const handleSkip = (item: RelayQueueItem) => {
    if (busy || !item.can_skip) return;
    skip.mutateAsync(item.issue_id).then(
      (result) => {
        const releasedCount = result.released_issue_ids.length;
        if (releasedCount > 0) {
          toast.success(
            t(($) => $.relay.overview.queue.skip_success_released, {
              identifier: item.issue_identifier,
              count: releasedCount,
            }),
          );
        } else {
          toast.success(
            t(($) => $.relay.overview.queue.skip_success, {
              identifier: item.issue_identifier,
            }),
          );
        }
      },
      () => {
        toast.error(t(($) => $.relay.overview.queue.skip_failed));
      },
    );
  };

  const decomposeTrigger = (
    <Button
      type="button"
      size="xs"
      variant="outline"
      data-testid="relay-epic-decompose-trigger"
    >
      <Sparkles className="size-3.5" aria-hidden />
      {t(($) => $.relay.overview.queue.epic_decompose.trigger)}
    </Button>
  );

  return (
    <section className="min-w-0 space-y-2" data-testid="relay-queue-panel">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="text-label font-medium">
            {t(($) => $.relay.overview.queue.title)}
          </h3>
          {!isLoading && !isError && items.length > 0 && (
            <span className="shrink-0 font-mono text-caption text-muted-foreground tabular-nums">
              {t(($) => $.relay.overview.queue.count, { count: items.length })}
            </span>
          )}
        </div>
        <RelayEpicDecomposeDialog
          open={decomposeOpen}
          onOpenChange={setDecomposeOpen}
          wsId={wsId}
          defaultProjectId={projectId}
          trigger={decomposeTrigger}
        />
      </div>

      {isLoading ? (
        <div
          className="flex items-center justify-center gap-2 rounded-md border bg-background/60 px-3 py-8 text-caption text-muted-foreground"
          data-testid="relay-queue-loading"
        >
          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
          <span>{t(($) => $.relay.overview.queue.loading)}</span>
        </div>
      ) : isError ? (
        <div
          className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-4 text-caption text-destructive"
          data-testid="relay-queue-error"
        >
          {t(($) => $.relay.overview.queue.load_failed)}
        </div>
      ) : items.length === 0 ? (
        <div
          className="rounded-md border bg-background/60 px-3 py-6 text-center text-caption text-muted-foreground"
          data-testid="relay-queue-empty"
        >
          {t(($) => $.relay.overview.queue.empty)}
        </div>
      ) : (
      <div className="min-w-0 space-y-1.5">
        {items.map((item) => {
          const active = isActiveHead(item.stage);
          const rIdx = reorderIndexByIssueId.get(item.issue_id) ?? -1;
          const canMoveUp = item.can_reorder && rIdx > 0;
          const canMoveDown =
            item.can_reorder && rIdx >= 0 && rIdx < reorderableIds.length - 1;
          const blockerLabels = item.blocked_by_issue_ids
            .map((id) => identifierByIssueId.get(id))
            .filter((ident): ident is string => Boolean(ident));

          return (
            <div
              key={item.issue_id}
              className={`flex min-w-0 flex-wrap items-center gap-2 rounded-md border px-2.5 py-2 text-caption ${
                active ? "border-primary/30 bg-primary/5" : "bg-background/60"
              }`}
              data-testid={`relay-queue-item-${item.issue_id}`}
              data-relay-queue-position={item.position}
            >
              <span
                className="inline-flex w-7 shrink-0 items-center justify-center rounded bg-muted px-1 py-0.5 font-mono text-caption font-medium text-muted-foreground tabular-nums"
                data-testid={`relay-queue-pos-${item.issue_id}`}
              >
                #{item.position}
              </span>

              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: item.issue_id,
                        identifier: item.issue_identifier,
                      }),
                    )}
                    className="shrink-0 font-mono text-muted-foreground hover:text-foreground"
                  >
                    {item.issue_identifier}
                  </AppLink>
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({
                        id: item.issue_id,
                        identifier: item.issue_identifier,
                      }),
                    )}
                    className="min-w-0 truncate font-medium text-foreground hover:underline"
                  >
                    {item.issue_title}
                  </AppLink>
                  <span
                    className={`shrink-0 rounded-full border px-1.5 py-0.5 text-caption ${stageBadgeClass(
                      item.stage,
                    )}`}
                  >
                    {stageLabel(item.stage)}
                  </span>
                  {active && (
                    <span
                      className="shrink-0 rounded-full bg-primary/15 px-1.5 py-0.5 text-caption text-primary"
                      data-testid={`relay-queue-head-badge-${item.issue_id}`}
                    >
                      {t(($) => $.relay.overview.queue.running_head)}
                    </span>
                  )}
                  {item.pending_b2_count > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 text-caption text-destructive tabular-nums">
                      <Shield className="size-3" aria-hidden />
                      {t(($) => $.relay.overview.queue.b2_pending, {
                        count: item.pending_b2_count,
                      })}
                    </span>
                  )}
                </div>

                {(blockerLabels.length > 0 || item.blocked_reason) && (
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
                    {blockerLabels.length > 0 && (
                      <span className="min-w-0 truncate font-mono">
                        {t(($) => $.relay.overview.queue.after_label, {
                          blockers: blockerLabels.join(", "),
                        })}
                      </span>
                    )}
                    {item.blocked_reason && (
                      <span className="min-w-0 truncate">{item.blocked_reason}</span>
                    )}
                  </div>
                )}
              </div>

              {(item.can_reorder || item.can_skip) && (
                <div className="flex shrink-0 items-center gap-1">
                  {item.can_reorder && (
                    <>
                      {canMoveUp && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={busy}
                          aria-label={t(($) => $.relay.overview.queue.move_to_top, {
                            identifier: item.issue_identifier,
                          })}
                          title={t(($) => $.relay.overview.queue.move_to_top, {
                            identifier: item.issue_identifier,
                          })}
                          data-testid={`relay-queue-move-top-${item.issue_id}`}
                          onClick={() => handleReorder(moveItem(reorderableIds, rIdx, 0))}
                        >
                          <ArrowUpCircle className="size-3.5" aria-hidden />
                          <span>{isZh ? "置顶" : "Move to top"}</span>
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={busy || !canMoveUp}
                        aria-label={t(($) => $.relay.overview.queue.move_up, {
                          identifier: item.issue_identifier,
                        })}
                        title={t(($) => $.relay.overview.queue.move_up, {
                          identifier: item.issue_identifier,
                        })}
                        data-testid={`relay-queue-up-${item.issue_id}`}
                        onClick={() =>
                          handleReorder(moveItem(reorderableIds, rIdx, rIdx - 1))
                        }
                      >
                        <ArrowUp className="size-3.5" aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        disabled={busy || !canMoveDown}
                        aria-label={t(($) => $.relay.overview.queue.move_down, {
                          identifier: item.issue_identifier,
                        })}
                        title={t(($) => $.relay.overview.queue.move_down, {
                          identifier: item.issue_identifier,
                        })}
                        data-testid={`relay-queue-down-${item.issue_id}`}
                        onClick={() =>
                          handleReorder(moveItem(reorderableIds, rIdx, rIdx + 1))
                        }
                      >
                        <ArrowDown className="size-3.5" aria-hidden />
                      </Button>
                    </>
                  )}
                  {item.can_skip && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      aria-label={t(($) => $.relay.overview.queue.skip_label, {
                        identifier: item.issue_identifier,
                      })}
                      data-testid={`relay-queue-skip-${item.issue_id}`}
                      onClick={() => handleSkip(item)}
                    >
                      <SkipForward className="size-3.5" aria-hidden />
                      {t(($) => $.relay.overview.queue.skip)}
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
}

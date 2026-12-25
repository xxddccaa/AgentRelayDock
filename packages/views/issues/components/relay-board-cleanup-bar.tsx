"use client";

import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { inboxKeys } from "@multica/core/inbox/queries";
import { issueKeys } from "@multica/core/issues/queries";
import type { WorkspaceRelaySummary } from "@multica/core/types";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Archive, CheckCircle2, Loader2, Sparkles } from "@multica/ui/icons";
import { useLocale } from "../../i18n";

/**
 * Returns delivered relays whose issues are not yet marked done, deduplicated
 * by `issue_id` so cleanup never issues redundant update requests.
 */
export function getDeliveredOpenRelays(
  relays: readonly WorkspaceRelaySummary[],
): WorkspaceRelaySummary[] {
  const seenIssueIds = new Set<string>();
  const result: WorkspaceRelaySummary[] = [];

  for (const relay of relays) {
    if (relay.delivery?.status !== "delivered" || relay.issue_status === "done") {
      continue;
    }
    if (seenIssueIds.has(relay.issue_id)) {
      continue;
    }
    seenIssueIds.add(relay.issue_id);
    result.push(relay);
  }

  return result;
}

/**
 * Returns stalled (`failed` or `paused`) relays whose issues are still open
 * (neither `done` nor `cancelled`), deduplicated by `issue_id` and excluding
 * issues already covered by `excludeIssueIds`.
 */
export function getStalledOpenRelays(
  relays: readonly WorkspaceRelaySummary[],
  excludeIssueIds?: ReadonlySet<string>,
): WorkspaceRelaySummary[] {
  const seenIssueIds = new Set<string>();
  const result: WorkspaceRelaySummary[] = [];

  for (const relay of relays) {
    if (relay.stage !== "failed" && relay.stage !== "paused") {
      continue;
    }
    if (relay.issue_status === "done" || relay.issue_status === "cancelled") {
      continue;
    }
    if (excludeIssueIds?.has(relay.issue_id) || seenIssueIds.has(relay.issue_id)) {
      continue;
    }
    seenIssueIds.add(relay.issue_id);
    result.push(relay);
  }

  return result;
}

function summarizeBatchResult(
  requestedCount: number,
  res: { updated?: number; results?: { outcome: string }[]; unconfirmed?: boolean },
): { succeeded: number; failed: number } {
  if (res.unconfirmed) {
    return { succeeded: 0, failed: requestedCount };
  }
  if (Array.isArray(res.results)) {
    let succeeded = 0;
    let failed = 0;
    for (const item of res.results) {
      if (item.outcome === "updated" || item.outcome === "unchanged") {
        succeeded += 1;
      } else {
        failed += 1;
      }
    }
    return { succeeded, failed };
  }
  const succeeded = typeof res.updated === "number" ? res.updated : requestedCount;
  return { succeeded, failed: Math.max(0, requestedCount - succeeded) };
}

export function RelayBoardCleanupBar({
  relays,
}: {
  relays: readonly WorkspaceRelaySummary[];
}) {
  const locale = useLocale();
  const isZh = (locale ?? "en").toLowerCase().startsWith("zh");
  const wsId = useWorkspaceId();
  const queryClient = useQueryClient();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [cleanDelivered, setCleanDelivered] = useState(true);
  const [cleanStalled, setCleanStalled] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  // Guard against double-triggering before the disabled render commits.
  const isRunningRef = useRef(false);

  const deliveredOpenRelays = useMemo(
    () => getDeliveredOpenRelays(relays),
    [relays],
  );
  const stalledOpenRelays = useMemo(() => {
    const deliveredIds = new Set(deliveredOpenRelays.map((r) => r.issue_id));
    return getStalledOpenRelays(relays, deliveredIds);
  }, [relays, deliveredOpenRelays]);
  const openCount = deliveredOpenRelays.length;
  const stalledCount = stalledOpenRelays.length;

  const statusText =
    openCount === 0
      ? isZh
        ? "看板已清爽"
        : "Board is clean"
      : isZh
        ? `${openCount} 项已交付待关单`
        : `${openCount} delivered open`;

  const triggerLabel = isRunning
    ? isZh
      ? "清理中..."
      : "Cleaning..."
    : isZh
      ? "一键大扫除"
      : "Clean Board";

  const dialogTitle = isZh ? "确认执行看板大扫除" : "Confirm Board Cleanup";
  const dialogDescription =
    openCount === 0 && stalledCount === 0
      ? isZh
        ? "当前没有已交付但未标记为 Done 的接力单。确认后仅会归档已完成的收件箱通知，不会删除任何 Issue 或 Project。"
        : "There are no delivered relays waiting to be marked Done. Confirming will only archive completed inbox notifications. No issues or projects will be deleted."
      : isZh
        ? "勾选要批量更新状态的接力关联单，并同步归档已完成的收件箱通知。不会删除任何 Issue 或 Project。"
        : "Select the relay issue categories to update in batch and archive completed inbox notifications. No issues or projects will be deleted.";

  const deliveredCategoryLabel = isZh
    ? `已交付未关单子单（${openCount} 项，置为 Done）`
    : `Delivered open issues (${openCount}, mark Done)`;
  const stalledCategoryLabel = isZh
    ? `已停摆历史接力单（${stalledCount} 项 failed/paused，置为 Cancelled）`
    : `Stalled historical relays (${stalledCount} failed/paused, mark Cancelled)`;
  const inboxNoticeText = isZh
    ? "将同步归档已完成的收件箱通知"
    : "Completed inbox notifications will be archived as well";
  const cancelLabel = isZh ? "取消" : "Cancel";
  const confirmLabel = isZh ? "确认清理" : "Confirm Clean";
  const barAriaLabel = isZh ? "看板一键大扫除" : "Board cleanup actions";

  const openDialog = () => {
    setCleanDelivered(true);
    setCleanStalled(false);
    setDialogOpen(true);
  };

  const handleConfirm = async () => {
    if (isRunningRef.current) {
      return;
    }
    isRunningRef.current = true;
    setIsRunning(true);
    setDialogOpen(false);

    const deliveredTargets = cleanDelivered ? deliveredOpenRelays : [];
    const stalledTargets = cleanStalled ? stalledOpenRelays : [];
    let doneSucceeded = 0;
    let doneFailed = 0;
    let cancelledSucceeded = 0;
    let cancelledFailed = 0;

    try {
      if (deliveredTargets.length > 0) {
        try {
          const res = await api.batchUpdateIssues(
            deliveredTargets.map((r) => r.issue_id),
            { status: "done" },
          );
          const counts = summarizeBatchResult(deliveredTargets.length, res);
          doneSucceeded = counts.succeeded;
          doneFailed = counts.failed;
        } catch {
          doneFailed = deliveredTargets.length;
        }
      }

      if (stalledTargets.length > 0) {
        try {
          const res = await api.batchUpdateIssues(
            stalledTargets.map((r) => r.issue_id),
            { status: "cancelled" },
          );
          const counts = summarizeBatchResult(stalledTargets.length, res);
          cancelledSucceeded = counts.succeeded;
          cancelledFailed = counts.failed;
        } catch {
          cancelledFailed = stalledTargets.length;
        }
      }

      let archivedCount = 0;
      let inboxFailed = false;
      try {
        const res = await api.archiveCompletedInbox();
        archivedCount = typeof res?.count === "number" ? res.count : 0;
      } catch {
        inboxFailed = true;
      }

      const invalidations: Promise<unknown>[] = [
        queryClient.invalidateQueries({ queryKey: inboxKeys.unreadSummary() }),
      ];
      if (wsId) {
        invalidations.push(
          queryClient.invalidateQueries({ queryKey: issueKeys.workspaceRelays(wsId) }),
          queryClient.invalidateQueries({
            queryKey: issueKeys.workspaceRelayMetrics(wsId),
          }),
          queryClient.invalidateQueries({
            queryKey: issueKeys.workspaceRelayHealth(wsId),
          }),
          queryClient.invalidateQueries({
            queryKey: issueKeys.workspaceRelayAnalytics(wsId),
          }),
          queryClient.invalidateQueries({
            queryKey: issueKeys.workspaceRelayQueue(wsId),
          }),
          queryClient.invalidateQueries({ queryKey: issueKeys.all(wsId) }),
          queryClient.invalidateQueries({ queryKey: inboxKeys.all(wsId) }),
        );
      }
      await Promise.all(invalidations);

      const totalSucceeded = doneSucceeded + cancelledSucceeded;
      const totalFailed = doneFailed + cancelledFailed;
      const totalAttempted = deliveredTargets.length + stalledTargets.length;
      const hasFailure = totalFailed > 0 || inboxFailed;
      const allFailed =
        inboxFailed &&
        totalSucceeded === 0 &&
        (totalAttempted === 0 || totalFailed > 0);
      const stalledPart =
        stalledTargets.length > 0
          ? isZh
            ? `，归档 ${cancelledSucceeded} 项停摆单`
            : `, cancelled ${cancelledSucceeded} stalled issue(s)`
          : "";

      if (allFailed) {
        const errorMessage = isZh
          ? `大扫除失败：成功标记 ${doneSucceeded} 项${stalledPart}，失败 ${totalFailed} 项，收件箱归档失败`
          : `Cleanup failed: ${doneSucceeded} marked done${stalledPart}, ${totalFailed} failed, inbox archive failed`;
        toast.error(errorMessage);
      } else if (hasFailure) {
        const inboxSummary = inboxFailed
          ? isZh
            ? "收件箱归档失败"
            : "inbox archive failed"
          : isZh
            ? `归档 ${archivedCount} 条已完成收件箱通知`
            : `archived ${archivedCount} completed inbox item(s)`;
        const warningMessage = isZh
          ? `大扫除部分完成：成功标记 ${doneSucceeded} 项${stalledPart}，失败 ${totalFailed} 项，${inboxSummary}`
          : `Cleanup partially completed: ${doneSucceeded} marked done${stalledPart}, ${totalFailed} failed, ${inboxSummary}`;
        toast.warning(warningMessage);
      } else {
        const successMessage = isZh
          ? `已标记 ${doneSucceeded} 项为完成${stalledPart}，归档 ${archivedCount} 条已完成收件箱通知`
          : `Marked ${doneSucceeded} done${stalledPart}, archived ${archivedCount} completed inbox item(s)`;
        toast.success(successMessage);
      }
    } finally {
      isRunningRef.current = false;
      setIsRunning(false);
    }
  };

  return (
    <div
      className="inline-flex flex-wrap items-center gap-1.5 rounded-md border bg-muted/40 px-2 py-0.5"
      role="group"
      aria-label={barAriaLabel}
      data-testid="relay-board-cleanup-bar"
    >
      <span
        className={`inline-flex items-center gap-1 text-caption tabular-nums ${
          openCount === 0 ? "text-success" : "text-muted-foreground"
        }`}
        data-testid="relay-board-cleanup-status"
      >
        {openCount === 0 && (
          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
        )}
        <span>{statusText}</span>
      </span>

      <Button
        type="button"
        size="xs"
        variant={openCount > 0 ? "secondary" : "outline"}
        disabled={isRunning}
        data-testid="relay-board-cleanup-trigger"
        onClick={openDialog}
      >
        {isRunning ? (
          <Loader2
            className="size-3.5 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        ) : (
          <Sparkles className="size-3.5" aria-hidden />
        )}
        <span>{triggerLabel}</span>
      </Button>

      <AlertDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!isRunning) {
            setDialogOpen(next);
          }
        }}
      >
        <AlertDialogContent data-testid="relay-board-cleanup-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{dialogTitle}</AlertDialogTitle>
            <AlertDialogDescription>{dialogDescription}</AlertDialogDescription>
          </AlertDialogHeader>

          {openCount > 0 && (
            <div className="space-y-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-caption font-medium text-foreground">
                <Checkbox
                  checked={cleanDelivered}
                  onCheckedChange={(checked) => setCleanDelivered(Boolean(checked))}
                  data-testid="relay-board-cleanup-delivered-checkbox"
                />
                <span>{deliveredCategoryLabel}</span>
              </label>
              <ul
                className="max-h-40 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-caption"
                data-testid="relay-board-cleanup-preview-list"
              >
                {deliveredOpenRelays.map((relay) => (
                  <li
                    key={relay.issue_id}
                    className="flex min-w-0 items-baseline gap-2"
                  >
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {relay.issue_identifier}
                    </span>
                    <span className="min-w-0 truncate text-foreground">
                      {relay.issue_title}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {stalledCount > 0 && (
            <div className="space-y-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-caption font-medium text-foreground">
                <Checkbox
                  checked={cleanStalled}
                  onCheckedChange={(checked) => setCleanStalled(Boolean(checked))}
                  data-testid="relay-board-cleanup-stalled-checkbox"
                />
                <span>{stalledCategoryLabel}</span>
              </label>
              <ul
                className="max-h-40 space-y-1 overflow-y-auto rounded-md border bg-muted/30 p-2 text-caption"
                data-testid="relay-board-cleanup-stalled-preview-list"
              >
                {stalledOpenRelays.map((relay) => (
                  <li
                    key={relay.issue_id}
                    className="flex min-w-0 items-baseline gap-2"
                  >
                    <span className="shrink-0 font-mono text-muted-foreground">
                      {relay.issue_identifier}
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1 font-mono text-caption uppercase text-muted-foreground">
                      {relay.stage}
                    </span>
                    <span className="min-w-0 truncate text-foreground">
                      {relay.issue_title}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="flex items-center gap-1.5 text-caption text-muted-foreground">
            <Archive className="size-3.5 shrink-0" aria-hidden />
            <span>{inboxNoticeText}</span>
          </p>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={isRunning}>
              {cancelLabel}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={isRunning}
              data-testid="relay-board-cleanup-confirm"
              onClick={handleConfirm}
            >
              {confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

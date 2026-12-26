"use client";

import { Children, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { useOptionalWS, useOptionalWSStatus } from "@multica/core/realtime";
import {
  useBatchMarkRelaysDelivered,
  useResolveIssueRelayDecision,
} from "@multica/core/issues/mutations";
import { useViewStore } from "@multica/core/issues/stores/view-store-context";
import type {
  RelayDecision,
  ResolveIssueRelayDecisionInput,
  WorkspaceRelayMetrics,
  WorkspaceRelaySummary,
} from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import {
  AlertTriangle,
  BarChart3,
  Bot,
  Check,
  CheckCheck,
  List,
  ListChecks,
  ListOrdered,
  Loader2,
  Maximize2,
  Monitor,
  Newspaper,
  Play,
  RefreshCw,
  Shield,
  WifiOff,
  Workflow,
} from "@multica/ui/icons";
import { AppLink } from "../../navigation";
import { IssueRelayBadge } from "./issue-relay-badge";
import { RelayAnalyticsPanel } from "./relay-analytics-panel";
import { RelayDigestPanel } from "./relay-digest-panel";
import { RelayHealthPanel } from "./relay-health-panel";
import { RelayManagerConsole } from "./relay-manager-console";
import { RelayMissionControlWall } from "./relay-mission-control-wall";
import { RelayPipelineGraph } from "./relay-pipeline-graph";
import { RelayQueuePanel } from "./relay-queue-panel";
import { useT } from "../../i18n";
import {
  useWorkspaceRelayHealth,
  useWorkspaceRelayMap,
  useWorkspaceRelayMetrics,
} from "../hooks/use-workspace-relays";

function decisionOptionText(option: RelayDecision["options"][number]): string {
  return option.label ? `${option.id} — ${option.label}` : option.id;
}

function formatPercent(part: number, total: number): string {
  if (total <= 0) return "—";
  return `${Math.round((part / total) * 100)}%`;
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return "0m";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.round(seconds)}s`;
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

function formatCostUsd(ticks: number): string {
  if (ticks <= 0) return "$0";
  return `$${(ticks / 1e10).toFixed(2)}`;
}

/** Compact 8+2 observability totals above the board sections. */
function RelayMetricsPanel({ metrics }: { metrics: WorkspaceRelayMetrics }) {
  const { t } = useT("issues");
  const tiles = [
    {
      key: "runs",
      label: t(($) => $.relay.overview.metrics.runs),
      value: metrics.total_runs,
      hint: t(($) => $.relay.overview.metrics.approved_ratio, {
        approved: metrics.approved_runs,
        failed: metrics.failed_runs,
      }),
    },
    {
      key: "first-pass",
      label: t(($) => $.relay.overview.metrics.first_pass),
      value: formatPercent(metrics.first_pass_approved_runs, metrics.approved_runs),
      hint: t(($) => $.relay.overview.metrics.ratio, {
        part: metrics.first_pass_approved_runs,
        total: metrics.approved_runs,
      }),
    },
    {
      key: "rescue",
      label: t(($) => $.relay.overview.metrics.rescue),
      value: formatPercent(metrics.round_nine_rescue_runs, metrics.approved_runs),
      hint: t(($) => $.relay.overview.metrics.ratio, {
        part: metrics.round_nine_rescue_runs,
        total: metrics.approved_runs,
      }),
    },
    {
      key: "b1-override",
      label: t(($) => $.relay.overview.metrics.b1_override),
      value: formatPercent(metrics.b1_overridden, metrics.b1_total),
      hint: t(($) => $.relay.overview.metrics.ratio, {
        part: metrics.b1_overridden,
        total: metrics.b1_total,
      }),
    },
    {
      key: "submissions",
      label: t(($) => $.relay.overview.metrics.submissions),
      value: metrics.structured_submissions,
      hint: "",
    },
    {
      key: "duration",
      label: t(($) => $.relay.overview.metrics.duration),
      value: formatDuration(metrics.total_duration_seconds),
      hint: t(($) => $.relay.overview.metrics.task_ratio, {
        completed: metrics.completed_relay_tasks,
        total: metrics.total_relay_tasks,
      }),
    },
    {
      key: "tokens",
      label: t(($) => $.relay.overview.metrics.tokens),
      value: formatTokens(metrics.total_input_tokens + metrics.total_output_tokens),
      hint: t(($) => $.relay.overview.metrics.cache_hint, {
        tokens: formatTokens(metrics.total_cache_read_tokens + metrics.total_cache_write_tokens),
      }),
    },
    {
      key: "cost",
      label: t(($) => $.relay.overview.metrics.cost),
      value: formatCostUsd(metrics.total_cost_usd_ticks),
      hint: "",
    },
  ];
  return (
    <section
      className="grid min-w-0 grid-cols-2 gap-2 rounded-md border bg-background/60 px-3 py-2.5 sm:grid-cols-4"
      data-testid="relay-overview-metrics"
    >
      {tiles.map((tile) => (
        <div key={tile.key} className="min-w-0 space-y-0.5" data-relay-metric={tile.key}>
          <p className="truncate text-caption text-muted-foreground">{tile.label}</p>
          <p className="truncate text-body font-semibold tabular-nums">{tile.value}</p>
          {tile.hint && (
            <p className="truncate text-caption text-muted-foreground">{tile.hint}</p>
          )}
        </div>
      ))}
    </section>
  );
}

/** One B2 row resolves through the same mutation the issue workbench uses. */
function RelayB2Item({ relay }: { relay: WorkspaceRelaySummary }) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const resolve = useResolveIssueRelayDecision(relay.issue_id);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const decision = relay.pending_b2_decision;
  const chosen = choice || (note.trim() ? "custom" : "");
  const options = useMemo(
    () =>
      [...(decision?.options ?? [])].sort(
        (a, b) => Number(b.recommended) - Number(a.recommended),
      ),
    [decision?.options],
  );
  const blockedTitle =
    decision?.title || t(($) => $.relay.overview.no_blocked_reason);

  const submit = (input: ResolveIssueRelayDecisionInput) => {
    if (!decision || resolve.isPending) return;
    resolve
      .mutateAsync({ decisionId: decision.id, input })
      .then(
        () => {
          setChoice("");
          setNote("");
        },
        () => toast.error(t(($) => $.relay.action_failed)),
      );
  };

  return (
    <div
      className="min-w-0 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
      data-relay-overview-b2-item={relay.issue_id}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <AppLink
          href={paths.issueDetail(
            issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
          )}
          className="shrink-0 font-mono text-caption text-muted-foreground hover:text-foreground"
        >
          {relay.issue_identifier}
        </AppLink>
        <AppLink
          href={paths.issueDetail(
            issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
          )}
          className="min-w-0 truncate text-body font-medium hover:underline"
        >
          {relay.issue_title}
        </AppLink>
        <span className="shrink-0 rounded-full bg-foreground/5 px-1.5 py-0.5 font-mono text-caption text-muted-foreground">
          {t(($) => $.relay.overview.round_badge, {
            round: relay.round,
            total: relay.max_total_rounds,
          })}
        </span>
      </div>

      <div className="min-w-0 space-y-1">
        <p className="break-words text-body font-medium">{blockedTitle}</p>
        {decision?.context_summary && (
          <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">
            {decision.context_summary}
          </p>
        )}
        {!decision && relay.blocked_reason && (
          <p className="flex min-w-0 items-start gap-1.5 text-caption text-warning">
            <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{relay.blocked_reason}</span>
          </p>
        )}
      </div>

      {decision && (
        <>
          {options.length > 0 && (
            <div
              className="flex min-w-0 flex-wrap gap-1.5"
              role="group"
              aria-label={t(($) => $.relay.options_label)}
            >
              {options.map((option) => (
                <Button
                  key={option.id}
                  type="button"
                  size="xs"
                  variant={choice === option.id ? "default" : "outline"}
                  aria-pressed={choice === option.id}
                  data-testid={`relay-overview-option-${option.id}`}
                  onClick={() => setChoice(option.id)}
                >
                  {decisionOptionText(option)}
                  {option.recommended && (
                    <span className="rounded-full bg-background/20 px-1.5 py-0.5 text-caption">
                      {t(($) => $.relay.recommended_badge)}
                    </span>
                  )}
                </Button>
              ))}
            </div>
          )}
          <Input
            className="h-8"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            aria-label={t(($) => $.relay.custom_option_label)}
            placeholder={t(($) => $.relay.custom_option_placeholder)}
          />
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              data-testid="relay-overview-approve"
              disabled={!chosen || resolve.isPending}
              onClick={() =>
                submit({
                  chosen_option: chosen,
                  resolution_note: note.trim(),
                  override: false,
                })
              }
            >
              {resolve.isPending ? (
                <Loader2 className="animate-spin motion-reduce:animate-none" />
              ) : (
                <Play />
              )}
              {t(($) => $.relay.approve_and_resume)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-relay-overview-accept-approved
              disabled={resolve.isPending}
              onClick={() =>
                submit({
                  chosen_option: "approve_as_is",
                  resolution_note: note.trim(),
                  override: false,
                  accept_approved: true,
                })
              }
            >
              <Check />
              {t(($) => $.relay.accept_approved)}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function RelayB1Row({
  relay,
  decision,
}: {
  relay: WorkspaceRelaySummary;
  decision: RelayDecision;
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const resolve = useResolveIssueRelayDecision(relay.issue_id);
  const [overriding, setOverriding] = useState(false);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const statusLabel =
    decision.status === "pending"
      ? t(($) => $.relay.stages.b1_pending)
      : decision.status === "overridden"
        ? t(($) => $.relay.overridden_badge)
        : decision.decision_source === "human"
          ? t(($) => $.relay.source_human)
          : t(($) => $.relay.source_lead);
  // The decision endpoint only reopens a resolved B1 while the run accepts a
  // person's answer; other stages are settlement-only.
  const canOverride =
    decision.status === "resolved" &&
    ["coding", "b1_pending", "b2_blocked", "failed"].includes(relay.stage);
  const options = useMemo(
    () =>
      [...decision.options].sort(
        (a, b) => Number(b.recommended) - Number(a.recommended),
      ),
    [decision.options],
  );
  const chosen = choice || (note.trim() ? "custom" : "");

  const submitOverride = () => {
    if (!chosen || resolve.isPending) return;
    resolve
      .mutateAsync({
        decisionId: decision.id,
        input: { chosen_option: chosen, resolution_note: note.trim(), override: true },
      })
      .then(
        () => {
          setOverriding(false);
          setChoice("");
          setNote("");
        },
        () => toast.error(t(($) => $.relay.action_failed)),
      );
  };

  return (
    <div
      className="min-w-0 space-y-1 rounded-md border bg-background/60 px-2.5 py-2 text-caption"
      data-relay-overview-b1-item={decision.id}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <AppLink
          href={paths.issueDetail(
            issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
          )}
          className="shrink-0 font-mono text-caption text-muted-foreground hover:text-foreground"
        >
          {relay.issue_identifier}
        </AppLink>
        <AppLink
          href={paths.issueDetail(
            issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
          )}
          className="min-w-0 truncate font-medium hover:underline"
        >
          {relay.issue_title}
        </AppLink>
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">
          {statusLabel}
        </span>
        {canOverride && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ml-auto"
            data-testid={`relay-overview-b1-override-${decision.id}`}
            onClick={() => setOverriding((value) => !value)}
          >
            {t(($) => $.relay.override_button)}
          </Button>
        )}
      </div>
      <p className="min-w-0 break-words font-medium">{decision.title}</p>
      {decision.context_summary && (
        <p className="whitespace-pre-wrap break-words text-muted-foreground">
          {decision.context_summary}
        </p>
      )}
      {decision.chosen_option && (
        <p className="min-w-0 break-words">
          <span className="text-muted-foreground">{t(($) => $.relay.options_label)}: </span>
          {decision.chosen_option}
        </p>
      )}
      {decision.resolution_note && (
        <p className="min-w-0 break-words text-muted-foreground">
          {decision.resolution_note}
        </p>
      )}
      {overriding && canOverride && (
        <div className="space-y-2 border-t pt-2">
          {options.length > 0 && (
            <div
              className="flex min-w-0 flex-wrap gap-1.5"
              role="group"
              aria-label={t(($) => $.relay.options_label)}
            >
              {options.map((option) => (
                <Button
                  key={option.id}
                  type="button"
                  size="xs"
                  variant={choice === option.id ? "default" : "outline"}
                  aria-pressed={choice === option.id}
                  data-testid={`relay-overview-b1-option-${option.id}`}
                  onClick={() => setChoice(option.id)}
                >
                  {decisionOptionText(option)}
                </Button>
              ))}
            </div>
          )}
          <Input
            className="h-8"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            aria-label={t(($) => $.relay.custom_option_label)}
            placeholder={t(($) => $.relay.custom_option_placeholder)}
          />
          <Button
            type="button"
            size="xs"
            data-testid="relay-overview-b1-override-confirm"
            disabled={!chosen || resolve.isPending}
            onClick={submitOverride}
          >
            {resolve.isPending ? (
              <Loader2 className="animate-spin motion-reduce:animate-none" />
            ) : (
              <Play />
            )}
            {t(($) => $.relay.override_confirm)}
          </Button>
        </div>
      )}
    </div>
  );
}

function OverviewSection({
  title,
  empty,
  testId,
  toolbar,
  footer,
  children,
}: {
  title: string;
  empty: string;
  testId: string;
  toolbar?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const hasChildren = Children.count(children) > 0;
  return (
    <section className="min-w-0 space-y-2" data-testid={testId}>
      <h3 className="text-label font-medium">{title}</h3>
      {toolbar}
      {hasChildren ? (
        <div className="min-w-0 space-y-1.5">{children}</div>
      ) : (
        <p className="text-caption text-muted-foreground">{empty}</p>
      )}
      {footer}
    </section>
  );
}

function isPendingApprovedDelivery(relay: WorkspaceRelaySummary): boolean {
  return relay.stage === "approved" && relay.delivery?.status === "pending_review";
}

/** Human-only bulk sign-off for approved relays still awaiting delivery confirmation. */
function RelayBatchDeliverControl({ relays }: { relays: readonly WorkspaceRelaySummary[] }) {
  const { t } = useT("issues");
  const batchDeliver = useBatchMarkRelaysDelivered();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [snapshotRelays, setSnapshotRelays] = useState<WorkspaceRelaySummary[]>([]);

  const pendingDeliveryRelays = useMemo(
    () => relays.filter(isPendingApprovedDelivery),
    [relays],
  );

  const effectiveTargets = useMemo(() => {
    if (batchDeliver.isPending) return snapshotRelays;
    if (snapshotRelays.length === 0) return pendingDeliveryRelays;
    const idSet = new Set(snapshotRelays.map((relay) => relay.issue_id));
    return pendingDeliveryRelays.filter((relay) => idSet.has(relay.issue_id));
  }, [batchDeliver.isPending, pendingDeliveryRelays, snapshotRelays]);

  if (pendingDeliveryRelays.length === 0 && !confirmOpen) return null;

  const openConfirm = () => {
    if (pendingDeliveryRelays.length === 0 || batchDeliver.isPending) return;
    setSnapshotRelays(pendingDeliveryRelays);
    setConfirmOpen(true);
  };

  const handleConfirm = () => {
    if (batchDeliver.isPending || effectiveTargets.length === 0) return;
    const issueIds = effectiveTargets.map((relay) => relay.issue_id);
    setSnapshotRelays(effectiveTargets);
    // Attach toast + dialog close to the returned promise so closing or
    // unmounting the overview dialog mid-flight does not swallow the summary.
    batchDeliver.mutateAsync(issueIds).then(
      ({ succeeded, failed }) => {
        setConfirmOpen(false);
        setSnapshotRelays([]);
        if (failed.length === 0) {
          toast.success(
            t(($) => $.relay.overview.batch_deliver_success, {
              count: succeeded.length,
            }),
          );
        } else if (succeeded.length === 0) {
          toast.error(
            t(($) => $.relay.overview.batch_deliver_failed, {
              failed: failed.length,
            }),
          );
        } else {
          toast.warning(
            t(($) => $.relay.overview.batch_deliver_partial, {
              succeeded: succeeded.length,
              failed: failed.length,
            }),
          );
        }
      },
      () => {
        toast.error(t(($) => $.relay.overview.batch_deliver_error));
      },
    );
  };

  const targetIdentifiers = effectiveTargets
    .map((relay) => relay.issue_identifier)
    .join(", ");

  return (
    <>
      {pendingDeliveryRelays.length > 0 && (
        <div className="flex min-w-0 shrink-0 items-center justify-end">
          <Button
            type="button"
            size="sm"
            variant="default"
            data-testid="relay-batch-deliver-btn"
            disabled={batchDeliver.isPending}
            onClick={openConfirm}
          >
            <CheckCheck className="size-3.5" />
            {t(($) => $.relay.overview.batch_deliver_button, {
              count: pendingDeliveryRelays.length,
            })}
          </Button>
        </div>
      )}
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          if (batchDeliver.isPending) return;
          setConfirmOpen(next);
          if (!next) setSnapshotRelays([]);
        }}
      >
        <AlertDialogContent data-testid="relay-batch-deliver-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t(($) => $.relay.overview.batch_deliver_confirm_title, {
                count: effectiveTargets.length,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(($) => $.relay.overview.batch_deliver_confirm_description, {
                identifiers: targetIdentifiers,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={batchDeliver.isPending}
              data-testid="relay-batch-deliver-cancel"
            >
              {t(($) => $.relay.overview.batch_deliver_confirm_cancel)}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="default"
              disabled={batchDeliver.isPending || effectiveTargets.length === 0}
              aria-busy={batchDeliver.isPending}
              data-testid="relay-batch-deliver-confirm"
              onClick={handleConfirm}
            >
              {batchDeliver.isPending ? (
                <Loader2 className="animate-spin motion-reduce:animate-none" />
              ) : (
                <CheckCheck />
              )}
              {t(($) => $.relay.overview.batch_deliver_confirm_action, {
                count: effectiveTargets.length,
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Header entry points: the B2 quick filter and the overview panel trigger. */
export function RelayHeaderControls() {
  const wsId = useWorkspaceId();
  const { t } = useT("issues");
  const { relays, b2BlockedCount, isPending, isError } = useWorkspaceRelayMap(wsId);
  const b2BlockedFilter = useViewStore((s) => s.b2BlockedFilter);
  const toggleB2BlockedFilter = useViewStore((s) => s.toggleB2BlockedFilter);
  const [open, setOpen] = useState(false);
  const boardSettled = !isPending && !isError;
  // A pending or failed board must not flash "B2 Decisions (0)"; the active
  // filter still keeps its own control visible so it can be turned off.
  const showFilter = b2BlockedFilter || (boardSettled && b2BlockedCount > 0);
  const showOverview = relays.length > 0;
  if (!showFilter && !showOverview) return null;

  return (
    <>
      {showFilter && (
        <Button
          type="button"
          size="sm"
          variant={b2BlockedFilter ? "default" : "outline"}
          data-testid="relay-b2-filter-btn"
          aria-pressed={b2BlockedFilter}
          aria-label={t(($) => $.relay.overview.b2_filter, { count: b2BlockedCount })}
          className="h-7 shrink-0 gap-1.5 px-2"
          onClick={toggleB2BlockedFilter}
        >
          <Shield className="size-3.5" />
          <span className="hidden md:inline">
            {t(($) => $.relay.overview.b2_filter, { count: b2BlockedCount })}
          </span>
        </Button>
      )}
      {showOverview && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="relay-overview-btn"
            className="h-7 shrink-0 gap-1.5 px-2"
            onClick={() => setOpen(true)}
          >
            <ListChecks className="size-3.5" />
            <span className="hidden md:inline">{t(($) => $.relay.overview.button)}</span>
          </Button>
          <RelayOverviewDialog open={open} onOpenChange={setOpen} wsId={wsId} />
        </>
      )}
    </>
  );
}

export type RelayCommandCenterView =
  | "list"
  | "pipeline"
  | "queue"
  | "digest"
  | "analytics"
  | "mission"
  | "manager";

const RELAY_COMMAND_CENTER_VIEW_SET = new Set<string>([
  "list",
  "pipeline",
  "queue",
  "digest",
  "analytics",
  "mission",
  "manager",
]);

export function parseRelayCommandCenterView(
  value: string | null | undefined,
): RelayCommandCenterView {
  return value && RELAY_COMMAND_CENTER_VIEW_SET.has(value)
    ? (value as RelayCommandCenterView)
    : "list";
}

type RelayListStageFilter =
  | "all"
  | "active"
  | "b2"
  | "delivery"
  | "approved"
  | "failed";

const RELAY_LIST_PAGE_SIZE = 15;
const RELAY_PROJECT_FILTER_ALL = "all";
const RELAY_PROJECT_FILTER_NONE = "__none__";

function isClosedPausedRelay(relay: WorkspaceRelaySummary): boolean {
  return (
    relay.stage === "paused" &&
    (relay.issue_status === "done" || relay.issue_status === "cancelled")
  );
}

function isActionableB2Relay(relay: WorkspaceRelaySummary): boolean {
  return (
    (relay.stage === "b2_blocked" || relay.pending_b2_count > 0) &&
    !isClosedPausedRelay(relay)
  );
}

function isPriorityRelay(relay: WorkspaceRelaySummary): boolean {
  if (isClosedPausedRelay(relay)) {
    return false;
  }
  return (
    (relay.stage !== "approved" && relay.stage !== "failed") ||
    relay.pending_b2_count > 0 ||
    isPendingApprovedDelivery(relay)
  );
}

function matchesRelayStageFilter(
  relay: WorkspaceRelaySummary,
  filter: RelayListStageFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return relay.stage !== "approved" && relay.stage !== "failed";
    case "b2":
      return isActionableB2Relay(relay);
    case "delivery":
      return isPendingApprovedDelivery(relay);
    case "approved":
      return relay.stage === "approved";
    case "failed":
      return relay.stage === "failed";
  }
}

export interface RelayCommandCenterBodyProps {
  wsId: string;
  mode?: "dialog" | "page";
  viewMode?: RelayCommandCenterView;
  onViewModeChange?: (view: RelayCommandCenterView) => void;
  /** Controls lazy health query; defaults to true in page mode. */
  enabled?: boolean;
  /** Called in dialog mode when navigating to the full-width /relay page. */
  onOpenFullPage?: () => void;
  /** Title node (e.g. DialogTitle in dialog mode, h1 in page mode). */
  title?: ReactNode;
  /** Description node beneath the title. */
  description?: ReactNode;
}

/**
 * Compact WS status badge with manual reconnect button for the relay command
 * center header. Renders nothing while connected or outside `WSProvider`.
 */
export function RelayWSStatusIndicator() {
  const { i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const ws = useOptionalWS();
  const status = useOptionalWSStatus();

  if (!status || status === "connected") {
    return null;
  }

  const label =
    status === "reconnecting"
      ? isZh
        ? "实时同步重连中"
        : "Reconnecting"
      : status === "connecting"
        ? isZh
          ? "正在连接实时同步"
          : "Connecting"
        : isZh
          ? "实时同步已断开"
          : "Realtime disconnected";
  const reconnectLabel = isZh ? "立即重连" : "Reconnect now";
  const toneClass =
    status === "offline"
      ? "border-destructive/40 bg-destructive/10 text-destructive"
      : status === "reconnecting"
        ? "border-warning/40 bg-warning/10 text-warning"
        : "border-border bg-muted/60 text-muted-foreground";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="relay-ws-status-indicator"
      data-ws-status={status}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-caption ${toneClass}`}
    >
      {status === "offline" ? (
        <WifiOff aria-hidden className="size-3 shrink-0" />
      ) : status === "reconnecting" ? (
        <RefreshCw
          aria-hidden
          className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
        />
      ) : (
        <Loader2
          aria-hidden
          className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
        />
      )}
      <span>{label}</span>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="h-5 px-1.5 text-caption text-current hover:bg-background/40 hover:text-current"
        disabled={!ws?.reconnect}
        data-testid="relay-ws-reconnect-btn"
        onClick={() => ws?.reconnect?.()}
      >
        {reconnectLabel}
      </Button>
    </div>
  );
}

/**
 * Shared 8+2 Command Center body reused by both the overview dialog and the
 * full-width `/{ws}/relay` route.
 */
export function RelayCommandCenterBody({
  wsId,
  mode = "page",
  viewMode: controlledViewMode,
  onViewModeChange,
  enabled = true,
  onOpenFullPage,
  title,
  description,
}: RelayCommandCenterBodyProps) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const paths = useWorkspacePaths();
  const { relays } = useWorkspaceRelayMap(wsId);
  const { metrics } = useWorkspaceRelayMetrics(wsId);
  const { health } = useWorkspaceRelayHealth(wsId, { enabled });

  const [internalViewMode, setInternalViewMode] =
    useState<RelayCommandCenterView>("list");
  const viewMode = controlledViewMode ?? internalViewMode;
  const setViewMode = (next: RelayCommandCenterView) => {
    if (controlledViewMode === undefined) {
      setInternalViewMode(next);
    }
    onViewModeChange?.(next);
  };

  const [stageFilter, setStageFilter] = useState<RelayListStageFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>(RELAY_PROJECT_FILTER_ALL);
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(RELAY_LIST_PAGE_SIZE);

  const projectOptions = useMemo(() => {
    const map = new Map<string, string>();
    let hasUnassigned = false;
    for (const relay of relays) {
      if (relay.project_id) {
        if (!map.has(relay.project_id)) {
          map.set(relay.project_id, relay.project_title || relay.project_id);
        }
      } else {
        hasUnassigned = true;
      }
    }
    const projects = Array.from(map.entries())
      .map(([id, title]) => ({ id, title }))
      .sort((a, b) => a.title.localeCompare(b.title));
    return { projects, hasUnassigned };
  }, [relays]);

  const projectSelectItems = useMemo(
    () => [
      { value: RELAY_PROJECT_FILTER_ALL, label: isZh ? "全部项目" : "All projects" },
      ...projectOptions.projects.map((p) => ({ value: p.id, label: p.title })),
      ...(projectOptions.hasUnassigned
        ? [{ value: RELAY_PROJECT_FILTER_NONE, label: isZh ? "无项目" : "No project" }]
        : []),
    ],
    [isZh, projectOptions],
  );

  // Normalize stale selections when realtime updates or cleanup remove the
  // last relay for the chosen project (or hide the Select altogether).
  const effectiveProjectFilter = useMemo(
    () =>
      projectOptions.projects.length > 0 &&
      projectSelectItems.some((item) => item.value === projectFilter)
        ? projectFilter
        : RELAY_PROJECT_FILTER_ALL,
    [projectOptions.projects.length, projectSelectItems, projectFilter],
  );

  const b2Relays = useMemo(
    () => relays.filter(isActionableB2Relay),
    [relays],
  );
  const b1Rows = useMemo(
    () =>
      relays.flatMap((relay) =>
        relay.b1_decisions.map((decision) => ({ relay, decision })),
      ),
    [relays],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const { ordered: filteredRelays, priorityCount } = useMemo(() => {
    const priority: WorkspaceRelaySummary[] = [];
    const rest: WorkspaceRelaySummary[] = [];
    for (const relay of relays) {
      if (!matchesRelayStageFilter(relay, stageFilter)) continue;
      if (effectiveProjectFilter === RELAY_PROJECT_FILTER_NONE) {
        if (relay.project_id) continue;
      } else if (
        effectiveProjectFilter !== RELAY_PROJECT_FILTER_ALL &&
        relay.project_id !== effectiveProjectFilter
      ) {
        continue;
      }
      if (
        normalizedQuery &&
        !relay.issue_identifier.toLowerCase().includes(normalizedQuery) &&
        !relay.issue_title.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      if (isPriorityRelay(relay)) {
        priority.push(relay);
      } else {
        rest.push(relay);
      }
    }
    return { ordered: [...priority, ...rest], priorityCount: priority.length };
  }, [relays, stageFilter, effectiveProjectFilter, normalizedQuery]);

  // Keep every active, B2-blocked, or pending-delivery relay visible regardless of page size.
  const effectiveLimit = Math.max(visibleCount, priorityCount);
  const displayedRelays = filteredRelays.slice(0, effectiveLimit);
  const remainingCount = filteredRelays.length - displayedRelays.length;

  const stageFilterOptions: ReadonlyArray<{
    id: RelayListStageFilter;
    label: string;
  }> = [
    { id: "all", label: isZh ? "全部" : "All" },
    { id: "active", label: isZh ? "活跃" : "Active" },
    { id: "b2", label: isZh ? "待决 B2" : "B2" },
    { id: "delivery", label: isZh ? "待签收" : "Delivery" },
    { id: "approved", label: isZh ? "已通过" : "Approved" },
    { id: "failed", label: isZh ? "失败" : "Failed" },
  ];
  const managerViewLabel = isZh ? "管理 AI" : "Manager";

  const headerInner = (
    <>
      <div
        className={`flex flex-wrap items-start justify-between gap-2 ${
          mode === "dialog" ? "pr-6" : ""
        }`}
      >
        <div className="min-w-0 space-y-1">
          {title}
          {description}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <RelayWSStatusIndicator />
          <div
            className="inline-flex min-w-0 flex-wrap items-center gap-0.5 rounded-md border bg-muted/40 p-0.5"
            role="group"
            aria-label={t(($) => $.relay.overview.view.label)}
            data-testid="relay-overview-view-toggle"
          >
            <Button
              type="button"
              size="xs"
              variant={viewMode === "list" ? "default" : "ghost"}
              aria-pressed={viewMode === "list"}
              data-testid="relay-overview-view-list"
              onClick={() => setViewMode("list")}
            >
              <List className="size-3.5" />
              {t(($) => $.relay.overview.view.list)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "pipeline" ? "default" : "ghost"}
              aria-pressed={viewMode === "pipeline"}
              data-testid="relay-overview-view-pipeline"
              onClick={() => setViewMode("pipeline")}
            >
              <Workflow className="size-3.5" />
              {t(($) => $.relay.overview.view.pipeline)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "queue" ? "default" : "ghost"}
              aria-pressed={viewMode === "queue"}
              data-testid="relay-overview-view-queue"
              onClick={() => setViewMode("queue")}
            >
              <ListOrdered className="size-3.5" />
              {t(($) => $.relay.overview.view.queue)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "digest" ? "default" : "ghost"}
              aria-pressed={viewMode === "digest"}
              data-testid="relay-overview-view-digest"
              onClick={() => setViewMode("digest")}
            >
              <Newspaper className="size-3.5" />
              {t(($) => $.relay.overview.view.digest)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "analytics" ? "default" : "ghost"}
              aria-pressed={viewMode === "analytics"}
              data-testid="relay-overview-view-analytics"
              onClick={() => setViewMode("analytics")}
            >
              <BarChart3 className="size-3.5" />
              {t(($) => $.relay.overview.view.analytics)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "mission" ? "default" : "ghost"}
              aria-pressed={viewMode === "mission"}
              data-testid="relay-overview-view-mission"
              onClick={() => setViewMode("mission")}
            >
              <Monitor className="size-3.5" />
              {t(($) => $.relay.overview.view.mission)}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={viewMode === "manager" ? "default" : "ghost"}
              aria-pressed={viewMode === "manager"}
              data-testid="relay-overview-view-manager"
              onClick={() => setViewMode("manager")}
            >
              <Bot className="size-3.5" />
              {managerViewLabel}
            </Button>
          </div>
          {mode === "dialog" && (
            <AppLink
              href={paths.relay()}
              data-testid="relay-overview-open-full-page"
              onClick={onOpenFullPage}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border bg-background px-2 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <Maximize2 aria-hidden className="size-3.5" />
              <span>{isZh ? "全屏打开" : "Open Full Page"}</span>
            </AppLink>
          )}
        </div>
      </div>
      <RelayBatchDeliverControl relays={relays} />
    </>
  );

  const filterGroupLabel = isZh ? "按阶段筛选接力" : "Filter relays by stage";
  const searchPlaceholder = isZh ? "搜索编号或标题…" : "Search identifier or title…";
  const searchLabel = isZh ? "搜索接力" : "Search relays";

  const allSectionToolbar = (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <div
        className="flex min-w-0 flex-wrap items-center gap-1"
        role="group"
        aria-label={filterGroupLabel}
        data-testid="relay-list-stage-filter"
      >
        {stageFilterOptions.map((option) => (
          <Button
            key={option.id}
            type="button"
            size="xs"
            variant={stageFilter === option.id ? "default" : "outline"}
            aria-pressed={stageFilter === option.id}
            data-testid={`relay-list-filter-${option.id}`}
            onClick={() => {
              setStageFilter(option.id);
              setVisibleCount(RELAY_LIST_PAGE_SIZE);
            }}
          >
            {option.label}
          </Button>
        ))}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {projectOptions.projects.length > 0 && (
          <Select
            items={projectSelectItems}
            value={effectiveProjectFilter}
            onValueChange={(value) => {
              if (typeof value === "string") {
                setProjectFilter(value);
                setVisibleCount(RELAY_LIST_PAGE_SIZE);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="h-7 w-full max-w-44"
              aria-label={t(($) => $.relay.overview.project_filter_label)}
              data-testid="relay-list-project-filter"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projectSelectItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Input
          type="search"
          value={searchQuery}
          onChange={(event) => {
            setSearchQuery(event.target.value);
            setVisibleCount(RELAY_LIST_PAGE_SIZE);
          }}
          placeholder={searchPlaceholder}
          aria-label={searchLabel}
          className="h-7 w-full sm:max-w-56"
          data-testid="relay-list-search"
        />
      </div>
    </div>
  );

  return (
    <>
      {mode === "dialog" ? (
        <DialogHeader className="shrink-0 gap-2">{headerInner}</DialogHeader>
      ) : (
        <header className="shrink-0 space-y-2 border-b px-6 py-4">
          {headerInner}
        </header>
      )}
      <div
        className={
          mode === "dialog"
            ? "min-h-0 flex-1 space-y-5 overflow-y-auto pr-1"
            : "min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5"
        }
      >
        {viewMode === "pipeline" ? (
          <RelayPipelineGraph relays={relays} />
        ) : viewMode === "queue" ? (
          <RelayQueuePanel wsId={wsId} />
        ) : viewMode === "digest" ? (
          <RelayDigestPanel wsId={wsId} relays={relays} metrics={metrics ?? null} />
        ) : viewMode === "analytics" ? (
          <RelayAnalyticsPanel wsId={wsId} />
        ) : viewMode === "mission" ? (
          <RelayMissionControlWall wsId={wsId} />
        ) : viewMode === "manager" ? (
          <RelayManagerConsole wsId={wsId} />
        ) : (
          <>
            {health && <RelayHealthPanel health={health} />}
            {metrics && <RelayMetricsPanel metrics={metrics} />}

            <OverviewSection
              title={t(($) => $.relay.overview.b2_section)}
              empty={t(($) => $.relay.overview.empty_b2)}
              testId="relay-overview-b2-section"
            >
              {b2Relays.map((relay) => (
                <RelayB2Item key={relay.id} relay={relay} />
              ))}
            </OverviewSection>

            <OverviewSection
              title={t(($) => $.relay.overview.b1_section)}
              empty={t(($) => $.relay.overview.empty_b1)}
              testId="relay-overview-b1-section"
            >
              {b1Rows.map(({ relay, decision }) => (
                <RelayB1Row key={decision.id} relay={relay} decision={decision} />
              ))}
            </OverviewSection>

            <OverviewSection
              title={t(($) => $.relay.overview.all_section)}
              empty={
                relays.length === 0
                  ? t(($) => $.relay.overview.empty_all)
                  : isZh
                    ? "没有匹配的接力记录。"
                    : "No relays match the current filter."
              }
              testId="relay-overview-all-section"
              toolbar={allSectionToolbar}
              footer={
                remainingCount > 0 ? (
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-testid="relay-list-show-more"
                      onClick={() =>
                        setVisibleCount(
                          (prev) => Math.max(prev, priorityCount) + RELAY_LIST_PAGE_SIZE,
                        )
                      }
                    >
                      {isZh
                        ? `显示更多（还有 ${remainingCount} 条）`
                        : `Show more (${remainingCount} remaining)`}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-testid="relay-list-show-all"
                      onClick={() => setVisibleCount(filteredRelays.length)}
                    >
                      {isZh ? "展开全部" : "Show all"}
                    </Button>
                  </div>
                ) : undefined
              }
            >
              {displayedRelays.map((relay) => (
                <div
                  key={relay.id}
                  className="flex min-w-0 items-center gap-2 rounded-md border px-2.5 py-2 text-caption"
                  data-relay-overview-run={relay.id}
                >
                  <AppLink
                    href={paths.issueDetail(
                      issueRouteRef({ id: relay.issue_id, identifier: relay.issue_identifier }),
                    )}
                    className="min-w-0 truncate hover:underline"
                  >
                    <span className="font-mono text-muted-foreground">
                      {relay.issue_identifier}
                    </span>{" "}
                    {relay.issue_title}
                  </AppLink>
                  {relay.project_title && (
                    <span
                      className="max-w-36 shrink-0 truncate rounded-full border bg-muted/40 px-1.5 py-0.5 text-caption text-muted-foreground"
                      title={relay.project_title}
                      data-testid={`relay-overview-project-${relay.id}`}
                    >
                      {relay.project_title}
                    </span>
                  )}
                  {relay.active_task && (
                    <span
                      className="flex max-w-48 shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-caption text-muted-foreground"
                      title={relay.active_task.work_dir ?? undefined}
                      aria-label={t(($) => $.relay.overview.active_task)}
                      data-testid={`relay-overview-active-task-${relay.id}`}
                    >
                      <span>{relay.active_task.status}</span>
                      {relay.active_task.branch_name && (
                        <span className="truncate">{relay.active_task.branch_name}</span>
                      )}
                    </span>
                  )}
                  <span className="ml-auto shrink-0">
                    <IssueRelayBadge relay={relay} />
                  </span>
                  {relay.last_summary && (
                    <span className="hidden min-w-0 truncate text-muted-foreground md:block">
                      {relay.last_summary}
                    </span>
                  )}
                </div>
              ))}
            </OverviewSection>
          </>
        )}
      </div>
    </>
  );
}

/**
 * Workspace-wide relay board: B2 approvals can be resolved in place, the
 * Lead's B1 trail is auditable, and every run stays one click from its issue.
 */
export function RelayOverviewDialog({
  open,
  onOpenChange,
  wsId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  wsId: string;
}) {
  const { t } = useT("issues");
  const [viewMode, setViewMode] = useState<RelayCommandCenterView>("list");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={`flex flex-col ${
          viewMode === "mission"
            ? "max-h-[90%] sm:max-w-5xl"
            : viewMode === "pipeline"
              ? "max-h-[85%] sm:max-w-4xl"
              : viewMode === "digest" ||
                  viewMode === "analytics" ||
                  viewMode === "manager"
                ? "max-h-[85%] sm:max-w-3xl"
                : "max-h-[85%] sm:max-w-2xl"
        }`}
      >
        <RelayCommandCenterBody
          wsId={wsId}
          mode="dialog"
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          enabled={open}
          onOpenFullPage={() => onOpenChange(false)}
          title={<DialogTitle>{t(($) => $.relay.overview.title)}</DialogTitle>}
          description={<DialogDescription>{t(($) => $.relay.overview.description)}</DialogDescription>}
        />
      </DialogContent>
    </Dialog>
  );
}

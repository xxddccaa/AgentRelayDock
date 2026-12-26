"use client";

import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  ListChecks,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Shield,
  ShieldCheck,
  Sparkles,
  Users,
  Workflow,
  XCircle,
} from "@multica/ui/icons";
import type {
  Agent,
  AgentRuntime,
  AgentTask,
  DispatchIssueRelayDualReviewInput,
  IssueBlocker,
  RelayDecision,
  RelayDelivery,
  RelayRun,
  ResolveIssueRelayDecisionInput,
} from "@multica/core/types";
import {
  useDispatchIssueRelayDualReview,
  usePauseIssueRelay,
  useResolveIssueRelayDecision,
  useResumeIssueRelay,
  useUpdateIssueRelayDelivery,
} from "@multica/core/issues/mutations";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../../common/actor-avatar";
import { useT } from "../../i18n";
import { IssueRelayCostMeter } from "./issue-relay-cost-meter";
import {
  DeliverySummary,
  IssueRelayDetails,
  buildDeliverySummaryMarkdown,
} from "./issue-relay-details";
import {
  parseDiffStatFiles,
  relayAgentMeta,
  sanitizeDirtyFileEntry,
  sanitizeDisplayText,
  useStageLabel,
} from "./issue-relay-meta";
import { RelayStartForm } from "./issue-relay-start-form";
import { IssueWorkflowFlow } from "./issue-workflow-flow";

const ACTIVE_STAGES = new Set(["coding", "reviewing", "b1_pending", "full_testing"]);
const RESTARTABLE_STAGES = new Set(["paused", "approved", "failed", "b2_blocked", "queued_dependency"]);

export function isRelayActive(stage: string): boolean {
  return ACTIVE_STAGES.has(stage);
}

export function canRestartRelay(stage: string): boolean {
  return RESTARTABLE_STAGES.has(stage);
}

/** Ids of options are the wire values; labels are display copy from the server. */
function optionText(option: { id: string; label: string }): string {
  return option.label ? `${option.id} — ${option.label}` : option.id;
}

export function IssueRelayPanel({ issueId, wsId, run, decisions, agents, runtimes = [], tasks = [], blockers = [], marker }: {
  issueId: string;
  /** Optional workspace id used to read guardrail budget settings when available. */
  wsId?: string;
  run: RelayRun;
  decisions: RelayDecision[];
  agents: Agent[];
  /** Workspace runtimes, used to show each role's CLI provider. */
  runtimes?: AgentRuntime[];
  /** Issue runs, used for the relay-only execution timeline. */
  tasks?: AgentTask[];
  /** The issue's direct prerequisites, offered when restarting the relay. */
  blockers?: IssueBlocker[];
  /** Marks the workbench container when no P1 task body renders below it. */
  marker?: string;
}) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const stageLabel = useStageLabel();
  const [reconfiguring, setReconfiguring] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [dualReviewOpen, setDualReviewOpen] = useState(false);
  // The server only sets this while the run is actually in the round-9 review;
  // deriving it from the round alone would show the pill during coding too.
  const fresh = run.force_fresh_session;
  const pendingB2 = decisions.filter((d) => d.category === "b2" && d.status === "pending");
  const b1 = decisions.filter((d) => d.category === "b1");
  // A decision can only be resolved from stages the decision endpoint accepts;
  // showing Override anywhere else offers a guaranteed 409.
  const canResolveDecisions = ["coding", "b1_pending", "b2_blocked", "failed"].includes(run.stage);
  const dualReviewCandidates = useMemo(
    () => agents.filter(
      (agent) =>
        !agent.archived_at &&
        Boolean(agent.runtime_id) &&
        agent.id !== run.coder_agent_id &&
        agent.id !== run.reviewer_agent_id,
    ),
    [agents, run.coder_agent_id, run.reviewer_agent_id],
  );
  const canDualReview = run.stage !== "queued_dependency" && dualReviewCandidates.length > 0;

  return (
    <section
      aria-label={t(($) => $.relay.configure_title)}
      data-relay-panel=""
      data-relay-workbench={marker}
      className="mt-3 min-w-0 space-y-2 rounded-lg border bg-muted/30 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-relay-stage={run.stage}>
          <span className="rounded-full border px-2 py-0.5 text-caption font-medium" data-relay-stage-label>
            {stageLabel(run.stage)}
          </span>
          <span className="rounded-full bg-foreground/5 px-2 py-0.5 font-mono text-caption" data-testid="relay-round-badge">
            {t(($) => $.relay.round_badge, { round: run.round, total: run.max_total_rounds })}
          </span>
          {fresh && (
            <span className="flex items-center gap-1 rounded-full border border-info/40 px-2 py-0.5 text-caption text-info" data-relay-fresh>
              <Sparkles aria-hidden className="size-3" />{t(($) => $.relay.fresh_diff_hint)}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <RelayAgent label={t(($) => $.relay.coder_label)} agentId={run.coder_agent_id}
            agents={agents} runtimes={runtimes} />
          <RelayAgent label={t(($) => $.relay.reviewer_label)} agentId={run.reviewer_agent_id}
            agents={agents} runtimes={runtimes} />
          {run.lead_agent_id && (
            <RelayAgent label={t(($) => $.relay.lead_label)} agentId={run.lead_agent_id}
              agents={agents} runtimes={runtimes} />
          )}
        </div>
        <Button type="button" size="xs" variant="ghost" data-relay-details-toggle
          aria-expanded={detailsOpen} onClick={() => setDetailsOpen((value) => !value)}>
          {detailsOpen ? <ChevronDown /> : <ChevronRight />}
          <Workflow />{t(($) => $.relay.details_toggle)}
        </Button>
        <IssueRelayCostMeter issueId={issueId} wsId={wsId} tasks={tasks} run={run} />
        <RelayActions issueId={issueId} run={run} hasPendingB2={pendingB2.length > 0}
          canDualReview={canDualReview} dualReviewOpen={dualReviewOpen} dualReviewTriggerLabel={dualReviewCopy(isZh).trigger}
          onToggleDualReview={() => setDualReviewOpen((v) => !v)}
          onReconfigure={() => setReconfiguring((v) => !v)} />
      </div>

      <IssueWorkflowFlow key={run.id} mode="relay" run={run} decisions={decisions} tasks={tasks} />

      {dualReviewOpen && (
        <div
          className="min-w-0 rounded-md border bg-background/80 p-3 shadow-xs"
          data-testid="relay-dual-review-panel"
          data-relay-dual-review
        >
          {dualReviewCandidates.length > 0 ? (
            <DualReviewForm
              issueId={issueId}
              agents={agents}
              runtimes={runtimes}
              candidates={dualReviewCandidates}
              isZh={isZh}
              onDone={() => setDualReviewOpen(false)}
            />
          ) : (
            <DualReviewEmptyState isZh={isZh} onDone={() => setDualReviewOpen(false)} />
          )}
        </div>
      )}

      {detailsOpen && (
        <div className="min-w-0 border-t pt-2" data-relay-details>
          <IssueRelayDetails run={run} agents={agents} runtimes={runtimes} tasks={tasks} />
        </div>
      )}

      {(run.blocked_reason || run.last_summary) && (
        <div className="min-w-0 space-y-1 border-t pt-2 text-caption" data-relay-summary>
          {run.blocked_reason && (
            <p className="flex min-w-0 items-start gap-1.5 text-warning">
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                <span className="font-medium">{t(($) => $.relay.blocked_reason_label)}: </span>{run.blocked_reason}
              </span>
            </p>
          )}
          {run.last_summary && (
            <p className="min-w-0 break-words text-muted-foreground">
              <span className="font-medium text-foreground">{t(($) => $.relay.last_summary_label)}: </span>{run.last_summary}
            </p>
          )}
        </div>
      )}

      {(run.waiting_on_blockers?.length ?? 0) > 0 && (
        <div className="min-w-0 space-y-1 border-t pt-2 text-caption" data-relay-waiting-blockers>
          <div className="flex items-center gap-1.5 font-medium">
            <Workflow aria-hidden className="size-3.5 shrink-0" />
            {t(($) => $.relay.waiting_blockers_title)}
          </div>
          <ul className="min-w-0 space-y-0.5">
            {(run.waiting_on_blockers ?? []).map((blocker) => (
              <li key={blocker.issue_id} data-relay-waiting-blocker
                className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="shrink-0 font-mono">{blocker.identifier}</span>
                <span className="min-w-0 max-w-full truncate text-foreground">{blocker.title}</span>
                <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">
                  {blocker.status}
                </span>
                {blocker.relay_stage && (
                  <span className="shrink-0 text-muted-foreground">· {stageLabel(blocker.relay_stage)}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {reconfiguring && (
        <div className="border-t pt-2" data-relay-reconfigure>
          <RelayStartForm issueId={issueId} agents={agents} runtimes={runtimes} run={run} blockers={blockers}
            onDone={() => setReconfiguring(false)} />
        </div>
      )}

      {run.delivery && <DeliveryCard issueId={issueId} run={run} delivery={run.delivery} />}

      {pendingB2.map((decision) => (
        <B2DecisionCard key={decision.id} issueId={issueId} decision={decision} />
      ))}
      {b1.length > 0 && <B1DecisionLog issueId={issueId} decisions={b1} canOverride={canResolveDecisions} />}
    </section>
  );
}

/** The structured Git handoff an approved run carries; a person signs it off. */
function DeliveryCard({ issueId, run, delivery }: { issueId: string; run: RelayRun; delivery: RelayDelivery }) {
  const { t, i18n } = useT("issues");
  const isZh = (i18n?.language ?? "en").toLowerCase().startsWith("zh");
  const stageLabel = useStageLabel();
  const { getActorName } = useActorName();
  const update = useUpdateIssueRelayDelivery(issueId);
  const [note, setNote] = useState("");
  const [summaryOpen, setSummaryOpen] = useState(false);
  const pendingReview = delivery.status === "pending_review";
  const isDelivered = run.stage === "approved" && delivery.status === "delivered";
  const deliveredCopy = isZh ? DELIVERED_UX_COPY.zh : DELIVERED_UX_COPY.en;
  const statusLabel = delivery.status === "delivered"
    ? t(($) => $.relay.delivery.delivered_badge)
    : delivery.status === "dismissed"
      ? t(($) => $.relay.delivery.dismissed_badge)
      : t(($) => $.relay.delivery.pending_badge);
  const shortCommit = delivery.commit_sha ? delivery.commit_sha.slice(0, 7) : "";
  const confirmerName = delivery.delivered_by_user_id
    ? getActorName("member", delivery.delivered_by_user_id)
    : null;
  const copySummary = async () => {
    const markdown = buildDeliverySummaryMarkdown(run, delivery, stageLabel(run.stage), isZh);
    try {
      await navigator.clipboard.writeText(markdown);
      toast.success(t(($) => $.relay.details.delivery_copied));
    } catch (error) {
      console.error("copy delivery summary failed", error);
      toast.error(t(($) => $.relay.details.delivery_copy_failed));
    }
  };
  const settle = (action: "mark_delivered" | "dismiss") => {
    if (update.isPending) return;
    update.mutateAsync({ action, note: note.trim() || undefined }).then(
      () => setNote(""),
      () => toast.error(t(($) => $.relay.delivery.action_failed)),
    );
  };
  return (
    <div data-testid="relay-delivery-card" data-relay-delivery-status={delivery.status}
      className="min-w-0 space-y-2 rounded-md border bg-background/60 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-label font-medium">
        <GitBranch aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 break-words">{t(($) => $.relay.delivery.title)}</span>
        <span data-relay-delivery-badge
          className={cn(
            "shrink-0 rounded-full border px-1.5 py-0.5 text-caption",
            pendingReview ? "border-info/40 bg-info/10 text-info" : "text-muted-foreground",
          )}>
          {statusLabel}
        </span>
        {isDelivered && (
          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="relay-delivered-copy-summary"
              onClick={() => void copySummary()}
            >
              <Copy />
              {deliveredCopy.copySummary}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={summaryOpen ? "secondary" : "outline"}
              data-testid="relay-delivered-expand"
              aria-expanded={summaryOpen}
              onClick={() => setSummaryOpen((value) => !value)}
            >
              {summaryOpen ? <ChevronDown /> : <ChevronRight />}
              {summaryOpen ? deliveredCopy.collapse : deliveredCopy.expand}
            </Button>
          </div>
        )}
      </div>
      {isDelivered && summaryOpen && (
        <DeliverySummary run={run} delivery={delivery} />
      )}
      <dl className="grid min-w-0 gap-x-3 gap-y-1 text-caption sm:grid-cols-2">
        <DeliveryField label={t(($) => $.relay.delivery.branch_label)} value={delivery.branch} mono />
        <DeliveryField label={t(($) => $.relay.delivery.commit_label)} value={shortCommit} mono
          title={delivery.commit_sha || undefined} />
        <DeliveryField label={t(($) => $.relay.delivery.tests_label)} value={delivery.test_summary}
          className="sm:col-span-2" testId="relay-delivery-tests" />
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-muted-foreground">{t(($) => $.relay.delivery.diff_stat_label)}</dt>
          <dd className="mt-0.5 min-w-0">
            <DeliveryDiffStat diffStat={delivery.diff_stat} />
          </dd>
        </div>
      </dl>
      {delivery.diff_preview?.trim() && (
        <DeliveryDiffPreview diffPreview={delivery.diff_preview} />
      )}
      {delivery.dirty_files.length > 0 && (
        <div data-relay-delivery-dirty
          className="flex min-w-0 items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-caption text-warning">
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <div className="min-w-0">
            <span className="font-medium">
              {t(($) => $.relay.delivery.dirty_badge, { count: delivery.dirty_files.length })}
            </span>
            <ul className="mt-0.5 space-y-0.5 font-mono">
              {delivery.dirty_files.map((file, index) => (
                <li key={`${index}-${file}`} className="break-all">{sanitizeDirtyFileEntry(file)}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {!pendingReview && (delivery.delivered_by_user_id || delivery.note) && (
        <p data-testid="relay-delivery-note" data-relay-delivery-note
          className="min-w-0 whitespace-pre-wrap break-words text-caption text-muted-foreground">
          {confirmerName && (
            <span>
              {delivery.status === "dismissed"
                ? t(($) => $.relay.delivery.dismissed_by, { name: confirmerName })
                : t(($) => $.relay.delivery.settled_by, { name: confirmerName })}
            </span>
          )}
          {delivery.note && <span>{confirmerName ? " · " : ""}{delivery.note}</span>}
        </p>
      )}
      {pendingReview && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-relay-delivery-actions>
          <Input className="h-8 min-w-40 flex-1" value={note} onChange={(event) => setNote(event.target.value)}
            aria-label={t(($) => $.relay.delivery.note_label)}
            placeholder={t(($) => $.relay.delivery.note_placeholder)} />
          <Button type="button" size="xs" disabled={update.isPending} onClick={() => settle("mark_delivered")}>
            {update.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Check />}
            {t(($) => $.relay.delivery.mark_delivered)}
          </Button>
          <Button type="button" size="xs" variant="outline" disabled={update.isPending} onClick={() => settle("dismiss")}>
            <XCircle />{t(($) => $.relay.delivery.dismiss)}
          </Button>
        </div>
      )}
    </div>
  );
}

function DeliveryDiffStat({ diffStat }: { diffStat: string }) {
  const { t } = useT("issues");
  const [expanded, setExpanded] = useState(true);
  const [mode, setMode] = useState<"files" | "raw">("files");
  const parsed = useMemo(() => parseDiffStatFiles(diffStat), [diffStat]);
  const safeRaw = useMemo(() => sanitizeDisplayText(diffStat), [diffStat]);

  if (!diffStat.trim()) {
    return <span className="text-muted-foreground">{t(($) => $.relay.delivery.unknown)}</span>;
  }

  if (!parsed) {
    return (
      <pre data-testid="relay-delivery-diff"
        className="whitespace-pre-wrap break-words font-mono text-caption text-foreground">
        {safeRaw}
      </pre>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(safeRaw);
      toast.success(t(($) => $.relay.delivery.diff_copied));
    } catch (error) {
      console.error("copy diff stat failed", error);
      toast.error(t(($) => $.relay.delivery.diff_copy_failed));
    }
  };

  return (
    <div className="min-w-0 space-y-1.5 rounded-md border bg-muted/20 px-2 py-1.5" data-relay-diff-structured>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button type="button" size="xs" variant="ghost" data-relay-diff-toggle
          aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? <ChevronDown /> : <ChevronRight />}
          <span className="font-medium">
            {t(($) => $.relay.delivery.diff_files, { count: parsed.fileCount })}
          </span>
        </Button>
        {parsed.totalInsertions !== null && (
          <span className="font-mono text-caption tabular-nums text-success">+{parsed.totalInsertions}</span>
        )}
        {parsed.totalDeletions !== null && (
          <span className="font-mono text-caption tabular-nums text-destructive">-{parsed.totalDeletions}</span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button type="button" size="xs" variant="ghost" data-relay-diff-mode-toggle
            onClick={() => {
              setExpanded(true);
              setMode((current) => (current === "files" ? "raw" : "files"));
            }}>
            {mode === "files"
              ? t(($) => $.relay.delivery.diff_show_raw)
              : t(($) => $.relay.delivery.diff_show_files)}
          </Button>
          <Button type="button" size="xs" variant="ghost" data-relay-diff-copy onClick={() => void copy()}>
            <Copy />{t(($) => $.relay.delivery.diff_copy)}
          </Button>
        </div>
      </div>

      {expanded && mode === "raw" && (
        <pre data-testid="relay-delivery-diff"
          className="max-h-48 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-sm border bg-background/60 px-2 py-1.5 font-mono text-caption text-foreground">
          {safeRaw}
        </pre>
      )}

      {expanded && mode === "files" && (
        <div data-relay-diff-list className="min-w-0 space-y-1">
          <ul className="min-w-0 space-y-1">
            {parsed.files.map((file, index) => (
              <li key={`${index}-${file.path}`} data-relay-diff-file
                className="flex min-w-0 items-center gap-2 rounded-sm bg-background/60 px-2 py-1 font-mono text-caption">
                <FileText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-foreground" title={file.path}>
                  {file.path}
                </span>
                {file.binary ? (
                  <span className="shrink-0 rounded-full border px-1.5 text-micro text-muted-foreground">
                    {t(($) => $.relay.delivery.diff_binary)}
                  </span>
                ) : (
                  <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
                    <span className="text-muted-foreground">{file.changes ?? 0}</span>
                    <span
                      aria-label={`+${file.additions} -${file.deletions}`}
                      className="flex h-1.5 w-16 overflow-hidden rounded-full bg-muted"
                    >
                      {file.addRatio > 0 && (
                        <span className="h-full bg-success" style={{ width: `${file.addRatio * 100}%` }} />
                      )}
                      {file.deleteRatio > 0 && (
                        <span className="h-full bg-destructive" style={{ width: `${file.deleteRatio * 100}%` }} />
                      )}
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
          {parsed.summary && (
            <p className="px-1 font-mono text-caption text-muted-foreground">{parsed.summary}</p>
          )}
        </div>
      )}
    </div>
  );
}

type UnifiedDiffLineKind = "header" | "hunk" | "add" | "del" | "context";

function classifyUnifiedDiffLine(line: string): UnifiedDiffLineKind {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("Binary files ")
  ) {
    return "header";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

function DeliveryDiffPreview({ diffPreview }: { diffPreview: string }) {
  const { t } = useT("issues");
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => {
    const rawLines = diffPreview.replace(/\r\n/g, "\n").split("\n");
    return rawLines.map((raw) => {
      const kind = classifyUnifiedDiffLine(raw);
      // Only scrub file headers so source code paths like /api/v1/items stay intact.
      const text = kind === "header" ? sanitizeDisplayText(raw) : raw;
      return { kind, text };
    });
  }, [diffPreview]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lines.map((line) => line.text).join("\n"));
      toast.success(t(($) => $.relay.delivery.diff_preview_copied));
    } catch (error) {
      console.error("copy code diff failed", error);
      toast.error(t(($) => $.relay.delivery.diff_preview_copy_failed));
    }
  };

  return (
    <div className="min-w-0 space-y-1.5 rounded-md border bg-muted/20 px-2 py-1.5" data-relay-diff-preview>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button type="button" size="xs" variant="ghost" data-relay-diff-preview-toggle
          aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? <ChevronDown /> : <ChevronRight />}
          <span className="font-medium">{t(($) => $.relay.delivery.diff_preview_toggle)}</span>
        </Button>
        {open && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button type="button" size="xs" variant="ghost" data-relay-diff-preview-copy
              onClick={() => void copy()}>
              <Copy />{t(($) => $.relay.delivery.diff_preview_copy)}
            </Button>
            <Button type="button" size="xs" variant="ghost" data-relay-diff-preview-collapse
              onClick={() => setOpen(false)}>
              {t(($) => $.relay.delivery.diff_preview_collapse)}
            </Button>
          </div>
        )}
      </div>

      {open && (
        <div
          data-testid="relay-delivery-diff-preview"
          className="max-h-96 min-w-0 overflow-auto rounded-sm border bg-background/80 py-1 font-mono text-caption"
        >
          {lines.map((line, index) => (
            <div
              key={index}
              data-diff-line={line.kind}
              className={cn(
                "min-h-[1.25em] whitespace-pre px-2",
                line.kind === "header" && "bg-muted/40 font-semibold text-foreground",
                line.kind === "hunk" && "bg-info/10 text-info",
                line.kind === "add" && "bg-success/10 text-success",
                line.kind === "del" && "bg-destructive/10 text-destructive",
                line.kind === "context" && "text-foreground/90",
              )}
            >
              {line.text || " "}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function DeliveryField({ label, value, mono, className, title, testId }: {
  label: string;
  value: string;
  mono?: boolean;
  className?: string;
  title?: string;
  testId?: string;
}) {
  const { t } = useT("issues");
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-muted-foreground">{label}</dt>
      {/* git diff --stat and test summaries arrive as multi-line text; without
          pre-wrap the browser folds them into one unreadable line. */}
      <dd data-testid={testId} title={title}
        className={cn("whitespace-pre-wrap break-words text-foreground", mono && "font-mono")}>
        {value || <span className="text-muted-foreground">{t(($) => $.relay.delivery.unknown)}</span>}
      </dd>
    </div>
  );
}

function RelayAgent({ label, agentId, agents, runtimes }: {
  label: string;
  agentId: string;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const meta = relayAgentMeta(agentId, agents, runtimes);
  const runtimeTitle = [
    meta.runtimeName,
    meta.runtimeStatus === "online"
      ? t(($) => $.relay.details.runtime_online)
      : meta.runtimeStatus === "offline"
        ? t(($) => $.relay.details.runtime_offline)
        : undefined,
    meta.model,
    meta.thinkingLevel,
  ].filter(Boolean).join(" · ");
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground" data-relay-agent>
      <ActorAvatar actorType="agent" actorId={agentId} size="xs" />
      <span className="shrink-0">{label}:</span>
      <span className="max-w-32 truncate text-foreground">{getActorName("agent", agentId)}</span>
      {meta.summary && (
        <span data-relay-agent-runtime title={runtimeTitle || undefined}
          className="min-w-0 max-w-44 truncate rounded-full border px-1.5 py-0.5 font-mono text-caption">
          {meta.summary}
        </span>
      )}
    </span>
  );
}

function RelayActions({
  issueId,
  run,
  hasPendingB2,
  canDualReview,
  dualReviewOpen,
  dualReviewTriggerLabel,
  onToggleDualReview,
  onReconfigure,
}: {
  issueId: string;
  run: RelayRun;
  /** A pending B2 owns the resume action; its card renders Approve & Resume. */
  hasPendingB2: boolean;
  canDualReview: boolean;
  dualReviewOpen: boolean;
  dualReviewTriggerLabel: string;
  onToggleDualReview: () => void;
  onReconfigure: () => void;
}) {
  const { t } = useT("issues");
  const pause = usePauseIssueRelay(issueId);
  const resume = useResumeIssueRelay(issueId);
  const busy = pause.isPending || resume.isPending;
  const fail = () => toast.error(t(($) => $.relay.action_failed));

  return (
    <div className="ml-auto flex shrink-0 items-center gap-1" data-relay-actions>
      {canDualReview && (
        <Button
          type="button"
          size="xs"
          variant={dualReviewOpen ? "secondary" : "outline"}
          data-testid="relay-dual-review-trigger"
          aria-expanded={dualReviewOpen}
          onClick={onToggleDualReview}
        >
          <Users />
          {dualReviewTriggerLabel}
        </Button>
      )}
      {isRelayActive(run.stage) && (
        <Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => { pause.mutateAsync().then(undefined, fail); }}>
          {pause.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Pause />}
          {t(($) => $.relay.pause_button)}
        </Button>
      )}
      {run.can_resume && !hasPendingB2 && (
        <Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => { resume.mutateAsync().then(undefined, fail); }}>
          {resume.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Play />}
          {t(($) => $.relay.resume_button)}
        </Button>
      )}
      {canRestartRelay(run.stage) && (
        <Button type="button" size="xs" variant="ghost" onClick={onReconfigure}>
          <RotateCcw />{t(($) => $.relay.restart_button)}
        </Button>
      )}
    </div>
  );
}

const DUAL_REVIEW_NOTE_MAX_LENGTH = 1200;

const DELIVERED_UX_COPY = {
  zh: {
    expand: "展开交付与 Diff",
    collapse: "收起交付与 Diff",
    copySummary: "复制交付摘要",
  },
  en: {
    expand: "View Delivery & Diff",
    collapse: "Hide Delivery & Diff",
    copySummary: "Copy Delivery",
  },
} as const;

const DUAL_REVIEW_COPY = {
  zh: {
    trigger: "交叉会审",
    title: "独立交叉会审",
    reviewerLabel: "副评审智能体",
    noteLabel: "重点审查关注点",
    notePlaceholder: "输入重点审查关注点（可选）",
    submit: "派发会审",
    cancel: "取消",
    noCandidates: "当前没有可用的第三位副评审智能体（需未归档且已绑定运行环境）。",
    successToast: "已派发交叉会审任务（独立干净会话）",
    errorToast: "派发交叉会审失败",
  },
  en: {
    trigger: "Dual Review",
    title: "Independent Dual Review",
    reviewerLabel: "Secondary reviewer",
    noteLabel: "Dual review note",
    notePlaceholder: "Review focus areas (optional)",
    submit: "Request review",
    cancel: "Cancel",
    noCandidates: "No eligible third agent is available for dual review (must be active and bound to a runtime).",
    successToast: "Dual review dispatched in a fresh session",
    errorToast: "Could not dispatch dual review",
  },
} as const;

function dualReviewCopy(isZh: boolean) {
  return isZh ? DUAL_REVIEW_COPY.zh : DUAL_REVIEW_COPY.en;
}

function DualReviewEmptyState({ isZh, onDone }: { isZh: boolean; onDone: () => void }) {
  const copy = dualReviewCopy(isZh);
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center gap-1.5 text-label font-medium">
        <ShieldCheck aria-hidden className="size-4 shrink-0" />
        <span>{copy.title}</span>
      </div>
      <p className="text-caption text-muted-foreground">{copy.noCandidates}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={onDone}>
          {copy.cancel}
        </Button>
      </div>
    </div>
  );
}

function DualReviewForm({
  issueId,
  agents,
  runtimes,
  candidates,
  isZh,
  onDone,
}: {
  issueId: string;
  agents: readonly Agent[];
  runtimes: readonly AgentRuntime[];
  candidates: readonly Agent[];
  isZh: boolean;
  onDone: () => void;
}) {
  const copy = dualReviewCopy(isZh);
  const dispatch = useDispatchIssueRelayDualReview(issueId);
  const [secondaryId, setSecondaryId] = useState("");
  const [note, setNote] = useState("");

  const selectedId = candidates.some((agent) => agent.id === secondaryId)
    ? secondaryId
    : candidates[0]?.id ?? "";

  const items = useMemo(
    () => candidates.map((agent) => {
      const meta = relayAgentMeta(agent.id, agents, runtimes);
      return { value: agent.id, label: agent.name, hint: meta.summary || undefined };
    }),
    [agents, candidates, runtimes],
  );

  const submit = () => {
    if (!selectedId || dispatch.isPending) return;
    const trimmedNote = note.trim();
    const body: DispatchIssueRelayDualReviewInput = trimmedNote
      ? { secondary_reviewer_agent_id: selectedId, note: trimmedNote }
      : { secondary_reviewer_agent_id: selectedId };
    // Attach follow-up UI and toasts to the request promise so they still
    // run if the panel unmounts before the dispatch settles.
    dispatch.mutateAsync(body).then(
      () => {
        setNote("");
        toast.success(copy.successToast);
        onDone();
      },
      (error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : copy.errorToast;
        toast.error(message);
      },
    );
  };

  return (
    <form className="min-w-0 space-y-2" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <div className="flex items-center gap-1.5 text-label font-medium">
        <ShieldCheck aria-hidden className="size-4 shrink-0" />
        <span>{copy.title}</span>
      </div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Select
          items={items}
          value={selectedId}
          onValueChange={(next) => setSecondaryId(String(next))}
          disabled={items.length === 0 || dispatch.isPending}
        >
          <SelectTrigger
            size="sm"
            className="w-full min-w-0"
            aria-label={copy.reviewerLabel}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} align="start">
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value} className="text-caption">
                <span className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate">{item.label}</span>
                  {item.hint && (
                    <span className="shrink-0 font-mono text-caption text-muted-foreground">{item.hint}</span>
                  )}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className="h-8 min-w-0"
          value={note}
          maxLength={DUAL_REVIEW_NOTE_MAX_LENGTH}
          disabled={dispatch.isPending}
          onChange={(event) => setNote(event.target.value)}
          aria-label={copy.noteLabel}
          placeholder={copy.notePlaceholder}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="xs" disabled={!selectedId || dispatch.isPending}>
          {dispatch.isPending
            ? <Loader2 className="animate-spin motion-reduce:animate-none" />
            : <ShieldCheck />}
          {copy.submit}
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onDone}>
          {copy.cancel}
        </Button>
      </div>
    </form>
  );
}

function DecisionOptionPicker({ decision, choice, onChoice, note, onNote }: {
  decision: RelayDecision;
  choice: string;
  onChoice: (value: string) => void;
  note: string;
  onNote: (value: string) => void;
}) {
  const { t } = useT("issues");
  // Recommended first: the scan order is the recommendation.
  const options = useMemo(
    () => [...decision.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)),
    [decision.options],
  );
  return (
    <div className="min-w-0 space-y-2">
      {options.length > 0 && (
        <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label={t(($) => $.relay.options_label)}>
          {options.map((option) => (
            <Button key={option.id} type="button" size="xs"
              variant={choice === option.id ? "default" : "outline"}
              aria-pressed={choice === option.id}
              onClick={() => onChoice(option.id)}>
              {optionText(option)}
              {option.recommended && (
                <span className="rounded-full bg-background/20 px-1.5 py-0.5 text-caption" data-recommended>
                  {t(($) => $.relay.recommended_badge)}
                </span>
              )}
            </Button>
          ))}
        </div>
      )}
      <Input className="h-8" value={note} onChange={(event) => onNote(event.target.value)}
        aria-label={t(($) => $.relay.custom_option_label)}
        placeholder={t(($) => $.relay.custom_option_placeholder)} />
    </div>
  );
}

function B2DecisionCard({ issueId, decision }: { issueId: string; decision: RelayDecision }) {
  const { t } = useT("issues");
  const resolve = useResolveIssueRelayDecision(issueId);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const chosen = choice || (note.trim() ? "custom" : "");

  const submit = (input: ResolveIssueRelayDecisionInput) => {
    if (resolve.isPending) return;
    resolve.mutateAsync({ decisionId: decision.id, input }).then(
      () => { setChoice(""); setNote(""); },
      () => toast.error(t(($) => $.relay.action_failed)),
    );
  };

  return (
    <div data-testid="relay-b2-card"
      className="min-w-0 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
      <div className="flex min-w-0 items-center gap-1.5 text-label font-medium text-destructive">
        <Shield aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 break-words">{t(($) => $.relay.b2_title)}</span>
      </div>
      <div className="min-w-0 space-y-1">
        <p className="break-words text-body font-medium">{decision.title}</p>
        {decision.context_summary && (
          <p className="whitespace-pre-wrap break-words text-caption text-muted-foreground">{decision.context_summary}</p>
        )}
      </div>
      <DecisionOptionPicker decision={decision} choice={choice} onChoice={setChoice} note={note} onNote={setNote} />
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button type="button" size="xs" disabled={!chosen || resolve.isPending}
          onClick={() => submit({ chosen_option: chosen, resolution_note: note.trim(), override: false })}>
          {resolve.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Play />}
          {t(($) => $.relay.approve_and_resume)}
        </Button>
        <Button type="button" size="xs" variant="outline" data-relay-accept-approved disabled={resolve.isPending}
          onClick={() => submit({
            chosen_option: "approve_as_is",
            resolution_note: note.trim(),
            override: false,
            accept_approved: true,
          })}>
          <Check />
          {t(($) => $.relay.accept_approved)}
        </Button>
      </div>
    </div>
  );
}

function B1DecisionLog({ issueId, decisions, canOverride }: {
  issueId: string;
  decisions: RelayDecision[];
  canOverride: boolean;
}) {
  const { t } = useT("issues");
  return (
    <div className="min-w-0 space-y-1.5 border-t pt-2" data-testid="relay-b1-log">
      <div className="flex items-center gap-1.5 text-label font-medium">
        <ListChecks aria-hidden className="size-4" />{t(($) => $.relay.b1_title)}
      </div>
      {decisions.map((decision) => (
        <B1DecisionRow key={decision.id} issueId={issueId} decision={decision} canOverride={canOverride} />
      ))}
    </div>
  );
}

function B1DecisionRow({ issueId, decision, canOverride }: {
  issueId: string;
  decision: RelayDecision;
  /** Only stages the decision endpoint accepts can carry a working Override. */
  canOverride: boolean;
}) {
  const { t } = useT("issues");
  const resolve = useResolveIssueRelayDecision(issueId);
  const [overriding, setOverriding] = useState(false);
  const [choice, setChoice] = useState("");
  const [note, setNote] = useState("");
  const pending = decision.status === "pending";
  const chosenNumber = decision.options.find((option) => option.id === decision.chosen_option);
  const chosenLabel = chosenNumber ? optionText(chosenNumber) : decision.chosen_option;
  const source = decision.decision_source === "human"
    ? t(($) => $.relay.source_human)
    : t(($) => $.relay.source_lead);
  const chosen = choice || (note.trim() ? "custom" : "");

  const submitOverride = () => {
    if (!chosen || resolve.isPending) return;
    resolve.mutateAsync({
      decisionId: decision.id,
      input: { chosen_option: chosen, resolution_note: note.trim(), override: true },
    }).then(
      () => setOverriding(false),
      () => toast.error(t(($) => $.relay.action_failed)),
    );
  };

  return (
    <div className="min-w-0 rounded-md border bg-background/60 px-2.5 py-2 text-caption" data-relay-b1-row>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 break-words font-medium">{decision.title}</span>
        {pending ? (
          <span data-relay-b1-pending className="shrink-0 rounded-full border border-info/40 bg-info/10 px-1.5 py-0.5 text-caption text-info">
            {t(($) => $.relay.stages.b1_pending)}
          </span>
        ) : (
          <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">{source}</span>
        )}
        {decision.status === "overridden" && (
          <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-caption text-muted-foreground">
            {t(($) => $.relay.overridden_badge)}
          </span>
        )}
        {decision.status === "resolved" && canOverride && (
          <Button type="button" size="xs" variant="ghost" className="ml-auto"
            onClick={() => setOverriding((v) => !v)}>
            {t(($) => $.relay.override_button)}
          </Button>
        )}
      </div>
      {decision.context_summary && (
        <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{decision.context_summary}</p>
      )}
      {chosenLabel && (
        <p className="mt-1 break-words">
          <span className="text-muted-foreground">{t(($) => $.relay.options_label)}: </span>{chosenLabel}
        </p>
      )}
      {decision.resolution_note && (
        <p className="mt-1 break-words text-muted-foreground">{decision.resolution_note}</p>
      )}
      {overriding && canOverride && (
        <div className="mt-2 space-y-2 border-t pt-2" data-relay-b1-override>
          <DecisionOptionPicker decision={decision} choice={choice} onChoice={setChoice} note={note} onNote={setNote} />
          <Button type="button" size="xs" disabled={!chosen || resolve.isPending} onClick={submitOverride}>
            {resolve.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <RotateCcw />}
            {t(($) => $.relay.override_confirm)}
          </Button>
        </div>
      )}
    </div>
  );
}

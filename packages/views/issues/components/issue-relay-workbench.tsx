"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  Copy,
  FolderOpen,
  GitBranch,
  Loader2,
  PenLine,
  RotateCcw,
  Send,
  Sparkles,
  Square,
} from "@multica/ui/icons";
import { dispatchReasonCode, errorCode } from "@multica/core/api";
import { useTaskMessages } from "@multica/core/chat/queries";
import { createSafeId } from "@multica/core/utils";
import { issueRelayOptions, issueTasksOptions } from "@multica/core/issues/queries";
import { issueKeys } from "@multica/core/issues/queries";
import { useCancelIssueRun, useCreateComment, useCreateTaskSupplement, useRerunIssueRun } from "@multica/core/issues/mutations";
import { isSteerableTask } from "@multica/core/issues/run-steering";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import { agentListOptions } from "@multica/core/workspace/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import type { AgentTask, IssueBlocker } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { TruncatedTooltip } from "@multica/ui/components/common/truncated-tooltip";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../../common/actor-avatar";
import { TranscriptButton } from "../../common/task-transcript";
import { useT } from "../../i18n";
import { compareActiveIssueTasks } from "./active-task-order";
import { computeRelayHeartbeat, formatRelayElapsedSeconds, relayHistoryTasks } from "./issue-relay-meta";
import { IssueRelayPanel } from "./issue-relay-panel";
import { IssueRelayStartBar } from "./issue-relay-start-form";
import { IssueWorkflowFlow, relayNeedsHistoryEvidence } from "./issue-workflow-flow";
import { TaskStatusIcon } from "./task-status-icon";
import { useStatusLabel } from "./task-run-labels";
import { TerminateTaskConfirmDialog } from "./terminate-task-confirm-dialog";

const LIVE_STATUSES: readonly AgentTask["status"][] = ["running", "dispatched", "waiting_local_directory", "queued"];
const TERMINAL_STATUSES: readonly AgentTask["status"][] = ["completed", "failed", "cancelled"];
const SHORT_SESSION_ID_LENGTH = 8;
const HEARTBEAT_TICK_MS = 1000;

/**
 * The run this issue's workbench describes: the one doing work now (running,
 * then starting, then queued), otherwise the most recently created one.
 */
export function pickWorkbenchTask(tasks: readonly AgentTask[]): AgentTask | undefined {
  const visible = tasks.filter((task) => !task.restricted);
  const active = visible.filter((task) => LIVE_STATUSES.includes(task.status)).toSorted(compareActiveIssueTasks);
  if (active[0]) return active[0];
  return visible.toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > SHORT_SESSION_ID_LENGTH ? sessionId.slice(0, SHORT_SESSION_ID_LENGTH) : sessionId;
}

function isTerminalTaskStatus(status: AgentTask["status"]): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function taskHandoffNote(task: AgentTask): string {
  const value = (task as unknown as Record<string, unknown>).handoff_note;
  return typeof value === "string" ? value : "";
}

function mergeProtocolResult(winner: unknown, supplement: unknown): unknown {
  if (winner === null || winner === undefined) return supplement;
  if (
    typeof winner === "object" && !Array.isArray(winner)
    && typeof supplement === "object" && supplement !== null && !Array.isArray(supplement)
  ) {
    return {
      ...(supplement as Record<string, unknown>),
      ...(winner as Record<string, unknown>),
    };
  }
  return winner;
}

/**
 * Timeline responses strip handoffs and protocol text, and the timeline and
 * history queries can observe different replicas. Fill evidence from history,
 * but never let a nonterminal row overwrite a terminal status. The winning
 * task snapshot owns lifecycle and session fields, including explicit clears;
 * history only supplies the protocol evidence timeline omits.
 */
function mergeRelayTaskEvidence(
  timeline: readonly AgentTask[],
  history: readonly AgentTask[],
): AgentTask[] {
  if (history.length === 0) return [...timeline];
  const timelineById = new Map(timeline.map((task) => [task.id, task]));
  const historyIds = new Set(history.map((task) => task.id));
  return [
    ...history.map((full) => {
      const current = timelineById.get(full.id);
      return current ? mergeMatchedRelayTask(current, full) : full;
    }),
    ...timeline.filter((task) => !historyIds.has(task.id)),
  ];
}

function mergeMatchedRelayTask(current: AgentTask, full: AgentTask): AgentTask {
  const timelineTerminal = isTerminalTaskStatus(current.status);
  const historyTerminal = isTerminalTaskStatus(full.status);
  const historyLeads = historyTerminal && !timelineTerminal;
  const winner = historyLeads ? full : current;
  const supplement = historyLeads ? current : full;
  const handoffNote = taskHandoffNote(winner) || taskHandoffNote(supplement);
  const merged: AgentTask & { handoff_note?: string } = {
    ...winner,
    status: winner.status,
    completed_at: timelineTerminal
      ? (current.completed_at ?? full.completed_at)
      : historyTerminal
        ? (full.completed_at ?? current.completed_at)
        : null,
    result: mergeProtocolResult(winner.result, supplement.result),
  };
  if (handoffNote) merged.handoff_note = handoffNote;
  return merged;
}

/**
 * After a stage transition stops the history query, cached history still beats
 * a stale live timeline row for the same task until the timeline catches up.
 */
function preserveRelayTerminalEvidence(
  timeline: readonly AgentTask[],
  history: readonly AgentTask[],
): AgentTask[] {
  if (history.length === 0) return [...timeline];
  const historyById = new Map(history.map((task) => [task.id, task]));
  return timeline.map((current) => {
    const full = historyById.get(current.id);
    if (!full || !isTerminalTaskStatus(full.status) || isTerminalTaskStatus(current.status)) {
      return current;
    }
    return mergeMatchedRelayTask(current, full);
  });
}

export function IssueRelayWorkbench({ issueId, blockers = [] }: { issueId: string; blockers?: IssueBlocker[] }) {
  // Keyed by issue only: a steer draft has to outlive the run that ended
  // under it, so it must not reset when the workbench switches runs.
  return <IssueWorkbench key={issueId} issueId={issueId} blockers={blockers} />;
}

/** Sending a steer is only possible while the run still takes extra input. */
function steerTarget(task: AgentTask | undefined): task is AgentTask {
  return task !== undefined && task.status === "running" && isSteerableTask(task);
}

function IssueWorkbench({ issueId, blockers }: { issueId: string; blockers: IssueBlocker[] }) {
  const wsId = useWorkspaceId();
  const { data: tasks } = useQuery(issueTasksOptions(issueId));
  const { data: relay } = useQuery(issueRelayOptions(issueId));
  const { data: agentRows = [] } = useQuery(agentListOptions(wsId));
  const { data: runtimes = [] } = useQuery({ ...runtimeListOptions(wsId), enabled: !!wsId });
  const activeAgents = useMemo(() => agentRows.filter((agent) => !agent.archived_at), [agentRows]);
  const run = relay?.run ?? null;
  const decisions = relay?.decisions ?? [];
  const needsHistoryEvidence = run !== null && relayNeedsHistoryEvidence(run);
  const { data: historyTasks } = useQuery({
    ...issueTasksOptions(issueId, false, "history"),
    enabled: needsHistoryEvidence,
  });
  const relayHistory = useMemo(
    () => (run ? relayHistoryTasks(historyTasks ?? [], run) : []),
    [run, historyTasks],
  );
  const workflowTasks = useMemo(() => {
    if (!run) return tasks ?? [];
    if (needsHistoryEvidence) return mergeRelayTaskEvidence(tasks ?? [], relayHistory);
    return preserveRelayTerminalEvidence(tasks ?? [], relayHistory);
  }, [run, needsHistoryEvidence, tasks, relayHistory]);
  const task = useMemo(() => pickWorkbenchTask(workflowTasks), [workflowTasks]);
  const visibleTasks = useMemo(
    () => workflowTasks.filter((candidate) => !candidate.restricted),
    [workflowTasks],
  );
  const canStart = activeAgents.length >= 2;
  const [draft, setDraft] = useState("");
  // One id per draft keeps a resend after a lost response idempotent; editing
  // the text starts a new draft so a changed message is never swallowed.
  const requestId = useRef<string | null>(null);
  const [undelivered, setUndelivered] = useState(false);

  if (!task && !run) {
    // A brand-new issue can start the 8+2 relay directly; with fewer than two
    // runnable agents there is nothing to offer, so the workbench stays hidden.
    if (!canStart) return null;
    return <IssueRelayStartBar issueId={issueId} agents={activeAgents} runtimes={runtimes} blockers={blockers} />;
  }
  if (!task) {
    if (!run) return null;
    return (
      <IssueRelayPanel issueId={issueId} run={run} decisions={decisions}
        agents={agentRows} runtimes={runtimes} tasks={workflowTasks} blockers={blockers} marker="relay" />
    );
  }
  const pending = draft.trim() !== "";
  const steerable = steerTarget(task);
  const updateDraft = (text: string) => {
    requestId.current = null;
    setDraft(text);
  };
  return (
    <>
      {run ? (
        <IssueRelayPanel issueId={issueId} run={run} decisions={decisions} agents={agentRows}
          runtimes={runtimes} tasks={workflowTasks} blockers={blockers} />
      ) : canStart ? (
        <IssueRelayStartBar issueId={issueId} agents={activeAgents} runtimes={runtimes} blockers={blockers} />
      ) : null}
      {!run && visibleTasks.length >= 1 && (
        <IssueWorkflowFlow
          mode={visibleTasks.length >= 2 ? "chain" : "single"}
          tasks={visibleTasks}
          className="mt-3"
        />
      )}
      {/* Keyed by run: the panel belongs to one run, so its stop confirmation,
          cancel state and open transcript must not carry over to the next one. */}
      <WorkbenchBody
        key={task.id}
        issueId={issueId}
        task={task}
        steerable={steerable}
        draft={draft}
        onDraftChange={updateDraft}
        onSteerSent={() => { requestId.current = null; setUndelivered(false); setDraft(""); }}
        onSteerUndelivered={() => setUndelivered(true)}
        requestId={requestId}
        showUndelivered={!steerable && pending}
        undelivered={undelivered}
        onDismissDraft={() => { setUndelivered(false); setDraft(""); }}
      />
    </>
  );
}

interface WorkbenchBodyProps {
  issueId: string;
  task: AgentTask;
  steerable: boolean;
  draft: string;
  onDraftChange: (text: string) => void;
  onSteerSent: () => void;
  onSteerUndelivered: () => void;
  requestId: { current: string | null };
  showUndelivered: boolean;
  undelivered: boolean;
  onDismissDraft: () => void;
}

function WorkbenchBody({ issueId, task, steerable, draft, onDraftChange, onSteerSent, onSteerUndelivered, requestId, showUndelivered, undelivered, onDismissDraft }: WorkbenchBodyProps) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const agentName = getActorName("agent", task.agent_id);
  const statusLabel = useStatusLabel(task.status);
  const live = LIVE_STATUSES.includes(task.status);
  const terminal = isTerminalTaskStatus(task.status);
  const workDir = task.relative_durable_work_dir ?? task.relative_work_dir;

  return (
    <section
      aria-label={t(($) => $.relay_workbench.label)}
      data-relay-workbench={task.id}
      className="mt-3 min-w-0 space-y-2 rounded-lg border bg-muted/30 px-3 py-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <ActorAvatar actorType="agent" actorId={task.agent_id} size="sm" />
          <TruncatedTooltip content={agentName} focusable>
            <span className="max-w-40 truncate text-body font-medium">{agentName}</span>
          </TruncatedTooltip>
          <span className="flex shrink-0 items-center gap-1.5 text-label text-muted-foreground" role="status" data-workbench-status>
            {live ? <Loader2 aria-hidden className="size-3.5 text-info motion-safe:animate-spin" /> : <TaskStatusIcon status={task.status} />}
            {statusLabel}
          </span>
          {task.workflow_step && (
            <span className="shrink-0 rounded-full border px-2 py-0.5 text-caption text-muted-foreground" data-workbench-step>
              {task.workflow_step}
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <TranscriptButton
            task={task}
            agentName={agentName}
            isLive={task.status === "running"}
            title={t(($) => $.relay_workbench.transcript)}
            className="size-7"
          />
          {live && <StopControl issueId={issueId} task={task} />}
          {terminal && <RerunControls issueId={issueId} task={task} />}
        </div>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-label text-muted-foreground">
        {workDir && (
          <span className="flex min-w-0 items-center gap-1.5" data-workbench-workdir>
            <FolderOpen aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{t(($) => $.relay_workbench.workdir)}</span>
            <TruncatedTooltip content={workDir} focusable>
              <span className="max-w-72 truncate font-mono text-caption">{workDir}</span>
            </TruncatedTooltip>
          </span>
        )}
        {task.branch_name && (
          <span className="flex min-w-0 items-center gap-1.5" data-workbench-branch>
            <GitBranch aria-hidden className="size-3.5 shrink-0" />
            <span className="sr-only">{t(($) => $.relay_workbench.branch)}</span>
            <TruncatedTooltip content={task.branch_name} focusable>
              <span className="max-w-60 truncate font-mono text-caption">{task.branch_name}</span>
            </TruncatedTooltip>
          </span>
        )}
        <SessionContinuity task={task} />
      </div>

      {task.status === "running" && !task.restricted && <RelayHeartbeatBar task={task} />}

      {steerable && (
        <SteerInput
          issueId={issueId}
          task={task}
          draft={draft}
          onDraftChange={onDraftChange}
          onSent={onSteerSent}
          onUndelivered={onSteerUndelivered}
          requestId={requestId}
        />
      )}
      {showUndelivered && (
        <UndeliveredDraft
          issueId={issueId}
          text={draft}
          undelivered={undelivered}
          onDismiss={onDismissDraft}
          onPosted={onSteerSent}
        />
      )}
    </section>
  );
}

function RelayHeartbeatBar({ task }: { task: AgentTask }) {
  const { t } = useT("issues");
  const { data: messages, isError } = useTaskMessages(task.id, true, true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), HEARTBEAT_TICK_MS);
    return () => clearInterval(timer);
  }, [task.id]);

  // Suppress idle wait and stale warnings while messages are still loading or
  // failed to load so we never falsely report an active run as silent.
  const loadedMessages = isError ? undefined : messages;
  const heartbeat = useMemo(
    () => computeRelayHeartbeat(task, loadedMessages, nowMs),
    [task, loadedMessages, nowMs],
  );

  if (heartbeat.elapsedSeconds === null) return null;

  const elapsedLabel = formatRelayElapsedSeconds(heartbeat.elapsedSeconds) ?? "0s";
  const idleLabel = heartbeat.idleSeconds !== null
    ? (formatRelayElapsedSeconds(heartbeat.idleSeconds) ?? "0s")
    : null;

  return (
    <div
      data-workbench-heartbeat={task.id}
      data-heartbeat-stale={heartbeat.stale ? "true" : undefined}
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border px-2 py-1 text-caption tabular-nums",
        heartbeat.stale
          ? "border-warning/40 bg-warning/10 text-warning"
          : "bg-background/60 text-muted-foreground",
      )}
    >
      {heartbeat.stale
        ? <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
        : <Activity aria-hidden className="size-3.5 shrink-0 text-info" />}
      <span data-heartbeat-elapsed>
        {t(($) => $.relay_workbench.heartbeat_elapsed, { duration: elapsedLabel })}
      </span>
      {idleLabel !== null && (
        <>
          <span aria-hidden>·</span>
          <span data-heartbeat-idle>
            {heartbeat.hasEvent
              ? t(($) => $.relay_workbench.heartbeat_last_event, { duration: idleLabel })
              : t(($) => $.relay_workbench.heartbeat_no_output, { duration: idleLabel })}
          </span>
        </>
      )}
      {heartbeat.stale && (
        <span data-heartbeat-warning role="status" className="font-medium">
          {t(($) => $.relay_workbench.heartbeat_stale)}
        </span>
      )}
    </div>
  );
}

function SessionContinuity({ task }: { task: AgentTask }) {
  const { t } = useT("issues");
  const sessionId = task.session_id;

  const copy = async () => {
    if (!sessionId) return;
    try {
      await navigator.clipboard.writeText(sessionId);
      toast.success(t(($) => $.relay_workbench.session_copied));
    } catch (error) {
      console.error("copy session id failed", error);
      toast.error(t(($) => $.relay_workbench.session_copy_failed));
    }
  };

  return (
    <>
      {sessionId && (
        <span className="flex shrink-0 items-center gap-1" data-workbench-session>
          <span className="sr-only">{t(($) => $.relay_workbench.session)}</span>
          <span className="font-mono text-caption">{shortSessionId(sessionId)}</span>
          <IconButton size="icon-xs" variant="ghost" className="text-muted-foreground"
            label={t(($) => $.relay_workbench.session_copy)} onClick={() => void copy()}>
            <Copy className="size-3" />
          </IconButton>
        </span>
      )}
      {(task.session_mode === "fresh" || task.session_mode === "resumed") && (
        <span className="flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-caption" data-workbench-continuity>
          <Sparkles aria-hidden className="size-3" />
          {task.session_mode === "fresh" ? t(($) => $.relay_workbench.session_fresh) : t(($) => $.relay_workbench.session_resumed)}
        </span>
      )}
      {task.session_rollout_missing && (
        <Tooltip>
          <TooltipTrigger render={<span tabIndex={0}
            className="flex shrink-0 items-center gap-1 rounded-full border border-warning/40 px-2 py-0.5 text-caption text-warning"
            data-workbench-rollout-missing />}>
            <AlertTriangle aria-hidden className="size-3" />
            {t(($) => $.relay_workbench.rollout_missing)}
          </TooltipTrigger>
          <TooltipContent>{t(($) => $.relay_workbench.rollout_missing_hint)}</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

function StopControl({ issueId, task }: { issueId: string; task: AgentTask }) {
  const { t } = useT("issues");
  const [confirm, setConfirm] = useState(false);
  const cancel = useCancelIssueRun(issueId);
  const stopping = cancel.isPending || cancel.isSuccess;
  return (
    <>
      <Button type="button" size="xs" variant="outline" disabled={stopping} onClick={() => setConfirm(true)}>
        {stopping ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Square />}
        {stopping ? t(($) => $.inline_run.stopping) : t(($) => $.inline_run.stop)}
      </Button>
      <TerminateTaskConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        showRunningNote={task.status !== "queued"}
        onConfirm={() => {
          // The caller can unmount before the request settles, which would drop
          // a per-call mutate onError, so the toast hangs off the promise.
          cancel.mutateAsync(task.id).then(undefined, () => toast.error(t(($) => $.execution_log.cancel_failed)));
        }}
      />
    </>
  );
}

function RerunControls({ issueId, task }: { issueId: string; task: AgentTask }) {
  const { t } = useT("issues");
  const rerun = useRerunIssueRun(issueId);
  const busy = rerun.isPending;
  const start = (fresh: boolean) => {
    // The workbench unmounts once the new run replaces this one, so the toast
    // hangs off the promise rather than a per-call mutate callback.
    rerun.mutateAsync({ taskId: task.id, fresh }).then(undefined, (error: unknown) => {
      toast.error(dispatchReasonCode(error) === "invocation_not_allowed"
        ? t(($) => $.execution_log.retry_blocked)
        : t(($) => $.relay_workbench.rerun_failed));
    });
  };
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={<Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => start(false)} />}>
          <RotateCcw />{t(($) => $.relay_workbench.continue_session)}
        </TooltipTrigger>
        <TooltipContent>{t(($) => $.relay_workbench.continue_session_hint)}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger render={<Button type="button" size="xs" variant="outline" disabled={busy}
          onClick={() => start(true)} />}>
          <Sparkles />{t(($) => $.relay_workbench.fresh_session)}
        </TooltipTrigger>
        <TooltipContent>{t(($) => $.relay_workbench.fresh_session_hint)}</TooltipContent>
      </Tooltip>
    </>
  );
}

function SteerInput({ issueId, task, draft, onDraftChange, onSent, onUndelivered, requestId }: {
  issueId: string;
  task: AgentTask;
  draft: string;
  onDraftChange: (text: string) => void;
  onSent: () => void;
  onUndelivered: () => void;
  requestId: { current: string | null };
}) {
  const { t } = useT("issues");
  const supplement = useCreateTaskSupplement(issueId);
  const sending = supplement.isPending;
  const content = draft.trim();

  const send = () => {
    if (!content || sending) return;
    requestId.current ??= createSafeId();
    supplement.mutateAsync({ taskId: task.id, content, clientRequestId: requestId.current }).then(
      onSent,
      (error: unknown) => {
        onUndelivered();
        toast.error(errorCode(error) === "task_supplement_turn_ended"
          ? t(($) => $.relay_workbench.steer_turn_ended)
          : t(($) => $.relay_workbench.steer_failed));
      },
    );
  };

  return (
    <form className="flex min-w-0 items-center gap-2" data-workbench-steer
      onSubmit={(event) => { event.preventDefault(); send(); }}>
      <Input
        value={draft}
        onChange={(event) => onDraftChange(event.target.value)}
        // Enter confirms an IME candidate; it must not submit mid-composition.
        onKeyDown={(event) => { if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault(); }}
        aria-label={t(($) => $.relay_workbench.steer_label)}
        placeholder={t(($) => $.relay_workbench.steer_placeholder)}
        readOnly={sending}
        className="h-8 min-w-0 flex-1"
      />
      <Button type="submit" size="xs" disabled={!content || sending}>
        {sending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Send />}
        {t(($) => $.relay_workbench.steer_send)}
      </Button>
    </form>
  );
}

/**
 * A draft the running turn could not take: the run ended under it, or it was
 * never sent. Live delivery is gone, so it is offered the paths that remain.
 */
function UndeliveredDraft({ issueId, text, undelivered, onDismiss, onPosted }: {
  issueId: string;
  text: string;
  undelivered: boolean;
  onDismiss: () => void;
  onPosted: () => void;
}) {
  const { t } = useT("issues");
  const queryClient = useQueryClient();
  const createComment = useCreateComment(issueId);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t(($) => $.relay_workbench.unsent_copied));
    } catch (error) {
      console.error("copy steer draft failed", error);
      toast.error(t(($) => $.relay_workbench.unsent_copy_failed));
    }
  };

  const post = () => {
    // The run is over, so this becomes an ordinary comment. The caller can
    // unmount before it settles, so the outcome hangs off the promise.
    createComment.mutateAsync({ content: text.trim() }).then(
      () => {
        void queryClient.invalidateQueries({ queryKey: issueKeys.timeline(issueId) });
        onPosted();
      },
      () => toast.error(t(($) => $.relay_workbench.unsent_post_failed)),
    );
  };

  return (
    <div className="min-w-0 space-y-1.5 rounded-md border border-dashed px-2.5 py-2" data-workbench-unsent>
      <div className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
        <PenLine aria-hidden className="size-3.5 shrink-0" />
        <span className="font-medium text-foreground">{t(($) => $.relay_workbench.unsent_label)}</span>
        {undelivered && <span aria-hidden>·</span>}
        {undelivered && <span>{t(($) => $.relay_workbench.unsent_hint)}</span>}
      </div>
      <p className="whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1 text-body" data-workbench-unsent-text>{text}</p>
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" size="xs" variant="outline" onClick={() => void copy()}>
          <Copy />{t(($) => $.relay_workbench.unsent_copy)}
        </Button>
        <Button type="button" size="xs" variant="outline" disabled={createComment.isPending} onClick={post}>
          {createComment.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Send />}
          {t(($) => $.relay_workbench.unsent_post)}
        </Button>
        <Button type="button" size="xs" variant="ghost" className="ml-auto text-muted-foreground" onClick={onDismiss}>
          {t(($) => $.relay_workbench.unsent_dismiss)}
        </Button>
      </div>
    </div>
  );
}

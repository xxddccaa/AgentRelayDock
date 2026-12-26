"use client";

import { Fragment, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Circle,
  RotateCcw,
  ScrollText,
  Shield,
  SkipForward,
  Sparkles,
  Workflow,
} from "@multica/ui/icons";
import type { AgentTask, RelayDecision, RelayRun } from "@multica/core/types";
import { useTaskMessages } from "@multica/core/chat/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { AgentTranscriptDialog } from "../../common/task-transcript/agent-transcript-dialog";
import { buildTimeline } from "../../common/task-transcript/build-timeline";
import { useT } from "../../i18n";
import {
  formatRelayDuration,
  relayHistoryTasks,
  relayRoleForAgent,
  useRoleLabel,
  useStageLabel,
} from "./issue-relay-meta";
import { useStatusLabel } from "./task-run-labels";

export type IssueWorkflowMode = "relay" | "chain" | "single";

export type WorkflowStepState =
  | "done"
  | "active"
  | "next"
  | "pending"
  | "skipped"
  | "warning"
  | "danger";

export type WorkflowHintTone = "info" | "success" | "warning" | "danger" | "muted";

export type WorkflowHintKind =
  | "queued_dependency"
  | "coding"
  | "reviewing"
  | "b1_pending"
  | "b2_blocked"
  | "full_testing"
  | "approved_pending_review"
  | "approved_delivered"
  | "approved"
  | "paused"
  | "failed"
  | "chain_running"
  | "chain_completed"
  | "chain_failed"
  | "single_running"
  | "single_completed"
  | "single_failed";

export interface WorkflowHint {
  kind: WorkflowHintKind;
  tone: WorkflowHintTone;
  /** Compact token for where the flow currently sits. */
  current: string;
  /** Predicted next hop, or null when the flow is complete. */
  next: string | null;
  round?: number;
  maxRounds?: number;
  pausedFrom?: string | null;
  fresh?: boolean;
  agentId?: string | null;
  stepLabel?: string | null;
}

export type WorkflowRelayStepId = "blockers" | "coding" | "reviewing" | "full_testing" | "delivery";

export interface WorkflowRelayStep {
  id: WorkflowRelayStepId;
  state: WorkflowStepState;
  agentId?: string | null;
  round?: number;
  maxRounds?: number;
  freshReview?: boolean;
  skipped?: boolean;
  blockerIds?: string[];
  deliveryStatus?: "pending_review" | "delivered" | "approved";
}

export interface WorkflowRelayBranch {
  category: "b1" | "b2";
  state: "resolved" | "active" | "warning" | "danger";
  pendingCount: number;
}

export interface WorkflowRelayModel {
  mode: "relay";
  run: RelayRun;
  stage: RelayRun["stage"];
  steps: WorkflowRelayStep[];
  reworkCount: number;
  branches: WorkflowRelayBranch[];
  history: AgentTask[];
  hint: WorkflowHint;
}

export interface WorkflowChainStep {
  task: AgentTask;
  workflowStep: string | null;
  state: WorkflowStepState;
  duration: string | null;
}

export interface WorkflowChainModel {
  mode: "chain";
  steps: WorkflowChainStep[];
  visibleSteps: WorkflowChainStep[];
  collapsedCount: number;
  hint: WorkflowHint;
}

export interface WorkflowSingleModel {
  mode: "single";
  task: AgentTask;
  duration: string | null;
  segments: {
    dispatched: WorkflowStepState;
    run: WorkflowStepState;
    conclusion: WorkflowStepState;
  };
  hint: WorkflowHint;
}

export type IssueWorkflowModel = WorkflowRelayModel | WorkflowChainModel | WorkflowSingleModel;

export interface IssueWorkflowInput {
  mode?: IssueWorkflowMode;
  run?: RelayRun | null;
  tasks?: readonly AgentTask[];
  decisions?: readonly RelayDecision[];
  expanded?: boolean;
  chainCollapseLimit?: number;
}

export interface IssueWorkflowFlowProps {
  mode?: IssueWorkflowMode;
  run?: RelayRun | null;
  tasks?: readonly AgentTask[];
  decisions?: readonly RelayDecision[];
  className?: string;
}

const LIVE_TASK_STATUSES = new Set<AgentTask["status"]>([
  "queued",
  "dispatched",
  "waiting_local_directory",
  "running",
]);

const COLLAPSED_CHAIN_TAIL = 4;

const NODE_STATE_CLASS: Record<WorkflowStepState, string> = {
  done: "border-success/35 bg-success/5",
  active: "border-info/60 bg-info/10",
  warning: "border-warning/60 bg-warning/10",
  danger: "border-destructive/60 bg-destructive/10 text-destructive",
  next: "border-dashed border-info/50 bg-background/60",
  skipped: "border-success/30 bg-success/5",
  pending: "border-border bg-background/60 text-muted-foreground",
};

const BRANCH_STATE_CLASS: Record<WorkflowRelayBranch["state"], string> = {
  resolved: "border-border text-muted-foreground",
  active: "border-info/50 bg-info/10 text-info",
  warning: "border-warning/50 bg-warning/10 text-warning",
  danger: "border-destructive/50 bg-destructive/10 text-destructive",
};

const HINT_TONE_CLASS: Record<WorkflowHintTone, string> = {
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/40",
};

function createdMs(task: Pick<AgentTask, "created_at">): number {
  const ms = Date.parse(task.created_at);
  return Number.isFinite(ms) ? ms : 0;
}

function sortTasksByCreated(tasks: readonly AgentTask[]): AgentTask[] {
  return [...tasks].sort((a, b) => createdMs(a) - createdMs(b));
}

function taskDuration(task: AgentTask): string | null {
  const startedAt = task.started_at ?? task.dispatched_at;
  if (!startedAt || !task.completed_at) return null;
  return formatRelayDuration(startedAt, task.completed_at);
}

function chainStepState(status: AgentTask["status"]): WorkflowStepState {
  if (status === "completed") return "done";
  if (LIVE_TASK_STATUSES.has(status)) return "active";
  if (status === "failed" || status === "cancelled") return "danger";
  return "pending";
}

function workflowStepLabel(task: AgentTask): string | null {
  const step = task.workflow_step?.trim();
  return step ? step : null;
}

function relayProgressStates(
  stage: string,
  hasFullTestCmd: boolean,
): Record<"coding" | "reviewing" | "full_testing" | "delivery", WorkflowStepState> {
  switch (stage) {
    case "queued_dependency":
      return { coding: "next", reviewing: "pending", full_testing: "pending", delivery: "pending" };
    case "coding":
      return { coding: "active", reviewing: "next", full_testing: "pending", delivery: "pending" };
    case "reviewing":
      return { coding: "done", reviewing: "active", full_testing: "next", delivery: "pending" };
    case "b1_pending":
    case "b2_blocked":
      return { coding: "done", reviewing: "done", full_testing: "pending", delivery: "pending" };
    case "full_testing":
      return { coding: "done", reviewing: "done", full_testing: "active", delivery: "next" };
    case "approved":
      return {
        coding: "done",
        reviewing: "done",
        full_testing: hasFullTestCmd ? "done" : "skipped",
        delivery: "done",
      };
    default:
      return { coding: "pending", reviewing: "pending", full_testing: "pending", delivery: "pending" };
  }
}

function failedRelayStep(history: readonly AgentTask[], run: RelayRun): "coding" | "reviewing" {
  const last = history.at(-1);
  if (!last) return "coding";
  return last.agent_id === run.reviewer_agent_id || last.agent_id === run.lead_agent_id
    ? "reviewing"
    : "coding";
}

function pauseStates(
  states: Record<"coding" | "reviewing" | "full_testing" | "delivery", WorkflowStepState>,
): Record<"coding" | "reviewing" | "full_testing" | "delivery", WorkflowStepState> {
  return {
    coding: states.coding === "active" ? "warning" : states.coding,
    reviewing: states.reviewing === "active" ? "warning" : states.reviewing,
    full_testing: states.full_testing === "active" ? "warning" : states.full_testing,
    delivery: states.delivery === "active" ? "warning" : states.delivery,
  };
}

function deriveRelayHint(run: RelayRun): WorkflowHint {
  const roundInfo = { round: run.round, maxRounds: run.max_total_rounds };
  switch (run.stage) {
    case "queued_dependency":
      return { kind: "queued_dependency", tone: "info", current: "queued_dependency", next: "coding", ...roundInfo };
    case "coding":
      return { kind: "coding", tone: "info", current: "coding", next: "reviewing", agentId: run.coder_agent_id, ...roundInfo };
    case "reviewing":
      return {
        kind: "reviewing",
        tone: "info",
        current: "reviewing",
        next: "full_testing",
        fresh: run.force_fresh_session,
        agentId: run.reviewer_agent_id,
        ...roundInfo,
      };
    case "b1_pending":
      return { kind: "b1_pending", tone: "info", current: "b1_pending", next: "decision", ...roundInfo };
    case "b2_blocked":
      return { kind: "b2_blocked", tone: "danger", current: "b2_blocked", next: "human_decision", ...roundInfo };
    case "full_testing":
      return { kind: "full_testing", tone: "info", current: "full_testing", next: "delivery", ...roundInfo };
    case "approved": {
      const deliveryStatus = run.delivery?.status;
      if (deliveryStatus === "pending_review") {
        return {
          kind: "approved_pending_review",
          tone: "warning",
          current: "approved",
          next: "confirm_delivery",
          ...roundInfo,
        };
      }
      if (deliveryStatus === "delivered") {
        return { kind: "approved_delivered", tone: "success", current: "approved", next: null, ...roundInfo };
      }
      return { kind: "approved", tone: "success", current: "approved", next: null, ...roundInfo };
    }
    case "paused":
      return {
        kind: "paused",
        tone: "warning",
        current: "paused",
        next: "resume",
        pausedFrom: run.paused_from_stage ?? null,
        ...roundInfo,
      };
    case "failed":
      return { kind: "failed", tone: "danger", current: "failed", next: "resume", ...roundInfo };
    default:
      return { kind: "failed", tone: "danger", current: String(run.stage), next: "resume", ...roundInfo };
  }
}

function deriveRelayModel(
  run: RelayRun,
  tasks: readonly AgentTask[],
  decisions: readonly RelayDecision[],
): WorkflowRelayModel {
  const paused = run.stage === "paused";
  const effectiveStage = paused ? (run.paused_from_stage ?? "") : run.stage;
  const hasFullTestCmd = Boolean(run.full_test_cmd?.trim());
  const history = relayHistoryTasks(tasks, run);
  const waiting = run.waiting_on_blockers ?? [];
  const storedStates = relayProgressStates(effectiveStage, hasFullTestCmd);
  const progressedStates = effectiveStage === "approved" && run.delivery?.status === "pending_review"
    ? { ...storedStates, delivery: "active" as const }
    : storedStates;
  let states = paused ? pauseStates(progressedStates) : progressedStates;

  if (run.stage === "failed") {
    const failed = failedRelayStep(history, run);
    states =
      failed === "reviewing"
        ? { coding: "done", reviewing: "danger", full_testing: "pending", delivery: "pending" }
        : { coding: "danger", reviewing: "pending", full_testing: "pending", delivery: "pending" };
  }

  const steps: WorkflowRelayStep[] = [];
  if (waiting.length > 0 || effectiveStage === "queued_dependency") {
    steps.push({
      id: "blockers",
      state: paused ? "warning" : "active",
      blockerIds: waiting.map((blocker) => blocker.identifier),
    });
  }

  steps.push(
    {
      id: "coding",
      state: states.coding,
      agentId: run.coder_agent_id,
      round: run.round,
      maxRounds: run.max_total_rounds,
    },
    {
      id: "reviewing",
      state: states.reviewing,
      agentId: run.reviewer_agent_id,
      freshReview: run.force_fresh_session,
    },
    {
      id: "full_testing",
      state: states.full_testing,
      skipped: run.stage === "approved" && !hasFullTestCmd,
    },
    {
      id: "delivery",
      state: states.delivery,
      deliveryStatus: run.stage === "approved"
        ? run.delivery?.status === "pending_review"
          ? "pending_review"
          : run.delivery?.status === "delivered"
            ? "delivered"
            : "approved"
        : undefined,
    },
  );

  const b1Decisions = decisions.filter((decision) => decision.category === "b1");
  const b2Decisions = decisions.filter((decision) => decision.category === "b2");
  const pendingB1 = b1Decisions.filter((decision) => decision.status === "pending").length;
  const pendingB2 = b2Decisions.filter((decision) => decision.status === "pending").length;
  const branches: WorkflowRelayBranch[] = [];
  if (effectiveStage === "b1_pending" || b1Decisions.length > 0) {
    branches.push({
      category: "b1",
      state: effectiveStage === "b1_pending" || pendingB1 > 0
        ? paused ? "warning" : "active"
        : "resolved",
      pendingCount: pendingB1,
    });
  }
  if (effectiveStage === "b2_blocked" || b2Decisions.length > 0) {
    branches.push({
      category: "b2",
      state: effectiveStage === "b2_blocked" || pendingB2 > 0
        ? paused ? "warning" : "danger"
        : "resolved",
      pendingCount: pendingB2,
    });
  }

  return {
    mode: "relay",
    run,
    stage: run.stage,
    steps,
    reworkCount: Math.max(0, run.round - 1),
    branches,
    history,
    hint: deriveRelayHint(run),
  };
}

function deriveChainHint(steps: readonly WorkflowChainStep[]): WorkflowHint {
  const active = steps.findLast((step) => step.state === "active");
  if (active) {
    return {
      kind: "chain_running",
      tone: "info",
      current: "running",
      next: "output",
      agentId: active.task.agent_id,
      stepLabel: active.workflowStep,
    };
  }
  const failed = steps.findLast((step) => step.state === "danger");
  if (failed) {
    return {
      kind: "chain_failed",
      tone: "danger",
      current: "failed",
      next: "rerun",
      agentId: failed.task.agent_id,
      stepLabel: failed.workflowStep,
    };
  }
  return { kind: "chain_completed", tone: "success", current: "completed", next: null };
}

function deriveChainModel(
  tasks: readonly AgentTask[],
  expanded: boolean,
  limit: number,
): WorkflowChainModel {
  const steps: WorkflowChainStep[] = sortTasksByCreated(tasks).map((task) => ({
    task,
    workflowStep: workflowStepLabel(task),
    state: chainStepState(task.status),
    duration: taskDuration(task),
  }));
  const visibleSteps = expanded ? steps : steps.slice(Math.max(0, steps.length - limit));
  return {
    mode: "chain",
    steps,
    visibleSteps,
    collapsedCount: steps.length - visibleSteps.length,
    hint: deriveChainHint(steps),
  };
}

function deriveSingleModel(task: AgentTask): WorkflowSingleModel {
  const live = LIVE_TASK_STATUSES.has(task.status);
  const completed = task.status === "completed";
  const failed = task.status === "failed" || task.status === "cancelled";
  const segments = completed
    ? { dispatched: "done" as const, run: "done" as const, conclusion: "done" as const }
    : live
      ? { dispatched: "done" as const, run: "active" as const, conclusion: "next" as const }
      : failed
        ? { dispatched: "done" as const, run: "danger" as const, conclusion: "pending" as const }
        : { dispatched: "pending" as const, run: "pending" as const, conclusion: "pending" as const };
  const stepLabel = workflowStepLabel(task);
  const hint: WorkflowHint = live
    ? {
        kind: "single_running",
        tone: "info",
        current: "running",
        next: "output",
        agentId: task.agent_id,
        stepLabel,
      }
    : completed
      ? {
          kind: "single_completed",
          tone: "success",
          current: "completed",
          next: null,
          agentId: task.agent_id,
          stepLabel,
        }
      : {
          kind: "single_failed",
          tone: "danger",
          current: "failed",
          next: "rerun",
          agentId: task.agent_id,
          stepLabel,
        };
  return { mode: "single", task, duration: taskDuration(task), segments, hint };
}

/** Derives the compact workflow model for a relay run, a multi-step chain, or a single run. */
export function deriveIssueWorkflowModel(input: IssueWorkflowInput): IssueWorkflowModel | null {
  const run = input.run ?? null;
  const tasks = (input.tasks ?? []).filter((task) => !task.restricted);
  const mode = input.mode ?? (run ? "relay" : tasks.length >= 2 ? "chain" : tasks.length === 1 ? "single" : null);
  if (!mode) return null;
  if (mode === "relay") {
    if (!run) return null;
    return deriveRelayModel(run, tasks, input.decisions ?? []);
  }
  if (mode === "chain") {
    if (tasks.length === 0) return null;
    return deriveChainModel(tasks, input.expanded ?? false, input.chainCollapseLimit ?? COLLAPSED_CHAIN_TAIL);
  }
  if (tasks.length === 0) return null;
  const sorted = sortTasksByCreated(tasks);
  return deriveSingleModel(sorted[sorted.length - 1]!);
}

function StateMark({ state }: { state: WorkflowStepState }) {
  if (state === "done") {
    return <Check aria-hidden data-workflow-check className="size-3.5 shrink-0 text-success" />;
  }
  if (state === "skipped") {
    return <SkipForward aria-hidden data-workflow-skip className="size-3.5 shrink-0 text-success" />;
  }
  if (state === "active" || state === "warning" || state === "danger") {
    return (
      <span
        aria-hidden
        data-workflow-pulse
        className={cn(
          "size-2 shrink-0 rounded-full animate-pulse motion-reduce:animate-none",
          state === "warning" ? "bg-warning" : state === "danger" ? "bg-destructive" : "bg-info",
        )}
      />
    );
  }
  return (
    <Circle
      aria-hidden
      className={cn("size-3 shrink-0", state === "next" ? "text-info/70" : "text-muted-foreground/50")}
    />
  );
}

function RelayStepNode({ step }: { step: WorkflowRelayStep }) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const label = step.id === "blockers"
    ? t(($) => $.relay_workbench.flow.step_blockers)
    : step.id === "coding"
      ? t(($) => $.relay_workbench.flow.step_coding)
      : step.id === "reviewing"
        ? t(($) => $.relay_workbench.flow.step_reviewing)
        : step.id === "full_testing"
          ? t(($) => $.relay_workbench.flow.step_full_testing)
          : t(($) => $.relay_workbench.flow.step_delivery);
  const agentName = step.agentId ? getActorName("agent", step.agentId) : null;
  const blockerText = step.id === "blockers"
    ? step.blockerIds && step.blockerIds.length > 0
      ? step.blockerIds.join(", ")
      : t(($) => $.relay_workbench.flow.blockers_pending)
    : null;
  const deliveryLabel = step.deliveryStatus === "pending_review"
    ? t(($) => $.relay_workbench.flow.delivery_pending_review)
    : step.deliveryStatus === "delivered"
      ? t(($) => $.relay_workbench.flow.delivery_delivered)
      : step.deliveryStatus === "approved"
        ? t(($) => $.relay_workbench.flow.delivery_approved)
        : null;

  return (
    <div
      data-workflow-step={step.id}
      data-workflow-state={step.state}
      className={cn(
        "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-1 text-caption",
        NODE_STATE_CLASS[step.state],
      )}
    >
      <StateMark state={step.state} />
      <span className="font-medium">{label}</span>
      {step.round != null && step.maxRounds != null && (
        <span
          data-workflow-round
          className="rounded-full bg-foreground/5 px-1.5 font-mono text-micro text-muted-foreground"
        >
          {t(($) => $.relay_workbench.flow.round_badge, { round: step.round, total: step.maxRounds })}
        </span>
      )}
      {agentName && <span data-workflow-agent className="text-micro text-muted-foreground">{agentName}</span>}
      {blockerText && <span data-workflow-blockers className="font-mono text-micro text-muted-foreground">{blockerText}</span>}
      {step.freshReview && (
        <span
          data-workflow-fresh
          className="inline-flex items-center gap-1 rounded-full border border-info/40 px-1.5 text-micro text-info"
        >
          <Sparkles aria-hidden className="size-2.5 shrink-0" />
          {t(($) => $.relay_workbench.flow.fresh_review)}
        </span>
      )}
      {step.skipped && (
        <span
          data-workflow-skipped
          className="rounded-full border border-success/40 px-1.5 text-micro text-success"
        >
          {t(($) => $.relay_workbench.flow.skipped_direct)}
        </span>
      )}
      {deliveryLabel && step.deliveryStatus && (
        <span
          data-workflow-delivery={step.deliveryStatus}
          className={cn(
            "rounded-full border px-1.5 text-micro",
            step.deliveryStatus === "pending_review"
              ? "border-warning/40 text-warning"
              : "border-success/40 text-success",
          )}
        >
          {deliveryLabel}
        </span>
      )}
    </div>
  );
}

function RelayStrip({ model }: { model: WorkflowRelayModel }) {
  return (
    <div className="flex w-max items-center gap-1" data-workflow-relay-strip>
      {model.steps.map((step, index) => (
        <Fragment key={step.id}>
          {index > 0 && (
            <ChevronRight aria-hidden data-workflow-connector className="size-3 shrink-0 text-muted-foreground/60" />
          )}
          <RelayStepNode step={step} />
        </Fragment>
      ))}
    </div>
  );
}

function RelaySidepaths({ model }: { model: WorkflowRelayModel }) {
  const { t } = useT("issues");
  if (model.reworkCount === 0 && model.branches.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-workflow-sidepaths>
      {model.reworkCount > 0 && (
        <span
          data-workflow-rework
          className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro text-muted-foreground"
        >
          <RotateCcw aria-hidden className="size-3 shrink-0" />
          {t(($) => $.relay_workbench.flow.rework_badge, { count: model.reworkCount })}
        </span>
      )}
      {model.branches.map((branch) => (
        <span
          key={branch.category}
          data-workflow-branch={branch.category}
          data-workflow-state={branch.state}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro",
            BRANCH_STATE_CLASS[branch.state],
          )}
        >
          {branch.category === "b1" ? (
            <Shield aria-hidden className="size-3 shrink-0" />
          ) : (
            <AlertTriangle aria-hidden className="size-3 shrink-0" />
          )}
          <span>
            {branch.category === "b1"
              ? t(($) => $.relay_workbench.flow.branch_b1)
              : t(($) => $.relay_workbench.flow.branch_b2)}
          </span>
          {branch.pendingCount > 0 && (
            <span className="font-mono">
              {t(($) => $.relay_workbench.flow.branch_count, { count: branch.pendingCount })}
            </span>
          )}
        </span>
      ))}
    </div>
  );
}

function HistoryRow({ task, index, run, onOpen }: {
  task: AgentTask;
  index: number;
  run: RelayRun;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const roleLabel = useRoleLabel();
  const statusLabel = useStatusLabel(task.status);
  const role = relayRoleForAgent(task.agent_id, run);
  const agentName = getActorName("agent", task.agent_id);
  const duration = taskDuration(task);
  return (
    <button
      type="button"
      data-workflow-history-row={task.id}
      aria-label={t(($) => $.relay_workbench.flow.open_transcript, { label: agentName })}
      onClick={(event) => onOpen(task, event.detail === 0)}
      className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-background/60 px-2 py-1 text-left text-caption outline-none transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring motion-reduce:transition-none"
    >
      <span className="shrink-0 font-mono text-muted-foreground">
        {t(($) => $.relay_workbench.flow.history_index, { index })}
      </span>
      {role && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-micro text-muted-foreground">
          {roleLabel(role)}
        </span>
      )}
      <span className="min-w-0 max-w-40 truncate text-foreground">{agentName}</span>
      <span className="shrink-0 text-muted-foreground">{statusLabel}</span>
      {task.workflow_step && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-micro text-muted-foreground">
          {task.workflow_step}
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 text-muted-foreground">
        {duration && <span className="font-mono tabular-nums">{duration}</span>}
        <ScrollText aria-hidden className="size-3 shrink-0" />
      </span>
    </button>
  );
}

function RelayExpanded({ model, onOpen }: {
  model: WorkflowRelayModel;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
}) {
  const { t } = useT("issues");
  return (
    <div className="min-w-0 space-y-1.5 border-t pt-1.5" data-workflow-expanded>
      <div
        className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-micro text-muted-foreground"
        data-workflow-legend
      >
        <span className="inline-flex items-center gap-1">
          <RotateCcw aria-hidden className="size-3 shrink-0" />
          {t(($) => $.relay_workbench.flow.legend_rework)}
        </span>
        <span className="inline-flex items-center gap-1">
          <Shield aria-hidden className="size-3 shrink-0" />
          {t(($) => $.relay_workbench.flow.legend_b1)}
        </span>
        <span className="inline-flex items-center gap-1">
          <AlertTriangle aria-hidden className="size-3 shrink-0" />
          {t(($) => $.relay_workbench.flow.legend_b2)}
        </span>
        <span className="inline-flex items-center gap-1">
          <Sparkles aria-hidden className="size-3 shrink-0" />
          {t(($) => $.relay_workbench.flow.legend_fresh)}
        </span>
      </div>
      <div className="min-w-0 space-y-1" data-workflow-trace>
        <div className="flex items-center gap-1.5 text-caption font-medium">
          <Workflow aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{t(($) => $.relay_workbench.flow.history_title)}</span>
        </div>
        {model.history.length === 0 ? (
          <p className="min-w-0 break-words text-caption text-muted-foreground">
            {t(($) => $.relay_workbench.flow.history_empty)}
          </p>
        ) : (
          <ul className="min-w-0 space-y-1">
            {model.history.map((task, index) => (
              <li key={task.id}>
                <HistoryRow task={task} index={index + 1} run={model.run} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function ChainStepNode({ step, onOpen }: {
  step: WorkflowChainStep;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const statusLabel = useStatusLabel(step.task.status);
  const label = step.workflowStep ?? getActorName("agent", step.task.agent_id);
  return (
    <button
      type="button"
      data-workflow-chain-step={step.task.id}
      data-workflow-state={step.state}
      aria-label={t(($) => $.relay_workbench.flow.open_transcript, { label })}
      onClick={(event) => onOpen(step.task, event.detail === 0)}
      className={cn(
        "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-1 text-caption outline-none transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring motion-reduce:transition-none",
        NODE_STATE_CLASS[step.state],
      )}
    >
      <StateMark state={step.state} />
      <span className="font-medium">{label}</span>
      <span className="text-micro text-muted-foreground">{statusLabel}</span>
      {step.duration && (
        <>
          <span aria-hidden className="text-micro text-muted-foreground">·</span>
          <span className="font-mono text-micro tabular-nums text-muted-foreground">{step.duration}</span>
        </>
      )}
      <ScrollText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
    </button>
  );
}

function ChainStrip({ model, onOpen, onExpand }: {
  model: WorkflowChainModel;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
  onExpand: () => void;
}) {
  const { t } = useT("issues");
  return (
    <div className="flex w-max items-center gap-1" data-workflow-chain-strip>
      {model.collapsedCount > 0 && (
        <>
          <button
            type="button"
            data-workflow-collapsed={model.collapsedCount}
            aria-label={t(($) => $.relay_workbench.flow.show_earlier, { count: model.collapsedCount })}
            onClick={onExpand}
            className="shrink-0 rounded-md border border-dashed px-2 py-1 text-caption text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring motion-reduce:transition-none"
          >
            {t(($) => $.relay_workbench.flow.collapsed_more, { count: model.collapsedCount })}
          </button>
          <ChevronRight aria-hidden data-workflow-connector className="size-3 shrink-0 text-muted-foreground/60" />
        </>
      )}
      {model.visibleSteps.map((step, index) => (
        <Fragment key={step.task.id}>
          {index > 0 && (
            <ChevronRight aria-hidden data-workflow-connector className="size-3 shrink-0 text-muted-foreground/60" />
          )}
          <ChainStepNode step={step} onOpen={onOpen} />
        </Fragment>
      ))}
    </div>
  );
}

function SingleStrip({ model, onOpen }: {
  model: WorkflowSingleModel;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const statusLabel = useStatusLabel(model.task.status);
  const workflowStep = workflowStepLabel(model.task);
  const agentName = getActorName("agent", model.task.agent_id);
  const runLabel = workflowStep ? `${agentName} · ${workflowStep}` : agentName;
  return (
    <div className="flex w-max items-center gap-1 rounded-full border bg-muted/20 p-1" data-workflow-capsule>
      <span
        data-workflow-segment="dispatched"
        data-workflow-state={model.segments.dispatched}
        className={cn(
          "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-caption",
          NODE_STATE_CLASS[model.segments.dispatched],
        )}
      >
        <StateMark state={model.segments.dispatched} />
        <span className="font-medium">{t(($) => $.relay_workbench.flow.segment_dispatched)}</span>
      </span>
      <ChevronRight aria-hidden data-workflow-connector className="size-3 shrink-0 text-muted-foreground/60" />
      <button
        type="button"
        data-workflow-single-node={model.task.id}
        data-workflow-segment="run"
        data-workflow-state={model.segments.run}
        aria-label={t(($) => $.relay_workbench.flow.open_transcript, { label: runLabel })}
        onClick={(event) => onOpen(model.task, event.detail === 0)}
        className={cn(
          "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-caption outline-none transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring motion-reduce:transition-none",
          NODE_STATE_CLASS[model.segments.run],
        )}
      >
        <StateMark state={model.segments.run} />
        <span className="font-medium">{agentName}</span>
        {workflowStep && (
          <>
            <span aria-hidden className="text-muted-foreground">/</span>
            <span className="text-micro text-muted-foreground">{workflowStep}</span>
          </>
        )}
        <span aria-hidden className="text-muted-foreground">·</span>
        <span className="text-micro text-muted-foreground">{statusLabel}</span>
        {model.duration && (
          <>
            <span aria-hidden className="text-muted-foreground">·</span>
            <span className="font-mono text-micro tabular-nums text-muted-foreground">{model.duration}</span>
          </>
        )}
        <ScrollText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </button>
      <ChevronRight aria-hidden data-workflow-connector className="size-3 shrink-0 text-muted-foreground/60" />
      <span
        data-workflow-segment="conclusion"
        data-workflow-state={model.segments.conclusion}
        className={cn(
          "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-caption",
          NODE_STATE_CLASS[model.segments.conclusion],
        )}
      >
        <StateMark state={model.segments.conclusion} />
        <span className="font-medium">{t(($) => $.relay_workbench.flow.segment_output)}</span>
      </span>
    </div>
  );
}

function NextStepHint({ hint }: { hint: WorkflowHint }) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const stageLabel = useStageLabel();
  const stepName = hint.stepLabel
    ?? (hint.agentId ? getActorName("agent", hint.agentId) : t(($) => $.relay_workbench.flow.step_fallback));
  let text: string;
  switch (hint.kind) {
    case "queued_dependency":
      text = t(($) => $.relay_workbench.flow.hint_queued_dependency);
      break;
    case "coding":
      text = t(($) => $.relay_workbench.flow.hint_coding, {
        round: hint.round ?? 0,
        total: hint.maxRounds ?? 0,
      });
      break;
    case "reviewing":
      text = hint.fresh
        ? t(($) => $.relay_workbench.flow.hint_reviewing_fresh, { round: hint.round ?? 0 })
        : t(($) => $.relay_workbench.flow.hint_reviewing, {
            round: hint.round ?? 0,
            total: hint.maxRounds ?? 0,
          });
      break;
    case "b1_pending":
      text = t(($) => $.relay_workbench.flow.hint_b1_pending);
      break;
    case "b2_blocked":
      text = t(($) => $.relay_workbench.flow.hint_b2_blocked);
      break;
    case "full_testing":
      text = t(($) => $.relay_workbench.flow.hint_full_testing, {
        round: hint.round ?? 0,
        total: hint.maxRounds ?? 0,
      });
      break;
    case "approved_pending_review":
      text = t(($) => $.relay_workbench.flow.hint_approved_pending_review);
      break;
    case "approved_delivered":
      text = t(($) => $.relay_workbench.flow.hint_approved_delivered);
      break;
    case "approved":
      text = t(($) => $.relay_workbench.flow.hint_approved);
      break;
    case "paused":
      text = hint.pausedFrom
        ? t(($) => $.relay_workbench.flow.hint_paused_from, { stage: stageLabel(hint.pausedFrom) })
        : t(($) => $.relay_workbench.flow.hint_paused);
      break;
    case "failed":
      text = t(($) => $.relay_workbench.flow.hint_failed);
      break;
    case "chain_running":
      text = t(($) => $.relay_workbench.flow.hint_chain_running, { step: stepName });
      break;
    case "chain_completed":
      text = t(($) => $.relay_workbench.flow.hint_chain_completed);
      break;
    case "chain_failed":
      text = t(($) => $.relay_workbench.flow.hint_chain_failed, { step: stepName });
      break;
    case "single_running":
      text = t(($) => $.relay_workbench.flow.hint_single_running, { step: stepName });
      break;
    case "single_completed":
      text = t(($) => $.relay_workbench.flow.hint_single_completed);
      break;
    case "single_failed":
      text = t(($) => $.relay_workbench.flow.hint_single_failed);
      break;
  }
  return (
    <p
      data-workflow-next-step
      data-workflow-next-tone={hint.tone}
      data-workflow-next-kind={hint.kind}
      className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground"
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", HINT_TONE_CLASS[hint.tone])} />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  );
}

interface TranscriptRequest {
  task: AgentTask;
  fromKeyboard: boolean;
}

function FlowTranscriptDialog({ request, onClose }: {
  request: TranscriptRequest;
  onClose: () => void;
}) {
  const isLive = request.task.status === "running";
  const { data } = useTaskMessages(request.task.id, isLive, true);
  const items = useMemo(() => buildTimeline(data ?? []), [data]);
  const { getActorName } = useActorName();
  return (
    <AgentTranscriptDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      task={request.task}
      items={items}
      agentName={getActorName("agent", request.task.agent_id)}
      isLive={isLive}
      finalFocus={request.fromKeyboard}
    />
  );
}

export function IssueWorkflowFlow({
  mode,
  run = null,
  tasks = [],
  decisions = [],
  className,
}: IssueWorkflowFlowProps) {
  const { t } = useT("issues");
  const [expanded, setExpanded] = useState(false);
  const [transcriptRequest, setTranscriptRequest] = useState<TranscriptRequest | null>(null);
  const model = useMemo(
    () => deriveIssueWorkflowModel({ mode, run, tasks, decisions, expanded }),
    [mode, run, tasks, decisions, expanded],
  );
  if (!model) return null;

  const openTranscript = (task: AgentTask, fromKeyboard: boolean) => {
    setTranscriptRequest({ task, fromKeyboard });
  };
  const canExpand = model.mode === "relay"
    || (model.mode === "chain" && model.steps.length > COLLAPSED_CHAIN_TAIL);

  return (
    <section
      aria-label={t(($) => $.relay_workbench.flow.label)}
      data-workflow-flow=""
      data-workflow-mode={model.mode}
      className={cn("min-w-0 space-y-1.5 rounded-md border bg-background/60 px-2 py-1.5", className)}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <div className="min-w-0 flex-1 overflow-x-auto" data-workflow-strip>
          {model.mode === "relay" && <RelayStrip model={model} />}
          {model.mode === "chain" && (
            <ChainStrip model={model} onOpen={openTranscript} onExpand={() => setExpanded(true)} />
          )}
          {model.mode === "single" && <SingleStrip model={model} onOpen={openTranscript} />}
        </div>
        {canExpand && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            data-workflow-expand=""
            aria-expanded={expanded}
            aria-label={expanded
              ? t(($) => $.relay_workbench.flow.collapse)
              : t(($) => $.relay_workbench.flow.expand)}
            onClick={() => setExpanded((value) => !value)}
            className="shrink-0 text-muted-foreground"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
          </Button>
        )}
      </div>
      {model.mode === "relay" && <RelaySidepaths model={model} />}
      <NextStepHint hint={model.hint} />
      {expanded && model.mode === "relay" && <RelayExpanded model={model} onOpen={openTranscript} />}
      {transcriptRequest && (
        <FlowTranscriptDialog
          key={transcriptRequest.task.id}
          request={transcriptRequest}
          onClose={() => setTranscriptRequest(null)}
        />
      )}
    </section>
  );
}

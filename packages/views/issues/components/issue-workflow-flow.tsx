"use client";

import { Fragment, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { useReducedMotion } from "@multica/core/appearance";
import { useTaskMessages } from "@multica/core/chat/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import { buttonVariants } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { cn } from "@multica/ui/lib/utils";
import { AgentTranscriptDialog } from "../../common/task-transcript/agent-transcript-dialog";
import { buildTimeline } from "../../common/task-transcript/build-timeline";
import { useT } from "../../i18n";
import { compareActiveIssueTasks } from "./active-task-order";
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
  | "starting"
  | "queued"
  | "next"
  | "pending"
  | "skipped"
  | "waived"
  | "warning"
  | "danger";

export type WorkflowHintTone = "info" | "success" | "warning" | "danger" | "muted";

export type WorkflowHintKind =
  | "queued_dependency"
  | "coding"
  | "reviewing"
  | "reviewing_direct"
  | "b1_pending"
  | "b2_blocked"
  | "full_testing"
  | "approved_pending_review"
  | "approved_delivered"
  | "approved"
  | "approved_waived"
  | "approved_waived_pending_review"
  | "approved_waived_delivered"
  | "approved_unverified_pending_review"
  | "approved_unverified_delivered"
  | "approved_unverified"
  | "paused"
  | "failed"
  | "chain_running"
  | "chain_starting"
  | "chain_queued"
  | "chain_completed"
  | "chain_failed"
  | "single_running"
  | "single_starting"
  | "single_queued"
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

export type WorkflowFullTestOutcome = "passed" | "direct" | "waived" | "unverified";

type RelayStageStates = Record<"coding" | "reviewing" | "full_testing" | "delivery", WorkflowStepState>;

type RelayPipelineStep = "coding" | "reviewing" | "full_testing";
type RelayCoderStep = "coding" | "full_testing" | "unknown";

export interface WorkflowRelayStep {
  id: WorkflowRelayStepId;
  state: WorkflowStepState;
  agentId?: string | null;
  round?: number;
  maxRounds?: number;
  freshReview?: boolean;
  skipped?: boolean;
  skipReason?: "direct" | "waived";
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
  fullTestOutcome?: WorkflowFullTestOutcome;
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
  collapsedSteps: WorkflowChainStep[];
  tailSteps: WorkflowChainStep[];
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

const FULL_TEST_STEP_TOKENS = new Set(["full_test", "full-test", "fulltest", "full_testing"]);

const PROTECTED_PATH_TITLE = "Protected path guardrail triggered";

type RelayFullTestVerdict = "PASS" | "FAIL" | "ENV_BLOCKED" | "FIXED_FOR_REVIEW";
type RelayReviewVerdict = "APPROVE" | "REVISE" | "BLOCKED";

const FULL_TEST_VERDICT_RANK: Record<RelayFullTestVerdict, number> = {
  PASS: 1,
  FIXED_FOR_REVIEW: 2,
  ENV_BLOCKED: 3,
  FAIL: 4,
};

const REVIEW_VERDICT_RANK: Record<RelayReviewVerdict, number> = {
  APPROVE: 1,
  REVISE: 2,
  BLOCKED: 3,
};

const NODE_STATE_CLASS: Record<WorkflowStepState, string> = {
  done: "border-success/35 bg-success/5",
  active: "border-info/60 bg-info/10",
  starting: "border-info/50 bg-info/5",
  queued: "border-dashed border-info/50 bg-background/60",
  warning: "border-warning/60 bg-warning/10",
  danger: "border-destructive/60 bg-destructive/10 text-destructive",
  next: "border-dashed border-info/50 bg-background/60",
  skipped: "border-success/30 bg-success/5",
  waived: "border-warning/50 bg-warning/5",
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
  switch (status) {
    case "completed": return "done";
    case "running": return "active";
    case "dispatched":
    case "waiting_local_directory": return "starting";
    case "queued":
    case "deferred": return "queued";
    case "failed":
    case "cancelled": return "danger";
    default: return "pending";
  }
}

function workflowStepLabel(task: AgentTask): string | null {
  const step = task.workflow_step?.trim();
  return step ? step : null;
}

function lineageParentId(task: AgentTask): string | null {
  return task.parent_task_id
    || task.attribution?.retry_of_task_id
    || task.attribution?.rerun_of_task_id
    || null;
}

/** Use only the latest attempt of each retry/rerun lineage for derived state and hints. */
function collapseRetryLineage(tasks: readonly AgentTask[]): AgentTask[] {
  const ordered = sortTasksByCreated(tasks);
  const byId = new Map(ordered.map((task) => [task.id, task]));
  const rootOf = (task: AgentTask): string => {
    const seen = new Set<string>([task.id]);
    let current = task;
    while (true) {
      const parentId = lineageParentId(current);
      if (!parentId || seen.has(parentId)) return current.id;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) return parentId;
      current = parent;
    }
  };
  const latestByRoot = new Map<string, AgentTask>();
  for (const task of ordered) {
    latestByRoot.set(rootOf(task), task);
  }
  return ordered.filter((task) => latestByRoot.get(rootOf(task))?.id === task.id);
}

function relayTaskResultText(task: AgentTask): string {
  const parts: string[] = [];
  const append = (value: unknown) => {
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  };
  append(task.result);
  if (task.result && typeof task.result === "object") {
    const record = task.result as Record<string, unknown>;
    for (const key of ["comment", "output", "summary", "text", "message"]) append(record[key]);
  }
  append(task.error);
  return parts.join("\n");
}

function relayTaskHandoffNote(task: AgentTask): string {
  // Task responses carry handoff_note through the loose task schema even
  // though the shared client type does not expose it.
  const value = (task as unknown as Record<string, unknown>).handoff_note;
  return typeof value === "string" ? value : "";
}

function relayTaskMentionsFullTest(handoff: string): boolean {
  return handoff.includes("— Full test") || handoff.includes("FULL_TEST: PASS | FAIL");
}

function normalizeEvidenceText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s>*_`#\-•]+/, "").replace(/[*_` \t\r]+$/, ""))
    .join("\n");
}

function parseFullTestVerdict(text: string): RelayFullTestVerdict | null {
  if (!text) return null;
  const normalized = normalizeEvidenceText(text);
  let verdict: RelayFullTestVerdict | null = null;
  for (const match of normalized.matchAll(
    /^FULL_TEST\s*[:：]\s*[*_`]*\s*(PASS|FAIL|ENV_BLOCKED|FIXED_FOR_REVIEW)\b(?![ \t]*\|)/gim,
  )) {
    const candidate = match[1]?.toUpperCase() as RelayFullTestVerdict | undefined;
    if (candidate && (!verdict || FULL_TEST_VERDICT_RANK[candidate] > FULL_TEST_VERDICT_RANK[verdict])) {
      verdict = candidate;
    }
  }
  return verdict;
}

function parseReviewVerdict(text: string): RelayReviewVerdict | null {
  if (!text) return null;
  const normalized = normalizeEvidenceText(text);
  let verdict: RelayReviewVerdict | null = null;
  for (const match of normalized.matchAll(
    /^VERDICT\s*[:：]\s*[*_`]*\s*(APPROVE|REVISE|BLOCKED)\b(?![ \t]*\|)/gim,
  )) {
    const candidate = match[1]?.toUpperCase() as RelayReviewVerdict | undefined;
    if (candidate && (!verdict || REVIEW_VERDICT_RANK[candidate] > REVIEW_VERDICT_RANK[verdict])) {
      verdict = candidate;
    }
  }
  return verdict;
}

function parseLeadDecision(text: string): "APPROVE_AS_IS" | "UPDATE_FULL_TEST" | null {
  if (!text) return null;
  const normalized = normalizeEvidenceText(text);
  const decisions = new Set<string>();
  for (const match of normalized.matchAll(
    /^LEAD_DECISION\s*[:：]\s*[*_`]*\s*(UPDATE[_\s-]?FULL[_\s-]?TEST|APPROVE[_\s-]?AS[_\s-]?IS|ESCALATE[_\s-]?B2|ESCALATE|A|B)\b(?![ \t]*\|)/gim,
  )) {
    if (!match[1]) continue;
    const decision = match[1].toUpperCase().replace(/[\s-]+/g, "_");
    decisions.add(decision === "ESCALATE" ? "ESCALATE_B2" : decision);
  }
  if (decisions.size !== 1) return null;
  const decision = decisions.values().next().value;
  return decision === "APPROVE_AS_IS" || decision === "UPDATE_FULL_TEST" ? decision : null;
}

function normalizeDecisionChoice(choice: string | null | undefined): string {
  return choice?.trim().toLowerCase() ?? "";
}

function decisionTime(decision: RelayDecision): number {
  const ms = Date.parse(decision.resolved_at ?? decision.created_at);
  return Number.isFinite(ms) ? ms : 0;
}

function latestResolvedDecision(
  decisions: readonly RelayDecision[],
  category?: RelayDecision["category"],
): RelayDecision | undefined {
  return decisions
    .filter((decision) => decision.status === "resolved" && (!category || decision.category === category))
    .toSorted((a, b) => decisionTime(a) - decisionTime(b))
    .at(-1);
}

function relayProgressStates(
  stage: string,
  hasFullTestCmd: boolean,
  fullTestOutcome: WorkflowFullTestOutcome | undefined,
): RelayStageStates {
  switch (stage) {
    case "queued_dependency":
      return { coding: "next", reviewing: "pending", full_testing: "pending", delivery: "pending" };
    case "coding":
      return { coding: "active", reviewing: "next", full_testing: "pending", delivery: "pending" };
    case "reviewing":
      return hasFullTestCmd
        ? { coding: "done", reviewing: "active", full_testing: "next", delivery: "pending" }
        : { coding: "done", reviewing: "active", full_testing: "skipped", delivery: "next" };
    case "b1_pending":
    case "b2_blocked":
    case "failed":
      // The caller replaces blocked and failed states with task evidence.
      return { coding: "pending", reviewing: "pending", full_testing: "pending", delivery: "pending" };
    case "full_testing":
      return { coding: "done", reviewing: "done", full_testing: "active", delivery: "next" };
    case "approved":
      return {
        coding: "done",
        reviewing: "done",
        full_testing: fullTestOutcome === "direct"
          ? "skipped"
          : fullTestOutcome === "waived"
            ? "waived"
            : fullTestOutcome === "passed"
              ? "done"
              : "warning",
        delivery: "done",
      };
    default:
      return { coding: "pending", reviewing: "pending", full_testing: "pending", delivery: "pending" };
  }
}

interface RelayHistoryEvidence {
  states: RelayStageStates;
  fullTestVerdict: RelayFullTestVerdict | null;
  leadApproveAsIs: boolean;
}

/**
 * Reconstruct reached stages from the tasks that actually ran so a blocked or
 * failed run never marks a stage complete without completion evidence.
 */
function analyzeRelayHistory(
  history: readonly AgentTask[],
  run: RelayRun,
  stage: string,
  decisions: readonly RelayDecision[],
): RelayHistoryEvidence {
  const states: RelayStageStates = {
    coding: "pending",
    reviewing: "pending",
    full_testing: "pending",
    delivery: "pending",
  };
  const hasFullTestCmd = Boolean(run.full_test_cmd?.trim());
  let nextCoderStep: RelayCoderStep = "coding";
  let lastPipelineStep: RelayPipelineStep | null = null;
  let lastFullTestVerdict: RelayFullTestVerdict | null = null;
  let leadApproveAsIs = false;
  let pendingRetest = false;

  for (const task of collapseRetryLineage(history)) {
    const role = relayRoleForAgent(task.agent_id, run);
    if (role === "lead") {
      const parsedDecision = parseLeadDecision(relayTaskResultText(task));
      const latestB1 = latestResolvedDecision(decisions, "b1");
      const fallbackChoice = latestB1 ? normalizeDecisionChoice(latestB1.chosen_option).toUpperCase() : "";
      const leadDecision = parsedDecision
        ?? (fallbackChoice === "UPDATE_FULL_TEST" || fallbackChoice === "APPROVE_AS_IS"
          ? fallbackChoice
          : null);
      if (leadDecision === "UPDATE_FULL_TEST") {
        nextCoderStep = hasFullTestCmd ? "full_testing" : "coding";
        pendingRetest = hasFullTestCmd;
      } else if (leadDecision === "APPROVE_AS_IS") {
        leadApproveAsIs = true;
        nextCoderStep = "coding";
      }
      continue;
    }
    if (role !== "coder" && role !== "reviewer") {
      continue;
    }

    if (role === "reviewer") {
      const reviewVerdict = task.status === "completed"
        ? parseReviewVerdict(relayTaskResultText(task))
        : null;
      if (task.status === "completed") {
        states.reviewing = "done";
        if (!hasFullTestCmd || reviewVerdict === "REVISE" || reviewVerdict === "BLOCKED") {
          nextCoderStep = "coding";
        } else if (reviewVerdict === "APPROVE") {
          nextCoderStep = "full_testing";
        } else {
          // Timeline responses strip protocol text, so a structured APPROVE
          // and a structured REVISE look identical here. Wait for a handoff
          // or result line before attributing the next coder task.
          nextCoderStep = "unknown";
        }
      } else if (task.status === "failed" || task.status === "cancelled") {
        states.reviewing = "danger";
      } else if (LIVE_TASK_STATUSES.has(task.status)) {
        states.reviewing = "active";
      }
      lastPipelineStep = "reviewing";
      continue;
    }

    const resultText = relayTaskResultText(task);
    const fullTestVerdict = parseFullTestVerdict(resultText);
    const explicitStep = task.workflow_step?.trim().toLowerCase() ?? "";
    const handoff = relayTaskHandoffNote(task);
    const explicitFullTest = FULL_TEST_STEP_TOKENS.has(explicitStep)
      || relayTaskMentionsFullTest(handoff);
    const explicitCoding = explicitStep === "coding" || explicitStep === "coder"
      || handoff.includes("— Coding");
    const decisionRequestsRetest = hasFullTestCmd
      && lastPipelineStep === "full_testing"
      && lastFullTestVerdict === "ENV_BLOCKED"
      && normalizeDecisionChoice(latestResolvedDecision(decisions, "b1")?.chosen_option) === "update_full_test";
    let step: RelayCoderStep;
    if (task.id === run.active_task_id && stage === "full_testing") step = "full_testing";
    else if (task.id === run.active_task_id && stage === "coding") step = "coding";
    else if (explicitCoding) step = "coding";
    else if (explicitFullTest) step = "full_testing";
    else if (fullTestVerdict !== null) step = "full_testing";
    else if (hasFullTestCmd && (nextCoderStep === "full_testing" || pendingRetest || decisionRequestsRetest)) {
      step = "full_testing";
    } else step = nextCoderStep;

    const recordedVerdict = task.status === "completed" ? fullTestVerdict : null;
    if (step === "full_testing") {
      pendingRetest = false;
      if (task.status === "completed") {
        lastFullTestVerdict = recordedVerdict;
        states.full_testing = recordedVerdict === "PASS" ? "done" : "warning";
      } else if (task.status === "failed" || task.status === "cancelled") {
        lastFullTestVerdict = null;
        states.full_testing = "danger";
      } else if (LIVE_TASK_STATUSES.has(task.status)) {
        lastFullTestVerdict = null;
        states.full_testing = "active";
      }
      nextCoderStep = "coding";
      lastPipelineStep = "full_testing";
    } else if (step === "coding") {
      pendingRetest = false;
      if (task.status === "completed") states.coding = "done";
      else if (task.status === "failed" || task.status === "cancelled") states.coding = "danger";
      else if (LIVE_TASK_STATUSES.has(task.status)) states.coding = "active";
      nextCoderStep = "coding";
      lastPipelineStep = "coding";
    } else {
      pendingRetest = false;
      // A failed coder task after a verdict-less review could be a rework
      // failure or a full-test failure. Keep the stage unconfirmed instead of
      // marking coding red until history evidence identifies it.
      if (
        states.full_testing === "pending"
        && (task.status === "failed" || task.status === "cancelled" || LIVE_TASK_STATUSES.has(task.status))
      ) {
        states.full_testing = "warning";
      }
      nextCoderStep = "unknown";
      lastPipelineStep = null;
    }
  }
  return { states, fullTestVerdict: lastFullTestVerdict, leadApproveAsIs };
}

function deliveryHasAcceptanceEvidence(run: RelayRun): boolean {
  const delivery = run.delivery;
  if (!delivery) return false;
  return Boolean(
    delivery.commit_sha?.trim()
      || delivery.branch?.trim()
      || delivery.diff_stat?.trim()
      || delivery.diff_preview?.trim()
      || delivery.test_summary?.trim()
      || delivery.dirty_files?.length,
  );
}

function hasB1ApproveAsIsDecision(decisions: readonly RelayDecision[]): boolean {
  return decisions.some(
    (decision) =>
      decision.status === "resolved"
      && decision.category === "b1"
      && normalizeDecisionChoice(decision.chosen_option) === "approve_as_is",
  );
}

function isB2ReleaseDecision(decision: RelayDecision): boolean {
  if (decision.status !== "resolved" || decision.category !== "b2") return false;
  const choice = normalizeDecisionChoice(decision.chosen_option);
  if (!choice) return false;
  if (choice === "approve_as_is") return true;
  if (choice === "b") return false;
  if (choice === "a") return decision.title === PROTECTED_PATH_TITLE;
  return !decision.options.some((option) => normalizeDecisionChoice(option.id) === choice);
}

function deriveFullTestOutcome(
  stage: string,
  hasFullTestCmd: boolean,
  run: RelayRun,
  decisions: readonly RelayDecision[],
  evidence: RelayHistoryEvidence,
): WorkflowFullTestOutcome | undefined {
  if (stage !== "approved") return undefined;
  if (!hasFullTestCmd) return "direct";
  if (evidence.fullTestVerdict === "PASS") return "passed";
  if (hasB1ApproveAsIsDecision(decisions) || evidence.leadApproveAsIs) return "waived";
  const hasSubmissionEvidence = evidence.fullTestVerdict === null && deliveryHasAcceptanceEvidence(run);
  const b2Releases = decisions.filter(isB2ReleaseDecision);
  if (b2Releases.length > 0) {
    // Only the protected-path guardrail releases a run after a passing full
    // test; the approval card keeps that submission's Git metadata.
    const releasedAfterFullTest = b2Releases.some((decision) => decision.title === PROTECTED_PATH_TITLE);
    return releasedAfterFullTest && hasSubmissionEvidence ? "passed" : "waived";
  }
  if (hasSubmissionEvidence) return "passed";
  return "unverified";
}

function pauseStates(
  states: RelayStageStates,
): RelayStageStates {
  return {
    coding: states.coding === "active" ? "warning" : states.coding,
    reviewing: states.reviewing === "active" ? "warning" : states.reviewing,
    full_testing: states.full_testing === "active" ? "warning" : states.full_testing,
    delivery: states.delivery === "active" ? "warning" : states.delivery,
  };
}

function deriveRelayHint(
  run: RelayRun,
  hasFullTestCmd: boolean,
  fullTestOutcome: WorkflowFullTestOutcome | undefined,
): WorkflowHint {
  const roundInfo = { round: run.round, maxRounds: run.max_total_rounds };
  switch (run.stage) {
    case "queued_dependency":
      return { kind: "queued_dependency", tone: "info", current: "queued_dependency", next: "coding", ...roundInfo };
    case "coding":
      return { kind: "coding", tone: "info", current: "coding", next: "reviewing", agentId: run.coder_agent_id, ...roundInfo };
    case "reviewing":
      return {
        kind: hasFullTestCmd ? "reviewing" : "reviewing_direct",
        tone: "info",
        current: "reviewing",
        next: hasFullTestCmd ? "full_testing" : "delivery",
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
      if (fullTestOutcome === "waived") {
        if (deliveryStatus === "pending_review") {
          return {
            kind: "approved_waived_pending_review",
            tone: "warning",
            current: "approved",
            next: "confirm_delivery",
            ...roundInfo,
          };
        }
        if (deliveryStatus === "delivered") {
          return {
            kind: "approved_waived_delivered",
            tone: "success",
            current: "approved",
            next: null,
            ...roundInfo,
          };
        }
        return { kind: "approved_waived", tone: "success", current: "approved", next: null, ...roundInfo };
      }
      if (fullTestOutcome === "unverified") {
        if (deliveryStatus === "pending_review") {
          return {
            kind: "approved_unverified_pending_review",
            tone: "warning",
            current: "approved",
            next: "confirm_delivery",
            ...roundInfo,
          };
        }
        if (deliveryStatus === "delivered") {
          return {
            kind: "approved_unverified_delivered",
            tone: "warning",
            current: "approved",
            next: null,
            ...roundInfo,
          };
        }
        return { kind: "approved_unverified", tone: "warning", current: "approved", next: null, ...roundInfo };
      }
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

/** Blocked or failed runs reconstruct stage progress from task evidence. */
export function relayNeedsHistoryEvidence(
  run: Pick<RelayRun, "stage" | "paused_from_stage">,
): boolean {
  const stage = run.stage === "paused" ? run.paused_from_stage : run.stage;
  return stage === "b1_pending" || stage === "b2_blocked" || stage === "failed";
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
  const evidence = analyzeRelayHistory(history, run, effectiveStage, decisions);
  const fullTestOutcome = deriveFullTestOutcome(
    effectiveStage,
    hasFullTestCmd,
    run,
    decisions,
    evidence,
  );
  const blockedOrFailed = relayNeedsHistoryEvidence(run);
  const storedStates = blockedOrFailed
    ? evidence.states
    : relayProgressStates(effectiveStage, hasFullTestCmd, fullTestOutcome);
  const progressedStates = effectiveStage === "approved" && run.delivery?.status === "pending_review"
    ? { ...storedStates, delivery: "active" as const }
    : storedStates;
  const states = paused ? pauseStates(progressedStates) : progressedStates;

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
      skipped: states.full_testing === "skipped" || states.full_testing === "waived",
      skipReason: states.full_testing === "skipped"
        ? "direct"
        : states.full_testing === "waived"
          ? "waived"
          : undefined,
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
    hint: deriveRelayHint(run, hasFullTestCmd, fullTestOutcome),
    fullTestOutcome,
  };
}

function deriveChainHint(steps: readonly WorkflowChainStep[]): WorkflowHint {
  const pending = steps.filter(
    (step) => step.state === "active" || step.state === "starting" || step.state === "queued",
  );
  if (pending.length > 0) {
    const next = pending.toSorted((a, b) => compareActiveIssueTasks(a.task, b.task))[0]!;
    if (next.state === "active") {
      return {
        kind: "chain_running",
        tone: "info",
        current: "running",
        next: "output",
        agentId: next.task.agent_id,
        stepLabel: next.workflowStep,
      };
    }
    if (next.state === "starting") {
      return {
        kind: "chain_starting",
        tone: "info",
        current: "starting",
        next: "output",
        agentId: next.task.agent_id,
        stepLabel: next.workflowStep,
      };
    }
    return {
      kind: "chain_queued",
      tone: "info",
      current: "queued",
      next: "start",
      agentId: next.task.agent_id,
      stepLabel: next.workflowStep,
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

function chainSteps(tasks: readonly AgentTask[]): WorkflowChainStep[] {
  return tasks.map((task) => ({
    task,
    workflowStep: workflowStepLabel(task),
    state: chainStepState(task.status),
    duration: taskDuration(task),
  }));
}

function deriveChainModel(
  tasks: readonly AgentTask[],
  expanded: boolean,
  limit: number,
): WorkflowChainModel {
  const steps = chainSteps(sortTasksByCreated(tasks));
  const splitIndex = Math.max(0, steps.length - limit);
  const collapsedSteps = steps.slice(0, splitIndex);
  const tailSteps = steps.slice(splitIndex);
  const visibleSteps = expanded ? steps : tailSteps;
  return {
    mode: "chain",
    steps,
    visibleSteps,
    collapsedSteps,
    tailSteps,
    collapsedCount: steps.length - visibleSteps.length,
    // The hint speaks for the current attempt; the timeline keeps every run.
    hint: deriveChainHint(chainSteps(collapseRetryLineage(tasks))),
  };
}

function deriveSingleModel(task: AgentTask): WorkflowSingleModel {
  const completed = task.status === "completed";
  const running = task.status === "running";
  const starting = task.status === "dispatched" || task.status === "waiting_local_directory";
  const failed = task.status === "failed" || task.status === "cancelled";
  const segments = completed
    ? { dispatched: "done" as const, run: "done" as const, conclusion: "done" as const }
    : running
      ? { dispatched: "done" as const, run: "active" as const, conclusion: "next" as const }
      : starting
        ? { dispatched: "done" as const, run: "starting" as const, conclusion: "next" as const }
        : failed
          ? { dispatched: "done" as const, run: "danger" as const, conclusion: "pending" as const }
          : { dispatched: "pending" as const, run: "queued" as const, conclusion: "pending" as const };
  const stepLabel = workflowStepLabel(task);
  const hint: WorkflowHint = completed
    ? {
          kind: "single_completed",
          tone: "success",
          current: "completed",
          next: null,
          agentId: task.agent_id,
          stepLabel,
        }
    : running
      ? {
          kind: "single_running",
          tone: "info",
          current: "running",
          next: "output",
          agentId: task.agent_id,
          stepLabel,
        }
      : starting
        ? {
            kind: "single_starting",
            tone: "info",
            current: "starting",
            next: "output",
            agentId: task.agent_id,
            stepLabel,
          }
        : failed
          ? {
              kind: "single_failed",
              tone: "danger",
              current: "failed",
              next: "rerun",
              agentId: task.agent_id,
              stepLabel,
            }
          : {
              kind: "single_queued",
              tone: "info",
              current: "queued",
              next: "start",
              agentId: task.agent_id,
              stepLabel,
            };
  return { mode: "single", task, duration: taskDuration(task), segments, hint };
}

function pickSingleTask(tasks: readonly AgentTask[]): AgentTask {
  const active = tasks
    .filter((task) => LIVE_TASK_STATUSES.has(task.status))
    .toSorted(compareActiveIssueTasks);
  return active[0] ?? sortTasksByCreated(tasks).at(-1)!;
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
  return deriveSingleModel(pickSingleTask(tasks));
}

function StateMark({ state }: { state: WorkflowStepState }) {
  if (state === "done") {
    return <Check aria-hidden data-workflow-check className="size-3.5 shrink-0 text-success" />;
  }
  if (state === "skipped" || state === "waived") {
    return (
      <SkipForward
        aria-hidden
        data-workflow-skip
        className={cn("size-3.5 shrink-0", state === "waived" ? "text-warning" : "text-success")}
      />
    );
  }
  if (state === "starting") {
    return <span aria-hidden data-workflow-starting className="size-2 shrink-0 rounded-full bg-info/60" />;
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
      className={cn(
        "size-3 shrink-0",
        state === "next" || state === "queued" ? "text-info/70" : "text-muted-foreground/50",
      )}
    />
  );
}

function useWorkflowStepLabel(): (step: string | null | undefined) => string | null {
  const { t } = useT("issues");
  return (step) => {
    const trimmed = step?.trim();
    if (!trimmed) return null;
    switch (trimmed.toLowerCase()) {
      case "backlog": return t(($) => $.status.backlog);
      case "todo": return t(($) => $.status.todo);
      case "in_progress": return t(($) => $.status.in_progress);
      case "in_review": return t(($) => $.status.in_review);
      case "done": return t(($) => $.status.done);
      case "blocked": return t(($) => $.status.blocked);
      case "cancelled": return t(($) => $.status.cancelled);
      default: return trimmed;
    }
  };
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
          data-workflow-skip-reason={step.skipReason}
          className={cn(
            "rounded-full border px-1.5 text-micro",
            step.skipReason === "waived"
              ? "border-warning/40 text-warning"
              : "border-success/40 text-success",
          )}
        >
          {step.skipReason === "waived"
            ? t(($) => $.relay_workbench.flow.skipped_waived)
            : t(($) => $.relay_workbench.flow.skipped_direct)}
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
  const workflowStep = useWorkflowStepLabel()(task.workflow_step);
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
      {workflowStep && (
        <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-micro text-muted-foreground">
          {workflowStep}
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
  const label = useWorkflowStepLabel()(step.workflowStep) ?? getActorName("agent", step.task.agent_id);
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

const CHAIN_PANEL_CLASS = "shrink-0 w-(--collapsible-panel-width) h-auto transition-[width,opacity] data-starting-style:h-auto data-ending-style:h-auto data-starting-style:w-0 data-ending-style:w-0";

function ChainStrip({ model, expanded, onOpen, onExpand, reduceMotion }: {
  model: WorkflowChainModel;
  expanded: boolean;
  onOpen: (task: AgentTask, fromKeyboard: boolean) => void;
  onExpand: (fromKeyboard: boolean) => void;
  reduceMotion: boolean;
}) {
  const { t } = useT("issues");
  const earlierCount = model.collapsedSteps.length;
  return (
    <div className="flex w-max items-center" data-workflow-chain-strip>
      {earlierCount > 0 && (
        <CollapsibleContent
          data-workflow-chain-earlier-panel=""
          className={cn(CHAIN_PANEL_CLASS, reduceMotion && "transition-none")}
        >
          <div className="flex w-max items-center" data-workflow-chain-earlier>
            {model.collapsedSteps.map((step) => (
              <Fragment key={step.task.id}>
                <ChainStepNode step={step} onOpen={onOpen} />
                <ChevronRight aria-hidden data-workflow-connector className="mx-1 size-3 shrink-0 text-muted-foreground/60" />
              </Fragment>
            ))}
          </div>
        </CollapsibleContent>
      )}
      {earlierCount > 0 && (
        <Collapsible
          open={!expanded}
          className="shrink-0"
          data-workflow-collapsed-slot=""
          data-expanded={expanded ? "true" : "false"}
        >
          <CollapsibleContent
            data-workflow-collapsed-panel=""
            className={cn(CHAIN_PANEL_CLASS, reduceMotion && "transition-none")}
          >
            <div className="flex w-max items-center">
              <button
                type="button"
                data-workflow-collapsed={earlierCount}
                aria-label={t(($) => $.relay_workbench.flow.show_earlier, { count: earlierCount })}
                onClick={(event) => onExpand(event.detail === 0)}
                className="shrink-0 rounded-md border border-dashed px-2 py-1 text-caption text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring motion-reduce:transition-none"
              >
                {t(($) => $.relay_workbench.flow.collapsed_more, { count: earlierCount })}
              </button>
              <ChevronRight aria-hidden data-workflow-connector className="mx-1 size-3 shrink-0 text-muted-foreground/60" />
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      {model.tailSteps.map((step, index) => (
        <Fragment key={step.task.id}>
          {index > 0 && (
            <ChevronRight aria-hidden data-workflow-connector className="mx-1 size-3 shrink-0 text-muted-foreground/60" />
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
  const workflowStep = useWorkflowStepLabel()(model.task.workflow_step);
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
  const stepName = useWorkflowStepLabel()(hint.stepLabel)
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
    case "reviewing_direct":
      text = hint.fresh
        ? t(($) => $.relay_workbench.flow.hint_reviewing_direct_fresh, { round: hint.round ?? 0 })
        : t(($) => $.relay_workbench.flow.hint_reviewing_direct, {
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
    case "approved_waived_pending_review":
      text = t(($) => $.relay_workbench.flow.hint_approved_waived_pending_review);
      break;
    case "approved_waived_delivered":
      text = t(($) => $.relay_workbench.flow.hint_approved_waived_delivered);
      break;
    case "approved_waived":
      text = t(($) => $.relay_workbench.flow.hint_approved_waived);
      break;
    case "approved_unverified_pending_review":
      text = t(($) => $.relay_workbench.flow.hint_approved_unverified_pending_review);
      break;
    case "approved_unverified_delivered":
      text = t(($) => $.relay_workbench.flow.hint_approved_unverified_delivered);
      break;
    case "approved_unverified":
      text = t(($) => $.relay_workbench.flow.hint_approved_unverified);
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
    case "chain_starting":
      text = t(($) => $.relay_workbench.flow.hint_chain_starting, { step: stepName });
      break;
    case "chain_queued":
      text = t(($) => $.relay_workbench.flow.hint_chain_queued, { step: stepName });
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
    case "single_starting":
      text = t(($) => $.relay_workbench.flow.hint_single_starting, { step: stepName });
      break;
    case "single_queued":
      text = t(($) => $.relay_workbench.flow.hint_single_queued, { step: stepName });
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
  taskId: string;
  fromKeyboard: boolean;
}

function FlowTranscriptDialog({ task, fromKeyboard, onClose }: {
  task: AgentTask;
  fromKeyboard: boolean;
  onClose: () => void;
}) {
  const isLive = task.status === "running";
  const { data } = useTaskMessages(task.id, isLive, true);
  const items = useMemo(() => buildTimeline(data ?? []), [data]);
  const { getActorName } = useActorName();
  return (
    <AgentTranscriptDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      task={task}
      items={items}
      agentName={getActorName("agent", task.agent_id)}
      isLive={isLive}
      finalFocus={fromKeyboard}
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
  const reduceMotion = useReducedMotion();
  const [expanded, setExpanded] = useState(false);
  const [transcriptRequest, setTranscriptRequest] = useState<TranscriptRequest | null>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const focusExpandRef = useRef(false);
  const model = useMemo(
    () => deriveIssueWorkflowModel({ mode, run, tasks, decisions, expanded }),
    [mode, run, tasks, decisions, expanded],
  );
  useLayoutEffect(() => {
    if (expanded && focusExpandRef.current) {
      focusExpandRef.current = false;
      expandRef.current?.focus();
    }
  }, [expanded]);
  if (!model) return null;

  const openTranscript = (task: AgentTask, fromKeyboard: boolean) => {
    setTranscriptRequest({ taskId: task.id, fromKeyboard });
  };
  const expandFromKeyboard = (fromKeyboard: boolean) => {
    focusExpandRef.current = fromKeyboard;
    setExpanded(true);
  };
  const transcriptTask = transcriptRequest
    ? tasks.find((task) => task.id === transcriptRequest.taskId && !task.restricted) ?? null
    : null;
  const canExpand = model.mode === "relay"
    || (model.mode === "chain" && model.steps.length > COLLAPSED_CHAIN_TAIL);

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      render={
        <section
          aria-label={t(($) => $.relay_workbench.flow.label)}
          data-workflow-flow=""
          data-workflow-mode={model.mode}
          className={cn("min-w-0 space-y-1.5 rounded-md border bg-background/60 px-2 py-1.5", className)}
        />
      }
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <div className="min-w-0 flex-1 overflow-x-auto" data-workflow-strip>
          {model.mode === "relay" && <RelayStrip model={model} />}
          {model.mode === "chain" && (
            <ChainStrip
              model={model}
              expanded={expanded}
              onOpen={openTranscript}
              onExpand={expandFromKeyboard}
              reduceMotion={reduceMotion}
            />
          )}
          {model.mode === "single" && <SingleStrip model={model} onOpen={openTranscript} />}
        </div>
        {canExpand && (
          <CollapsibleTrigger
            ref={expandRef}
            type="button"
            data-workflow-expand=""
            aria-label={expanded
              ? t(($) => $.relay_workbench.flow.collapse)
              : t(($) => $.relay_workbench.flow.expand)}
            className={cn(
              buttonVariants({ variant: "ghost", size: "icon-xs" }),
              "shrink-0 text-muted-foreground",
            )}
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "transition-transform duration-[180ms] ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                reduceMotion && "transition-none",
                expanded && "rotate-90",
              )}
            />
          </CollapsibleTrigger>
        )}
      </div>
      {model.mode === "relay" && <RelaySidepaths model={model} />}
      <NextStepHint hint={model.hint} />
      {model.mode === "relay" && (
        <CollapsibleContent className={cn(reduceMotion && "transition-none")}>
          <RelayExpanded model={model} onOpen={openTranscript} />
        </CollapsibleContent>
      )}
      {transcriptRequest && transcriptTask && (
        <FlowTranscriptDialog
          key={transcriptTask.id}
          task={transcriptTask}
          fromKeyboard={transcriptRequest.fromKeyboard}
          onClose={() => setTranscriptRequest(null)}
        />
      )}
    </Collapsible>
  );
}

import type { Agent, AgentRuntime, AgentTask, RelayRun } from "@multica/core/types";
import { runtimeDisplayName } from "@multica/core/runtimes";
import { useT } from "../../i18n";

export type RelayRole = "coder" | "reviewer" | "lead";

/** The five visible phases of the 8+2 relay pipeline. */
export type RelayPhase = "coder" | "reviewer" | "decisions" | "full_test" | "approved";

export interface RelayAgentMeta {
  agent?: Agent;
  runtime?: AgentRuntime;
  provider?: string;
  runtimeName?: string;
  runtimeStatus?: AgentRuntime["status"];
  model?: string;
  thinkingLevel?: string;
  /** Compact `provider · model · thinking` label; empty when none is known. */
  summary: string;
}

/**
 * Resolve what a relay role actually runs on: the bound runtime's CLI provider
 * plus the agent's model and reasoning effort. Every field is optional because
 * an archived agent or a runtime outside the current list still renders.
 */
export function relayAgentMeta(
  agentId: string | null | undefined,
  agents: readonly Agent[],
  runtimes: readonly AgentRuntime[],
): RelayAgentMeta {
  const agent = agentId ? agents.find((candidate) => candidate.id === agentId) : undefined;
  const runtime = agent ? runtimes.find((candidate) => candidate.id === agent.runtime_id) : undefined;
  const provider = runtime?.provider?.trim() || undefined;
  const model = agent?.model?.trim() || undefined;
  const thinkingLevel = agent?.thinking_level?.trim() || undefined;
  return {
    agent,
    runtime,
    provider,
    runtimeName: runtime ? runtimeDisplayName(runtime) : undefined,
    runtimeStatus: runtime?.status,
    model,
    thinkingLevel,
    summary: [provider, model, thinkingLevel].filter(Boolean).join(" · "),
  };
}

/**
 * The phase the run currently occupies. A paused run keeps its paused-from
 * phase highlighted; a failed run belongs to no phase.
 */
export function relayPipelinePhase(
  stage: string,
  pausedFrom?: string | null,
): RelayPhase | null {
  const effective = stage === "paused" ? pausedFrom : stage;
  switch (effective) {
    case "coding": return "coder";
    case "reviewing": return "reviewer";
    case "b1_pending":
    case "b2_blocked": return "decisions";
    case "full_testing": return "full_test";
    case "approved": return "approved";
    default: return null;
  }
}

export function relayRoleForAgent(
  agentId: string,
  run: Pick<RelayRun, "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id">,
): RelayRole | null {
  if (agentId === run.coder_agent_id) return "coder";
  if (agentId === run.reviewer_agent_id) return "reviewer";
  if (run.lead_agent_id && agentId === run.lead_agent_id) return "lead";
  return null;
}

/**
 * Start creates the run and its first task in one transaction, so the task row
 * can sort before the run; tolerate that skew when filtering by run start.
 */
const RUN_START_TOLERANCE_MS = 5000;

/** Tasks that belong to this relay: created for one of its three roles, and
 * not from before it started. */
export function relayHistoryTasks(
  tasks: readonly AgentTask[],
  run: Pick<
    RelayRun,
    "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "created_at"
  >,
): AgentTask[] {
  const roleIds = new Set(
    [run.coder_agent_id, run.reviewer_agent_id, run.lead_agent_id].filter(
      (id): id is string => !!id,
    ),
  );
  const since = Date.parse(run.created_at) - RUN_START_TOLERANCE_MS;
  return tasks
    .filter(
      (task) =>
        !task.restricted &&
        roleIds.has(task.agent_id) &&
        (task.id === run.active_task_id || Date.parse(task.created_at) >= since),
    )
    .toSorted((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}

/** Compact elapsed time; null when the task never recorded both ends. */
export function formatRelayDuration(startedAt: string, completedAt: string): string | null {
  const elapsed = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const seconds = Math.round(elapsed / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export function useStageLabel() {
  const { t } = useT("issues");
  return (stage: string): string => {
    switch (stage) {
      case "coding": return t(($) => $.relay.stages.coding);
      case "reviewing": return t(($) => $.relay.stages.reviewing);
      case "b1_pending": return t(($) => $.relay.stages.b1_pending);
      case "b2_blocked": return t(($) => $.relay.stages.b2_blocked);
      case "full_testing": return t(($) => $.relay.stages.full_testing);
      case "approved": return t(($) => $.relay.stages.approved);
      case "paused": return t(($) => $.relay.stages.paused);
      case "failed": return t(($) => $.relay.stages.failed);
      case "queued_dependency": return t(($) => $.relay.stages.queued_dependency);
      default: return stage;
    }
  };
}

export function useRoleLabel() {
  const { t } = useT("issues");
  return (role: RelayRole): string => {
    switch (role) {
      case "coder": return t(($) => $.relay.details.role_coder);
      case "reviewer": return t(($) => $.relay.details.role_reviewer);
      case "lead": return t(($) => $.relay.details.role_lead);
    }
  };
}

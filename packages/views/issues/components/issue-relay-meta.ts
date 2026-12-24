import type { Agent, AgentRuntime, AgentTask, RelayRun, TaskMessagePayload } from "@multica/core/types";
import { runtimeDisplayName } from "@multica/core/runtimes";
import { summarizeTaskUsage } from "../../runtimes/utils";
import { useT } from "../../i18n";

export type RelayRole = "coder" | "reviewer" | "lead";

/** Breakdown role label covering full-test executions separately from coding. */
export type RelayRoundRole = "coding" | "review" | "lead" | "full_test";

/** The five visible phases of the 8+2 relay pipeline. */
export type RelayPhase = "coder" | "reviewer" | "decisions" | "full_test" | "approved";

export const RELAY_HEARTBEAT_STALE_SECONDS = 180;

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

/** Compact elapsed duration from a non-negative second count. */
export function formatRelayElapsedSeconds(totalSeconds: number): string | null {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return null;
  const seconds = Math.round(totalSeconds);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

/** Compact elapsed time; null when the task never recorded both ends. */
export function formatRelayDuration(startedAt: string, completedAt: string): string | null {
  const elapsed = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  return formatRelayElapsedSeconds(elapsed / 1000);
}

const HOME_PREFIX_RE = /^(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/])/;
const INLINE_HOME_PREFIX_RE = /(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/])/g;
const GIT_STATUS_PREFIX_RE = /^([MADRCU?!]{1,2}\s+)(.+)$/;

/**
 * Strip host home prefixes or fall back to basename for other absolute paths,
 * matching the server's `relative_work_dir` privacy convention.
 */
export function sanitizeDisplayPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (HOME_PREFIX_RE.test(trimmed)) {
    return trimmed.replace(HOME_PREFIX_RE, "");
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const parts = trimmed.split("/").filter(Boolean);
    return parts.at(-1) ?? trimmed;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? trimmed;
  }
  return trimmed;
}

/** Preserve a leading git status code (e.g. `M `, `?? `) while sanitizing the path. */
export function sanitizeDirtyFileEntry(entry: string): string {
  const match = GIT_STATUS_PREFIX_RE.exec(entry.trim());
  if (!match) return sanitizeDisplayPath(entry);
  return `${match[1]}${sanitizeDisplayPath(match[2]!)}`;
}

/** Scrub home directory prefixes inside multi-line raw text such as diff stats. */
export function sanitizeDisplayText(text: string): string {
  return text.replace(INLINE_HOME_PREFIX_RE, "");
}

export interface DiffStatFile {
  path: string;
  changes: number | null;
  additions: number;
  deletions: number;
  /** Fraction of `+` glyphs in [0, 1] for the proportional bar. */
  addRatio: number;
  /** Fraction of `-` glyphs in [0, 1] for the proportional bar. */
  deleteRatio: number;
  binary: boolean;
  raw: string;
}

export interface ParsedDiffStat {
  files: DiffStatFile[];
  summary: string | null;
  fileCount: number;
  totalInsertions: number | null;
  totalDeletions: number | null;
}

const DIFF_STAT_FILE_RE = /^(.+?)\s+\|\s+(Bin\b.*|(\d+)\s*([+-]*))$/;
const DIFF_STAT_SUMMARY_RE = /^\s*(\d+)\s+files?\s+changed(?:,\s*(\d+)\s+insertions?\(\+\))?(?:,\s*(\d+)\s+deletions?\(-\))?\s*$/;

/**
 * Parse `git diff --stat` output into structured per-file entries.
 * Returns null for empty or non-standard freeform text so callers safely fall
 * back to raw `<pre>` rendering.
 */
export function parseDiffStatFiles(diffStat: string): ParsedDiffStat | null {
  if (!diffStat || !diffStat.trim()) return null;
  const lines = diffStat
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const files: DiffStatFile[] = [];
  let summary: string | null = null;
  let totalInsertions: number | null = null;
  let totalDeletions: number | null = null;
  let summaryFileCount: number | null = null;

  for (const line of lines) {
    const summaryMatch = DIFF_STAT_SUMMARY_RE.exec(line);
    if (summaryMatch) {
      if (summary !== null) return null;
      summary = line;
      summaryFileCount = Number(summaryMatch[1]);
      totalInsertions = summaryMatch[2] !== undefined ? Number(summaryMatch[2]) : 0;
      totalDeletions = summaryMatch[3] !== undefined ? Number(summaryMatch[3]) : 0;
      continue;
    }

    const fileMatch = DIFF_STAT_FILE_RE.exec(line);
    if (!fileMatch) return null;

    const path = sanitizeDisplayPath(fileMatch[1]!);
    if (!path) return null;

    const statBody = fileMatch[2]!;
    if (statBody.startsWith("Bin")) {
      files.push({
        path,
        changes: null,
        additions: 0,
        deletions: 0,
        addRatio: 0,
        deleteRatio: 0,
        binary: true,
        raw: sanitizeDisplayText(line),
      });
      continue;
    }

    const changes = Number(fileMatch[3]);
    const glyphs = fileMatch[4] ?? "";
    const addCount = (glyphs.match(/\+/g) ?? []).length;
    const delCount = (glyphs.match(/-/g) ?? []).length;
    const glyphTotal = addCount + delCount;
    const addRatio = glyphTotal > 0 ? addCount / glyphTotal : 0;
    const deleteRatio = glyphTotal > 0 ? delCount / glyphTotal : 0;
    const additions = glyphTotal > 0 ? Math.round((changes * addCount) / glyphTotal) : 0;
    const deletions = glyphTotal > 0 ? changes - additions : 0;

    files.push({
      path,
      changes,
      additions,
      deletions,
      addRatio,
      deleteRatio,
      binary: false,
      raw: sanitizeDisplayText(line),
    });
  }

  if (files.length === 0) return null;

  return {
    files,
    summary,
    fileCount: summaryFileCount ?? files.length,
    totalInsertions,
    totalDeletions,
  };
}

export interface RelayRoundBreakdownItem {
  task: AgentTask;
  index: number;
  role: RelayRoundRole;
  status: AgentTask["status"];
  durationSeconds: number | null;
  tokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costUsd: number | null;
  durationShare: number;
  tokenShare: number;
  costShare: number;
}

export interface RelayRoundBreakdown {
  items: RelayRoundBreakdownItem[];
  totalDurationSeconds: number;
  totalTokens: number | null;
  totalCostUsd: number | null;
  hasUsage: boolean;
}

function classifyRelayRoundRole(
  task: Pick<AgentTask, "id" | "agent_id" | "workflow_step">,
  run: Pick<RelayRun, "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "stage">,
): RelayRoundRole {
  const step = task.workflow_step?.trim().toLowerCase() ?? "";
  if (step.includes("full_test") || step.includes("full-test") || step.includes("fulltest") || step.includes("full test")) {
    return "full_test";
  }
  if (step.includes("review")) return "review";
  if (step.includes("lead") || step.includes("b1")) return "lead";
  if (step.includes("coding") || step.includes("coder")) return "coding";

  if (run.active_task_id && task.id === run.active_task_id) {
    if (run.stage === "full_testing") return "full_test";
    if (run.stage === "reviewing") return "review";
    if (run.stage === "b1_pending") return "lead";
    if (run.stage === "coding") return "coding";
  }

  const role = relayRoleForAgent(task.agent_id, run);
  if (role === "reviewer") return "review";
  if (role === "lead") return "lead";
  return "coding";
}

/**
 * Chronological per-task breakdown for the relay swimlane: role, duration,
 * tokens, cost, and each slice's share of the run totals.
 */
export function buildRelayRoundBreakdown(
  tasks: readonly AgentTask[],
  run: Pick<
    RelayRun,
    "coder_agent_id" | "reviewer_agent_id" | "lead_agent_id" | "active_task_id" | "created_at" | "stage"
  >,
): RelayRoundBreakdown {
  const history = relayHistoryTasks(tasks, run);
  let totalDurationSeconds = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let hasUsage = false;

  const raw = history.map((task, idx) => {
    let durationSeconds: number | null = null;
    if (task.started_at && task.completed_at) {
      const elapsed = Date.parse(task.completed_at) - Date.parse(task.started_at);
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        durationSeconds = Math.round(elapsed / 1000);
        totalDurationSeconds += durationSeconds;
      }
    }
    const usage = summarizeTaskUsage(task.usage);
    if (usage) {
      hasUsage = true;
      totalTokens += usage.tokens;
      totalCostUsd += usage.cost;
    }
    return {
      task,
      index: idx + 1,
      role: classifyRelayRoundRole(task, run),
      status: task.status,
      durationSeconds,
      tokens: usage ? usage.tokens : null,
      inputTokens: usage ? usage.input : null,
      outputTokens: usage ? usage.output : null,
      cacheReadTokens: usage ? usage.cacheRead : null,
      cacheWriteTokens: usage ? usage.cacheWrite : null,
      costUsd: usage ? usage.cost : null,
    };
  });

  const items: RelayRoundBreakdownItem[] = raw.map((entry) => ({
    ...entry,
    durationShare:
      totalDurationSeconds > 0 && entry.durationSeconds !== null
        ? entry.durationSeconds / totalDurationSeconds
        : 0,
    tokenShare:
      hasUsage && totalTokens > 0 && entry.tokens !== null
        ? entry.tokens / totalTokens
        : 0,
    costShare:
      hasUsage && totalCostUsd > 0 && entry.costUsd !== null
        ? entry.costUsd / totalCostUsd
        : 0,
  }));

  return {
    items,
    totalDurationSeconds,
    totalTokens: hasUsage ? totalTokens : null,
    totalCostUsd: hasUsage ? totalCostUsd : null,
    hasUsage,
  };
}

export interface RelayHeartbeatSnapshot {
  elapsedSeconds: number | null;
  idleSeconds: number | null;
  hasEvent: boolean;
  stale: boolean;
}

/**
 * Compute elapsed runtime and silence since the newest output/tool event.
 * The stale flag only fires while the task is actively `running`, so queued
 * or starting runs do not emit false silence warnings.
 */
export function computeRelayHeartbeat(
  task: Pick<AgentTask, "status" | "started_at" | "dispatched_at" | "created_at">,
  messages: readonly Pick<TaskMessagePayload, "created_at">[] | undefined,
  nowMs: number,
  staleThresholdSeconds = RELAY_HEARTBEAT_STALE_SECONDS,
): RelayHeartbeatSnapshot {
  const startIso = task.started_at ?? task.dispatched_at ?? task.created_at;
  const startMs = Date.parse(startIso);
  const elapsedSeconds = Number.isFinite(startMs)
    ? Math.max(0, Math.floor((nowMs - startMs) / 1000))
    : null;

  let lastEventMs: number | null = null;
  if (messages) {
    for (const msg of messages) {
      if (!msg.created_at) continue;
      const ms = Date.parse(msg.created_at);
      if (Number.isFinite(ms) && (lastEventMs === null || ms > lastEventMs)) {
        lastEventMs = ms;
      }
    }
  }

  const hasEvent = lastEventMs !== null;
  const refMs = lastEventMs ?? (Number.isFinite(startMs) ? startMs : null);
  const idleSeconds = refMs !== null ? Math.max(0, Math.floor((nowMs - refMs) / 1000)) : null;
  const stale =
    task.status === "running" &&
    idleSeconds !== null &&
    idleSeconds >= staleThresholdSeconds;

  return { elapsedSeconds, idleSeconds, hasEvent, stale };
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

export function useRoundRoleLabel() {
  const { t } = useT("issues");
  return (role: RelayRoundRole): string => {
    switch (role) {
      case "coding": return t(($) => $.relay.details.swimlane_role_coding);
      case "review": return t(($) => $.relay.details.swimlane_role_review);
      case "lead": return t(($) => $.relay.details.swimlane_role_lead);
      case "full_test": return t(($) => $.relay.details.swimlane_role_full_test);
    }
  };
}

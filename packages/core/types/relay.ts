/**
 * Server-driven 8+2 relay: alternating coder/reviewer rounds with a lead agent
 * settling B1 trade-offs and a person approving B2 red lines.
 */

export type RelayStage =
  | "coding"
  | "reviewing"
  | "b1_pending"
  | "b2_blocked"
  | "full_testing"
  | "approved"
  | "paused"
  | "failed"
  | "queued_dependency";

export type RelayDecisionCategory = "b1" | "b2";

export type RelayDecisionStatus = "pending" | "resolved" | "overridden";

export type RelayDecisionSource = "lead_agent" | "human";

export type RelayResolvedByActorType = "agent" | "member";

export type RelayDeliveryStatus = "pending_review" | "delivered" | "dismissed";

/**
 * The structured Git card recorded when the relay reaches approval: what the
 * coder committed, on which branch, which tests ran, and who signed it off.
 */
export interface RelayDelivery {
  status: RelayDeliveryStatus | string;
  commit_sha: string;
  branch: string;
  diff_stat: string;
  /** Optional unified diff preview (capped at 16 KiB server-side; omitted for private projects). */
  diff_preview?: string;
  /** Files still uncommitted after the reported commit. */
  dirty_files: string[];
  test_summary: string;
  note: string | null;
  delivered_by_user_id: string | null;
  delivered_at: string | null;
}

export interface RelayDecisionOption {
  id: string;
  label: string;
  recommended: boolean;
}

/** One direct prerequisite a queued relay still waits on. */
export interface RelayWaitingBlocker {
  issue_id: string;
  identifier: string;
  title: string;
  status: string;
  /** The prerequisite's own relay stage, when it has one. */
  relay_stage: string | null;
}

/**
 * The live task behind a working stage: what a person needs to jump from the
 * board into the branch or work dir the agent is running in.
 */
export interface RelayActiveTask {
  id: string;
  status: string;
  agent_id: string;
  runtime_id: string;
  branch_name: string | null;
  work_dir: string | null;
  started_at: string | null;
  created_at: string;
}

/** Workspace-wide 8+2 observability totals. */
export interface WorkspaceRelayMetrics {
  total_runs: number;
  /** Runs in coding, reviewing, b1_pending, full_testing or queued_dependency. */
  active_runs: number;
  approved_runs: number;
  failed_runs: number;
  b2_blocked_runs: number;
  paused_runs: number;
  queued_dependency_runs: number;
  /** Approved in round 1. */
  first_pass_approved_runs: number;
  /** Approved after round 8, i.e. rescued by the round-9 clean review. */
  round_nine_rescue_runs: number;
  /** 0 when the workspace has no approved run. */
  avg_approved_rounds: number;
  b1_total: number;
  b1_overridden: number;
  b2_total: number;
  b2_pending: number;
  /** Structured MCP submissions recorded by relay tasks. */
  structured_submissions: number;
  structured_submissions_reviewing: number;
  structured_submissions_b1_pending: number;
  structured_submissions_full_testing: number;
  total_relay_tasks: number;
  completed_relay_tasks: number;
  /** Summed wall time of terminal tasks that recorded both timestamps. */
  total_duration_seconds: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  /** Provider-reported cost in 1e-10 USD. */
  total_cost_usd_ticks: number;
}

export interface WorkspaceRelayMetricsResponse {
  metrics: WorkspaceRelayMetrics;
}

/** Failure attribution totals across visible workspace relays. */
export interface RelayRevisionBreakdown {
  item_a_count: number;
  b1_count: number;
  b2_count: number;
  full_test_fail_count: number;
}

/** High-rework or failed relay issue summary. */
export interface RelayReworkHotspot {
  issue_id: string;
  identifier: string;
  title: string;
  stage: RelayStage;
  round: number;
  b1_count: number;
  b2_count: number;
}

/** UTC daily outcome bucket for the 14-day relay trend. */
export interface RelayDailyTrendPoint {
  date: string;
  approved_count: number;
  first_pass_count: number;
  failed_count: number;
}

/** Cost and efficiency summary for one (provider, model, role) group. */
export interface RelayModelEfficiencyRow {
  provider: string;
  model: string;
  role: string;
  task_count: number;
  first_pass_rate: number;
  avg_duration_seconds: number;
  total_cost_usd_ticks: number;
  avg_cost_usd_ticks: number;
}

/**
 * Workspace-wide 8+2 quality review analytics. `first_pass_rate` is a ratio in
 * [0, 1] (0 when no visible run is approved).
 */
export interface WorkspaceRelayAnalytics {
  first_pass_rate: number;
  avg_rounds_approved: number;
  multi_round_runs: number;
  failed_runs: number;
  b2_blocked_runs: number;
  revision_breakdown: RelayRevisionBreakdown;
  rework_hotspots: RelayReworkHotspot[];
  daily_trend: RelayDailyTrendPoint[];
  model_efficiency?: RelayModelEfficiencyRow[];
}

export interface RelayDecision {
  id: string;
  relay_run_id: string;
  round: number;
  category: RelayDecisionCategory;
  title: string;
  context_summary: string;
  options: RelayDecisionOption[];
  status: RelayDecisionStatus;
  decision_source: RelayDecisionSource | null;
  chosen_option: string | null;
  resolution_note: string | null;
  resolved_by_actor_type: RelayResolvedByActorType | null;
  resolved_by_actor_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface RelayRun {
  id: string;
  issue_id: string;
  coder_agent_id: string;
  reviewer_agent_id: string;
  lead_agent_id: string | null;
  stage: RelayStage;
  round: number;
  max_context_rounds: number;
  max_total_rounds: number;
  focused_test_cmd: string | null;
  full_test_cmd: string | null;
  active_task_id: string | null;
  pending_handoff_note: string | null;
  last_summary: string | null;
  blocked_reason: string | null;
  paused_from_stage: string | null;
  revision: number;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
  force_fresh_session: boolean;
  can_resume: boolean;
  /** Prerequisites a queued run waits on; empty for every other stage. */
  waiting_on_blockers: RelayWaitingBlocker[];
  /** The approval delivery card; null before the run is approved. */
  delivery: RelayDelivery | null;
  /** The live task of a working stage; null when no task is bound. */
  active_task?: RelayActiveTask | null;
}

export interface IssueRelayState {
  run: RelayRun | null;
  decisions: RelayDecision[];
}

export interface StartIssueRelayInput {
  coder_agent_id: string;
  reviewer_agent_id: string;
  lead_agent_id?: string;
  focused_test_cmd?: string;
  full_test_cmd?: string;
  /** Queue until every direct prerequisite is closed or approved. */
  wait_for_blockers?: boolean;
}

export interface ResolveIssueRelayDecisionInput {
  chosen_option: string;
  resolution_note?: string;
  override?: boolean;
  /** Settles a pending B2 by approving the run where it stands, with no further coding round. */
  accept_approved?: boolean;
}

/** An omitted command keeps the stored one; a blank one clears it. */
export interface UpdateIssueRelayCommandsInput {
  focused_test_cmd?: string;
  full_test_cmd?: string;
}

/** Settles an approved run's delivery card. */
export interface UpdateIssueRelayDeliveryInput {
  action: "mark_delivered" | "dismiss";
  note?: string;
  commit_sha?: string;
}

export interface DispatchIssueRelayDualReviewInput {
  secondary_reviewer_agent_id: string;
  note?: string;
}

export interface DispatchIssueRelayDualReviewResponse {
  task_id: string;
  secondary_reviewer_agent_id: string;
  primary_reviewer_agent_id: string;
  issue_id: string;
}

/**
 * One workspace board row: the relay run flattened at the top level, the issue
 * it works on, and the decisions the overview panel renders without a second
 * request.
 */
export interface WorkspaceRelaySummary extends RelayRun {
  issue_identifier: string;
  issue_title: string;
  issue_status: string;
  /** Project ownership metadata, omitted when the issue is not in a project. */
  project_id?: string | null;
  project_title?: string | null;
  /** Number of B2 decisions still waiting on a person for this run. */
  pending_b2_count: number;
  /** The newest pending B2 decision, or null when none is waiting. */
  pending_b2_decision: RelayDecision | null;
  /** Every B1 decision recorded for this run, newest first. */
  b1_decisions: RelayDecision[];
  /** Direct prerequisite issue IDs (kept even after completion for DAG edges). */
  blocked_by_issue_ids?: string[];
}

export interface WorkspaceRelaysResponse {
  relays: WorkspaceRelaySummary[];
}

/** One visible runtime row in the workspace Dock health snapshot. */
export interface RelayHealthRuntime {
  id: string;
  name: string;
  provider: string;
  status: string;
  cli_version: string;
  last_seen_at: string | null;
  active_task_count: number;
  max_concurrent_tasks?: number | null;
  daemon_max_concurrent_tasks?: number | null;
  rate_limit_status?: string;
  rate_limit_used_percent?: number | null;
  rate_limit_resets_at?: string | null;
}

/** Active or queued local_directory lock entry with host paths redacted. */
export interface RelayHealthDirectoryLock {
  lock_key: string;
  label: string;
  project_name: string | null;
  runtime_id: string | null;
  runtime_name: string | null;
  execution_mode: string;
  restricted: boolean;
  holder_issue_id: string | null;
  holder_issue_identifier: string | null;
  holder_task_status: string | null;
  waiting_issue_ids: string[];
  waiting_issue_identifiers: string[];
}

/** Workspace-wide Dock runtime, directory lock, and alert counters. */
export interface RelayHealthSummary {
  online_runtimes: number;
  total_runtimes: number;
  active_tasks: number;
  waiting_directory_tasks: number;
  orphaned_relays: number;
  pending_b2_decisions: number;
}

export interface WorkspaceRelayHealth {
  runtimes: RelayHealthRuntime[];
  directory_locks: RelayHealthDirectoryLock[];
  summary: RelayHealthSummary;
}

/** One entry in the workspace ordered 8+2 relay queue. */
export interface RelayQueueItem {
  issue_id: string;
  issue_identifier: string;
  issue_title: string;
  issue_status: string;
  relay_run_id: string;
  stage: RelayStage;
  paused_from_stage: string | null;
  round: number;
  max_total_rounds: number;
  position: number;
  blocked_by_issue_ids: string[];
  can_reorder: boolean;
  can_skip: boolean;
  pending_b2_count: number;
  blocked_reason: string | null;
}

export interface WorkspaceRelayQueueResponse {
  items: RelayQueueItem[];
}

export interface SkipWorkspaceRelayQueueResponse {
  skipped_issue_id: string;
  skipped_stage: string;
  reconnected_issue_ids: string[];
  released_issue_ids: string[];
  items: RelayQueueItem[];
}

export interface PauseIssueRelayOptions {
  cancel_active_task?: boolean;
  reason?: string;
}

export type WorkspaceRelayBatchAction = "pause" | "resume";

export interface BatchActionWorkspaceRelaysInput {
  issue_ids: string[];
  action: WorkspaceRelayBatchAction;
  cancel_active_task?: boolean;
  reason?: string;
}

export interface BatchActionWorkspaceRelayItemResult {
  issue_id: string;
  issue_identifier?: string;
  stage?: string;
  code?: string;
  message?: string;
}

export interface BatchActionWorkspaceRelaysResponse {
  succeeded: BatchActionWorkspaceRelayItemResult[];
  failed: BatchActionWorkspaceRelayItemResult[];
}

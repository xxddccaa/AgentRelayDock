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

/**
 * One workspace board row: the relay run flattened at the top level, the issue
 * it works on, and the decisions the overview panel renders without a second
 * request.
 */
export interface WorkspaceRelaySummary extends RelayRun {
  issue_identifier: string;
  issue_title: string;
  issue_status: string;
  /** Number of B2 decisions still waiting on a person for this run. */
  pending_b2_count: number;
  /** The newest pending B2 decision, or null when none is waiting. */
  pending_b2_decision: RelayDecision | null;
  /** Every B1 decision recorded for this run, newest first. */
  b1_decisions: RelayDecision[];
}

export interface WorkspaceRelaysResponse {
  relays: WorkspaceRelaySummary[];
}

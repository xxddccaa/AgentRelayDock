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
  | "failed";

export type RelayDecisionCategory = "b1" | "b2";

export type RelayDecisionStatus = "pending" | "resolved" | "overridden";

export type RelayDecisionSource = "lead_agent" | "human";

export type RelayResolvedByActorType = "agent" | "member";

export interface RelayDecisionOption {
  id: string;
  label: string;
  recommended: boolean;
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
}

export interface ResolveIssueRelayDecisionInput {
  chosen_option: string;
  resolution_note?: string;
  override?: boolean;
}

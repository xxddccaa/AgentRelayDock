package handler

import (
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/multica-ai/multica/server/internal/issuerelay"
)

var exhaustedDecisionTitlePattern = fmt.Sprintf(
	"^%s$",
	strings.ReplaceAll(regexp.QuoteMeta(issuerelay.ExhaustedTitleFmt), "%d", "[0-9]+"),
)

// AgentScorecard is returned by GET /api/agents/{id}/scorecard.
// All rate fields are ratios in [0, 1] (0 when their denominator is zero).
type AgentScorecard struct {
	TotalTasks              int64   `json:"total_tasks"`
	CompletedTasks          int64   `json:"completed_tasks"`
	FailedTasks             int64   `json:"failed_tasks"`
	SuccessRate             float64 `json:"success_rate"`
	RelayCoderRuns          int64   `json:"relay_coder_runs"`
	RelayFirstPassRuns      int64   `json:"relay_first_pass_runs"`
	RelayFirstPassRate      float64 `json:"relay_first_pass_rate"`
	AvgApprovedRounds       float64 `json:"avg_approved_rounds"`
	RelayReviewerRuns       int64   `json:"relay_reviewer_runs"`
	ReviewerRevisionsCaught int64   `json:"reviewer_revisions_caught"`
	LeadB1Decisions         int64   `json:"lead_b1_decisions"`
	LeadB1Overridden        int64   `json:"lead_b1_overridden"`
	AvgDurationSeconds      float64 `json:"avg_duration_seconds"`
	TotalInputTokens        int64   `json:"total_input_tokens"`
	TotalOutputTokens       int64   `json:"total_output_tokens"`
	TotalCacheReadTokens    int64   `json:"total_cache_read_tokens"`
	TotalCostUsdTicks       int64   `json:"total_cost_usd_ticks"`
}

// Tasks and usage stay in separate CTEs so multiple provider/model rows in
// task_usage do not multiply task counts or average duration.
const agentScorecardSQL = `
WITH agent_tasks AS (
    SELECT t.id, t.status, t.started_at, t.completed_at
    FROM agent_task_queue t
    LEFT JOIN issue i ON i.id = t.issue_id
    WHERE t.agent_id = $2
      AND (
          (t.issue_id IS NOT NULL AND i.id IS NOT NULL AND i.workspace_id = $1)
          OR t.issue_id IS NULL
      )
      AND (
          $3::uuid[] IS NULL
          OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($3::uuid[]))
      )
),
task_stats AS (
    SELECT
        COUNT(*)::bigint AS total_tasks,
        COUNT(*) FILTER (WHERE status = 'completed')::bigint AS completed_tasks,
        COUNT(*) FILTER (WHERE status = 'failed')::bigint AS failed_tasks,
        COALESCE(
            AVG(GREATEST(EXTRACT(EPOCH FROM (completed_at - started_at)), 0))
            FILTER (WHERE status IN ('completed', 'failed') AND started_at IS NOT NULL AND completed_at IS NOT NULL),
            0
        )::double precision AS avg_duration_seconds
    FROM agent_tasks
),
usage_stats AS (
    SELECT
        COALESCE(SUM(tu.input_tokens), 0)::bigint AS total_input_tokens,
        COALESCE(SUM(tu.output_tokens), 0)::bigint AS total_output_tokens,
        COALESCE(SUM(tu.cache_read_tokens), 0)::bigint AS total_cache_read_tokens,
        COALESCE(SUM(tu.cost_usd_ticks), 0)::bigint AS total_cost_usd_ticks
    FROM task_usage tu
    JOIN agent_tasks t ON t.id = tu.task_id
),
visible_runs AS (
    SELECT r.id, r.stage, r.round, r.coder_agent_id, r.reviewer_agent_id, r.lead_agent_id
    FROM issue_relay_run r
    JOIN issue i ON i.id = r.issue_id
    WHERE r.workspace_id = $1
      AND (r.coder_agent_id = $2 OR r.reviewer_agent_id = $2 OR r.lead_agent_id = $2)
      AND (
          $3::uuid[] IS NULL
          OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($3::uuid[]))
      )
),
run_decision_counts AS (
    SELECT
        d.relay_run_id,
        COUNT(*) FILTER (WHERE d.title <> $4 AND d.title !~ $5)::bigint AS reviewer_decisions,
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b1')::bigint AS b1_decisions,
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b1' AND d.status = 'overridden')::bigint AS b1_overridden
    FROM issue_relay_decision d
    JOIN visible_runs r ON r.id = d.relay_run_id
    GROUP BY d.relay_run_id
),
relay_stats AS (
    SELECT
        COUNT(*) FILTER (WHERE r.coder_agent_id = $2)::bigint AS relay_coder_runs,
        COUNT(*) FILTER (WHERE r.coder_agent_id = $2 AND r.stage = 'approved')::bigint AS approved_coder_runs,
        COUNT(*) FILTER (WHERE r.coder_agent_id = $2 AND r.stage = 'approved' AND r.round = 1)::bigint AS relay_first_pass_runs,
        COALESCE(AVG(r.round) FILTER (WHERE r.coder_agent_id = $2 AND r.stage = 'approved'), 0)::double precision AS avg_approved_rounds,
        COUNT(*) FILTER (WHERE r.reviewer_agent_id = $2)::bigint AS relay_reviewer_runs,
        COALESCE(
            SUM(GREATEST(r.round - 1, COALESCE(rdc.reviewer_decisions, 0)))
            FILTER (WHERE r.reviewer_agent_id = $2),
            0
        )::bigint AS reviewer_revisions_caught,
        COALESCE(
            SUM(COALESCE(rdc.b1_decisions, 0))
            FILTER (WHERE r.lead_agent_id = $2),
            0
        )::bigint AS lead_b1_decisions,
        COALESCE(
            SUM(COALESCE(rdc.b1_overridden, 0))
            FILTER (WHERE r.lead_agent_id = $2),
            0
        )::bigint AS lead_b1_overridden
    FROM visible_runs r
    LEFT JOIN run_decision_counts rdc ON rdc.relay_run_id = r.id
)
SELECT
    task_stats.total_tasks,
    task_stats.completed_tasks,
    task_stats.failed_tasks,
    task_stats.avg_duration_seconds,
    usage_stats.total_input_tokens,
    usage_stats.total_output_tokens,
    usage_stats.total_cache_read_tokens,
    usage_stats.total_cost_usd_ticks,
    relay_stats.relay_coder_runs,
    relay_stats.approved_coder_runs,
    relay_stats.relay_first_pass_runs,
    relay_stats.avg_approved_rounds,
    relay_stats.relay_reviewer_runs,
    relay_stats.reviewer_revisions_caught,
    relay_stats.lead_b1_decisions,
    relay_stats.lead_b1_overridden
FROM task_stats, usage_stats, relay_stats
`

// agentScorecardUncostedUsageSQL mirrors the agent_tasks CTE of
// agentScorecardSQL to estimate NULL-cost task_usage rows with the same
// workspace, agent, and hidden-project isolation.
const agentScorecardUncostedUsageSQL = `
WITH agent_tasks AS (
    SELECT t.id, t.runtime_id
    FROM agent_task_queue t
    LEFT JOIN issue i ON i.id = t.issue_id
    WHERE t.agent_id = $2
      AND (
          (t.issue_id IS NOT NULL AND i.id IS NOT NULL AND i.workspace_id = $1)
          OR t.issue_id IS NULL
      )
      AND (
          $3::uuid[] IS NULL
          OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($3::uuid[]))
      )
)
SELECT
    tu.provider,
    tu.model,
    COALESCE(ar.model_pricing, '{}'::jsonb) AS model_pricing,
    COALESCE(SUM(GREATEST(tu.input_tokens, 0)), 0)::bigint AS input_tokens,
    COALESCE(SUM(GREATEST(tu.output_tokens, 0)), 0)::bigint AS output_tokens,
    COALESCE(SUM(GREATEST(tu.cache_read_tokens, 0)), 0)::bigint AS cache_read_tokens,
    COALESCE(SUM(GREATEST(tu.cache_write_tokens, 0)), 0)::bigint AS cache_write_tokens
FROM task_usage tu
JOIN agent_tasks t ON t.id = tu.task_id
LEFT JOIN agent_runtime ar ON ar.id = t.runtime_id
WHERE tu.cost_usd_ticks IS NULL
GROUP BY tu.provider, tu.model, COALESCE(ar.model_pricing, '{}'::jsonb)
`

// GetAgentScorecard aggregates execution outcomes, token/cost usage, and 8+2
// relay performance for one agent. Private agents are gated with the same
// check as GetAgent, and issues inside private projects the caller cannot see
// are excluded from every total.
func (h *Handler) GetAgentScorecard(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	agent, ok := h.loadAgentForUser(w, r, id)
	if !ok {
		return
	}
	workspaceID := uuidToString(agent.WorkspaceID)
	userID := requestUserID(r)
	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	if !h.canAccessPrivateAgent(r.Context(), agent, actorType, actorID, workspaceID) {
		writeError(w, http.StatusForbidden, "you do not have access to this agent")
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	if h.DB == nil {
		writeError(w, http.StatusInternalServerError, "database not configured")
		return
	}

	var (
		approvedCoderRuns int64
		resp              AgentScorecard
	)
	err := h.DB.QueryRow(
		r.Context(),
		agentScorecardSQL,
		agent.WorkspaceID,
		agent.ID,
		hidden.Param(),
		issuerelay.EnvBlockedTitle,
		exhaustedDecisionTitlePattern,
	).Scan(
		&resp.TotalTasks,
		&resp.CompletedTasks,
		&resp.FailedTasks,
		&resp.AvgDurationSeconds,
		&resp.TotalInputTokens,
		&resp.TotalOutputTokens,
		&resp.TotalCacheReadTokens,
		&resp.TotalCostUsdTicks,
		&resp.RelayCoderRuns,
		&approvedCoderRuns,
		&resp.RelayFirstPassRuns,
		&resp.AvgApprovedRounds,
		&resp.RelayReviewerRuns,
		&resp.ReviewerRevisionsCaught,
		&resp.LeadB1Decisions,
		&resp.LeadB1Overridden,
	)
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return
		}
		slog.Warn("get agent scorecard failed", "workspace_id", workspaceID, "agent_id", id, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load agent scorecard")
		return
	}
	resp.TotalCostUsdTicks += h.sumUncostedUsageTicks(
		r.Context(),
		agentScorecardUncostedUsageSQL,
		agent.WorkspaceID,
		agent.ID,
		hidden.Param(),
	)
	if decided := resp.CompletedTasks + resp.FailedTasks; decided > 0 {
		resp.SuccessRate = float64(resp.CompletedTasks) / float64(decided)
	}
	if approvedCoderRuns > 0 {
		resp.RelayFirstPassRate = float64(resp.RelayFirstPassRuns) / float64(approvedCoderRuns)
	}

	writeJSON(w, http.StatusOK, resp)
}

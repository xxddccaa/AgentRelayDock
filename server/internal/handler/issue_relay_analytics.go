package handler

import (
	"log/slog"
	"net/http"

	"github.com/multica-ai/multica/server/internal/service"
)

// RelayRevisionBreakdown counts why relays were pushed back across visible runs.
// ItemACount and FullTestFailCount come from structured MCP submissions;
// B1Count and B2Count come from issue_relay_decision records.
type RelayRevisionBreakdown struct {
	ItemACount        int64 `json:"item_a_count"`
	B1Count           int64 `json:"b1_count"`
	B2Count           int64 `json:"b2_count"`
	FullTestFailCount int64 `json:"full_test_fail_count"`
}

// RelayReworkHotspot summarizes one high-rework or failed relay issue.
type RelayReworkHotspot struct {
	IssueID    string `json:"issue_id"`
	Identifier string `json:"identifier"`
	Title      string `json:"title"`
	Stage      string `json:"stage"`
	Round      int    `json:"round"`
	B1Count    int64  `json:"b1_count"`
	B2Count    int64  `json:"b2_count"`
}

// RelayDailyTrendPoint aggregates relay outcomes for one UTC calendar day.
type RelayDailyTrendPoint struct {
	Date           string `json:"date"`
	ApprovedCount  int64  `json:"approved_count"`
	FirstPassCount int64  `json:"first_pass_count"`
	FailedCount    int64  `json:"failed_count"`
}

// WorkspaceRelayAnalytics is returned by GET /api/workspaces/{id}/relays/analytics.
// FirstPassRate is a ratio in [0, 1] (0 when no visible run is approved).
type WorkspaceRelayAnalytics struct {
	FirstPassRate     float64                `json:"first_pass_rate"`
	AvgRoundsApproved float64                `json:"avg_rounds_approved"`
	MultiRoundRuns    int64                  `json:"multi_round_runs"`
	FailedRuns        int64                  `json:"failed_runs"`
	B2BlockedRuns     int64                  `json:"b2_blocked_runs"`
	RevisionBreakdown RelayRevisionBreakdown `json:"revision_breakdown"`
	ReworkHotspots    []RelayReworkHotspot   `json:"rework_hotspots"`
	DailyTrend        []RelayDailyTrendPoint `json:"daily_trend"`
}

const workspaceRelayAnalyticsSummarySQL = `
WITH visible_runs AS (
    SELECT r.id, r.stage, r.round
    FROM issue_relay_run r
    JOIN issue i ON i.id = r.issue_id
    WHERE r.workspace_id = $1
      AND ($2::uuid[] IS NULL OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($2::uuid[])))
),
run_stats AS (
    SELECT
        COUNT(*) FILTER (WHERE stage = 'approved')::bigint AS approved_runs,
        COUNT(*) FILTER (WHERE stage = 'approved' AND round = 1)::bigint AS first_pass_runs,
        COALESCE(AVG(round) FILTER (WHERE stage = 'approved'), 0)::double precision AS avg_rounds_approved,
        COUNT(*) FILTER (WHERE round > 1)::bigint AS multi_round_runs,
        COUNT(*) FILTER (WHERE stage = 'failed')::bigint AS failed_runs,
        COUNT(*) FILTER (WHERE stage = 'b2_blocked')::bigint AS b2_blocked_runs
    FROM visible_runs
),
decision_stats AS (
    SELECT
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b1')::bigint AS b1_count,
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b2')::bigint AS b2_count
    FROM issue_relay_decision d
    JOIN visible_runs r ON r.id = d.relay_run_id
),
item_a_stats AS (
    SELECT COUNT(*)::bigint AS item_a_count
    FROM issue_relay_submission s
    JOIN visible_runs r ON r.id = s.relay_run_id
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE
            WHEN jsonb_typeof(s.payload_json->'items') = 'array'
            THEN s.payload_json->'items'
            ELSE '[]'::jsonb
        END
    ) AS item
    WHERE s.stage = 'reviewing'
      AND UPPER(COALESCE(item->>'category', '')) = 'A'
),
full_test_fail_stats AS (
    SELECT COUNT(*)::bigint AS full_test_fail_count
    FROM issue_relay_submission s
    JOIN visible_runs r ON r.id = s.relay_run_id
    WHERE s.stage = 'full_testing'
      AND UPPER(COALESCE(s.payload_json->>'status', '')) = 'FAIL'
)
SELECT
    run_stats.approved_runs,
    run_stats.first_pass_runs,
    run_stats.avg_rounds_approved,
    run_stats.multi_round_runs,
    run_stats.failed_runs,
    run_stats.b2_blocked_runs,
    item_a_stats.item_a_count,
    decision_stats.b1_count,
    decision_stats.b2_count,
    full_test_fail_stats.full_test_fail_count
FROM run_stats, decision_stats, item_a_stats, full_test_fail_stats
`

const workspaceRelayAnalyticsHotspotsSQL = `
WITH visible_runs AS (
    SELECT r.id, r.issue_id, r.workspace_id, r.stage, r.round, r.updated_at,
           i.number AS issue_number, i.title AS issue_title,
           w.issue_prefix AS issue_prefix
    FROM issue_relay_run r
    JOIN issue i ON i.id = r.issue_id
    JOIN workspace w ON w.id = r.workspace_id
    WHERE r.workspace_id = $1
      AND ($2::uuid[] IS NULL OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($2::uuid[])))
      AND (r.round > 1 OR r.stage = 'failed')
),
decision_counts AS (
    SELECT
        d.relay_run_id,
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b1')::bigint AS b1_count,
        COUNT(*) FILTER (WHERE LOWER(d.category) = 'b2')::bigint AS b2_count
    FROM issue_relay_decision d
    JOIN visible_runs r ON r.id = d.relay_run_id
    GROUP BY d.relay_run_id
)
SELECT
    r.issue_id::text,
    r.issue_prefix,
    r.issue_number,
    r.issue_title,
    r.stage,
    r.round,
    COALESCE(dc.b1_count, 0)::bigint AS b1_count,
    COALESCE(dc.b2_count, 0)::bigint AS b2_count
FROM visible_runs r
LEFT JOIN decision_counts dc ON dc.relay_run_id = r.id
ORDER BY r.round DESC,
         (COALESCE(dc.b1_count, 0) + COALESCE(dc.b2_count, 0)) DESC,
         r.updated_at DESC,
         r.id ASC
LIMIT 10
`

const workspaceRelayAnalyticsDailyTrendSQL = `
WITH visible_runs AS (
    SELECT r.stage, r.round, r.updated_at
    FROM issue_relay_run r
    JOIN issue i ON i.id = r.issue_id
    WHERE r.workspace_id = $1
      AND ($2::uuid[] IS NULL OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($2::uuid[])))
),
days AS (
    SELECT generate_series(
        (now() AT TIME ZONE 'UTC')::date - 13,
        (now() AT TIME ZONE 'UTC')::date,
        interval '1 day'
    )::date AS day
),
run_days AS (
    SELECT
        (r.updated_at AT TIME ZONE 'UTC')::date AS day,
        COUNT(*) FILTER (WHERE r.stage = 'approved')::bigint AS approved_count,
        COUNT(*) FILTER (WHERE r.stage = 'approved' AND r.round = 1)::bigint AS first_pass_count,
        COUNT(*) FILTER (WHERE r.stage = 'failed')::bigint AS failed_count
    FROM visible_runs r
    WHERE (r.updated_at AT TIME ZONE 'UTC')::date >= (now() AT TIME ZONE 'UTC')::date - 13
    GROUP BY 1
)
SELECT
    to_char(d.day, 'YYYY-MM-DD') AS date,
    COALESCE(rd.approved_count, 0)::bigint AS approved_count,
    COALESCE(rd.first_pass_count, 0)::bigint AS first_pass_count,
    COALESCE(rd.failed_count, 0)::bigint AS failed_count
FROM days d
LEFT JOIN run_days rd ON rd.day = d.day
ORDER BY d.day ASC
`

// GetWorkspaceRelayAnalytics returns failure attribution, rework hotspots, and
// a 14-day UTC trend across visible workspace relays. Private projects the
// caller has not joined are excluded with the same predicate as the relay
// board and metrics endpoints.
func (h *Handler) GetWorkspaceRelayAnalytics(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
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

	ctx := r.Context()
	hiddenParam := hidden.Param()

	var (
		approvedRuns  int64
		firstPassRuns int64
		resp          WorkspaceRelayAnalytics
	)
	resp.ReworkHotspots = []RelayReworkHotspot{}
	resp.DailyTrend = []RelayDailyTrendPoint{}

	err := h.DB.QueryRow(ctx, workspaceRelayAnalyticsSummarySQL, wsUUID, hiddenParam).Scan(
		&approvedRuns,
		&firstPassRuns,
		&resp.AvgRoundsApproved,
		&resp.MultiRoundRuns,
		&resp.FailedRuns,
		&resp.B2BlockedRuns,
		&resp.RevisionBreakdown.ItemACount,
		&resp.RevisionBreakdown.B1Count,
		&resp.RevisionBreakdown.B2Count,
		&resp.RevisionBreakdown.FullTestFailCount,
	)
	if err != nil {
		slog.Warn("get workspace relay analytics summary failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
		return
	}
	if approvedRuns > 0 {
		resp.FirstPassRate = float64(firstPassRuns) / float64(approvedRuns)
	}

	hotspotRows, err := h.DB.Query(ctx, workspaceRelayAnalyticsHotspotsSQL, wsUUID, hiddenParam)
	if err != nil {
		slog.Warn("get workspace relay analytics hotspots failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
		return
	}
	defer hotspotRows.Close()

	for hotspotRows.Next() {
		var (
			item        RelayReworkHotspot
			issuePrefix string
			issueNumber int32
		)
		if err := hotspotRows.Scan(
			&item.IssueID,
			&issuePrefix,
			&issueNumber,
			&item.Title,
			&item.Stage,
			&item.Round,
			&item.B1Count,
			&item.B2Count,
		); err != nil {
			slog.Warn("scan workspace relay analytics hotspot failed", "workspace_id", workspaceID, "error", err)
			writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
			return
		}
		item.Identifier = service.IssueIdentifier(issuePrefix, issueNumber)
		resp.ReworkHotspots = append(resp.ReworkHotspots, item)
	}
	if err := hotspotRows.Err(); err != nil {
		slog.Warn("iterate workspace relay analytics hotspots failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
		return
	}

	trendRows, err := h.DB.Query(ctx, workspaceRelayAnalyticsDailyTrendSQL, wsUUID, hiddenParam)
	if err != nil {
		slog.Warn("get workspace relay analytics daily trend failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
		return
	}
	defer trendRows.Close()

	for trendRows.Next() {
		var point RelayDailyTrendPoint
		if err := trendRows.Scan(
			&point.Date,
			&point.ApprovedCount,
			&point.FirstPassCount,
			&point.FailedCount,
		); err != nil {
			slog.Warn("scan workspace relay analytics trend point failed", "workspace_id", workspaceID, "error", err)
			writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
			return
		}
		resp.DailyTrend = append(resp.DailyTrend, point)
	}
	if err := trendRows.Err(); err != nil {
		slog.Warn("iterate workspace relay analytics trend failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay analytics")
		return
	}

	writeJSON(w, http.StatusOK, resp)
}

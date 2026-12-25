package handler

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	runtimeFailoverLookbackWindow = 7 * 24 * time.Hour
	runtimeFailoverMaxRecentTasks = 50
)

// RuntimeFailoverAdvisoryResponse is returned by
// GET /api/workspaces/{id}/runtimes/failover-advisory.
type RuntimeFailoverAdvisoryResponse struct {
	Threshold        int                               `json:"threshold"`
	TotalRuntimes    int                               `json:"total_runtimes"`
	OnlineRuntimes   int                               `json:"online_runtimes"`
	OfflineRuntimes  int                               `json:"offline_runtimes"`
	AffectedRuntimes int                               `json:"affected_runtimes"`
	Advisories       []service.RuntimeFailoverAdvisory `json:"advisories"`
}

const runtimeConsecutiveFailuresSQL = `
WITH ranked AS (
    SELECT
        t.runtime_id,
        t.status,
        ROW_NUMBER() OVER (
            PARTITION BY t.runtime_id
            ORDER BY COALESCE(t.completed_at, t.created_at) DESC, t.id DESC
        ) AS rn
    FROM agent_task_queue t
    WHERE t.runtime_id = ANY($1::uuid[])
      AND t.status IN ('completed', 'failed')
      AND COALESCE(t.completed_at, t.created_at) >= $2
),
bounded AS (
    SELECT
        runtime_id,
        status,
        rn,
        MIN(rn) FILTER (WHERE status = 'completed') OVER (PARTITION BY runtime_id) AS first_ok_rn
    FROM ranked
    WHERE rn <= $3
)
SELECT runtime_id, COUNT(*)::int AS consecutive_failures
FROM bounded
WHERE status = 'failed'
  AND (first_ok_rn IS NULL OR rn < first_ok_rn)
GROUP BY runtime_id
`

// GetWorkspaceRuntimeFailoverAdvisory evaluates offline and repeatedly failing
// runtimes visible to the calling workspace member and returns ranked healthy
// backup recommendations without leaking other members' private runtimes.
func (h *Handler) GetWorkspaceRuntimeFailoverAdvisory(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}

	ctx := r.Context()
	// Always restrict to runtimes the caller is allowed to see (owner, public,
	// or explicitly shared) so private machines never leak in advisories or
	// candidate recommendations.
	runtimes, err := h.Queries.ListVisibleAgentRuntimes(ctx, db.ListVisibleAgentRuntimesParams{
		WorkspaceID: wsUUID,
		OwnerID:     member.UserID,
	})
	if err != nil {
		slog.Warn("runtime failover: list visible runtimes failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to evaluate runtime failover advisory")
		return
	}

	threshold := service.DefaultRuntimeFailoverThreshold
	if len(runtimes) == 0 {
		writeJSON(w, http.StatusOK, RuntimeFailoverAdvisoryResponse{
			Threshold:  threshold,
			Advisories: []service.RuntimeFailoverAdvisory{},
		})
		return
	}

	runtimeIDs := make([]pgtype.UUID, 0, len(runtimes))
	for _, rt := range runtimes {
		runtimeIDs = append(runtimeIDs, rt.ID)
	}
	rateLimits, err := h.queryRuntimeRateLimitSummaries(ctx, runtimeIDs, time.Now().UTC())
	if err != nil {
		slog.Warn("runtime failover: query rate limits failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to evaluate runtime failover advisory")
		return
	}

	inputs := make([]service.RuntimeHealthInput, 0, len(runtimes))
	onlineCount := 0
	offlineCount := 0

	for _, rt := range runtimes {
		rtID := uuidToString(rt.ID)
		name := rt.Name
		if rt.CustomName.Valid && strings.TrimSpace(rt.CustomName.String) != "" {
			name = strings.TrimSpace(rt.CustomName.String)
		}
		status := strings.ToLower(strings.TrimSpace(rt.Status))
		switch status {
		case "online":
			onlineCount++
		case "offline":
			offlineCount++
		}
		rl := rateLimits[rtID]
		inputs = append(inputs, service.RuntimeHealthInput{
			ID:                   rtID,
			Name:                 name,
			Provider:             rt.Provider,
			Status:               status,
			RateLimitStatus:      rl.Status,
			RateLimitUsedPercent: rl.UsedPercent,
			RateLimitResetsAt:    rl.resetsAtRFC3339(),
			RateLimited:          rl.RateLimited,
			RateLimitHighUsage:   rl.HighUsage,
		})
	}

	recentFailures, err := h.queryRuntimeConsecutiveFailures(ctx, runtimeIDs)
	if err != nil {
		slog.Warn("runtime failover: query consecutive failures failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to evaluate runtime failover advisory")
		return
	}

	advisories := service.EvaluateRuntimeFailover(inputs, recentFailures, threshold)
	writeJSON(w, http.StatusOK, RuntimeFailoverAdvisoryResponse{
		Threshold:        threshold,
		TotalRuntimes:    len(runtimes),
		OnlineRuntimes:   onlineCount,
		OfflineRuntimes:  offlineCount,
		AffectedRuntimes: len(advisories),
		Advisories:       advisories,
	})
}

func (h *Handler) queryRuntimeConsecutiveFailures(ctx context.Context, runtimeIDs []pgtype.UUID) (map[string]int, error) {
	cutoff := pgtype.Timestamptz{
		Time:  time.Now().Add(-runtimeFailoverLookbackWindow),
		Valid: true,
	}
	rows, err := h.DB.Query(ctx, runtimeConsecutiveFailuresSQL, runtimeIDs, cutoff, runtimeFailoverMaxRecentTasks)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	counts := make(map[string]int)
	for rows.Next() {
		var (
			runtimeID pgtype.UUID
			failures  int
		)
		if err := rows.Scan(&runtimeID, &failures); err != nil {
			return nil, err
		}
		counts[uuidToString(runtimeID)] = failures
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return counts, nil
}

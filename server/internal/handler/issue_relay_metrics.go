package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// workspaceRelayUncostedUsageSQL mirrors the visible_runs and relay_tasks CTEs
// of GetWorkspaceRelayMetrics, restricting to rows whose cost_usd_ticks is NULL
// so provider-reported values (including explicit 0) remain untouched.
const workspaceRelayUncostedUsageSQL = `
WITH visible_runs AS (
    SELECT r.issue_id
    FROM issue_relay_run r
    JOIN issue i ON i.id = r.issue_id
    WHERE r.workspace_id = $1
      AND ($2::uuid[] IS NULL OR NOT (COALESCE(i.project_id, '00000000-0000-0000-0000-000000000000'::uuid) = ANY($2::uuid[])))
      AND ($3::timestamptz IS NULL OR r.updated_at >= $3::timestamptz)
),
relay_tasks AS (
    SELECT DISTINCT t.id, t.runtime_id
    FROM agent_task_queue t
    JOIN visible_runs r ON r.issue_id = t.issue_id
    WHERE ($3::timestamptz IS NULL OR COALESCE(t.completed_at, t.started_at, t.created_at) >= $3::timestamptz)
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
JOIN relay_tasks t ON t.id = tu.task_id
LEFT JOIN agent_runtime ar ON ar.id = t.runtime_id
WHERE tu.cost_usd_ticks IS NULL
GROUP BY tu.provider, tu.model, COALESCE(ar.model_pricing, '{}'::jsonb)
`

type uncostedUsageBucket struct {
	Provider         string
	Model            string
	ModelPricing     []byte
	InputTokens      int64
	OutputTokens     int64
	CacheReadTokens  int64
	CacheWriteTokens int64
}

func isValidRuntimeModelPricing(p *runtimeModelPricing) bool {
	if p == nil {
		return false
	}
	for _, rate := range []float64{p.Input, p.Output, p.CacheRead, p.CacheWrite} {
		if rate < 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
			return false
		}
	}
	return true
}

func positiveTokenCostUSD(tokens int64, pricePerM float64) float64 {
	if tokens <= 0 || pricePerM <= 0 {
		return 0
	}
	return float64(tokens) * pricePerM / 1_000_000
}

// estimateUncostedTaskUsageTicks prefers an exact model entry from the runtime's
// model_pricing JSONB override and falls back to the built-in catalog when no
// valid override exists.
func estimateUncostedTaskUsageTicks(
	provider, model string,
	rawModelPricing []byte,
	inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens int64,
) int64 {
	if len(rawModelPricing) > 0 {
		var overrides map[string]*runtimeModelPricing
		if json.Unmarshal(rawModelPricing, &overrides) == nil {
			if pricing, ok := overrides[model]; ok && isValidRuntimeModelPricing(pricing) {
				usd := positiveTokenCostUSD(inputTokens, pricing.Input) +
					positiveTokenCostUSD(outputTokens, pricing.Output) +
					positiveTokenCostUSD(cacheReadTokens, pricing.CacheRead) +
					positiveTokenCostUSD(cacheWriteTokens, pricing.CacheWrite)
				return int64(math.Round(usd * obsmetrics.CostUSDTicksPerUSD))
			}
		}
	}
	ticks, ok := obsmetrics.EstimateCostUSDTicks(provider, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens)
	if !ok {
		return 0
	}
	return ticks
}

// sumUncostedUsageTicks returns estimated cost ticks for NULL-cost task_usage
// buckets returned by query. Failures are logged and degrade to 0 (or the
// partial sum already scanned) so authoritative totals still serve normally.
func (h *Handler) sumUncostedUsageTicks(ctx context.Context, query string, args ...any) int64 {
	if h == nil || h.DB == nil {
		return 0
	}
	rows, err := h.DB.Query(ctx, query, args...)
	if err != nil {
		slog.Warn("estimate uncosted task usage: query failed", "error", err)
		return 0
	}
	defer rows.Close()

	var total int64
	for rows.Next() {
		var b uncostedUsageBucket
		if err := rows.Scan(
			&b.Provider,
			&b.Model,
			&b.ModelPricing,
			&b.InputTokens,
			&b.OutputTokens,
			&b.CacheReadTokens,
			&b.CacheWriteTokens,
		); err != nil {
			slog.Warn("estimate uncosted task usage: scan failed", "error", err)
			return total
		}
		total += estimateUncostedTaskUsageTicks(
			b.Provider,
			b.Model,
			b.ModelPricing,
			b.InputTokens,
			b.OutputTokens,
			b.CacheReadTokens,
			b.CacheWriteTokens,
		)
	}
	if err := rows.Err(); err != nil {
		slog.Warn("estimate uncosted task usage: iterate failed", "error", err)
	}
	return total
}

// GetWorkspaceRelayMetrics returns the workspace-wide 8+2 observability
// summary. Private projects the caller has not joined stay excluded like they
// are on the relay board: a metric that counts a hidden run leaks its
// existence through the totals.
func (h *Handler) GetWorkspaceRelayMetrics(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	var since pgtype.Timestamptz
	if raw := strings.TrimSpace(r.URL.Query().Get("since")); raw != "" {
		parsed, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid since")
			return
		}
		since = pgtype.Timestamptz{Time: parsed.UTC(), Valid: true}
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	metrics, err := h.Queries.GetWorkspaceRelayMetrics(r.Context(), db.GetWorkspaceRelayMetricsParams{
		WorkspaceID:      wsUUID,
		HiddenProjectIds: hidden.Param(),
		Since:            since,
	})
	if err != nil {
		slog.Warn("get workspace relay metrics failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay metrics")
		return
	}
	metrics.TotalCostUsdTicks += h.sumUncostedUsageTicks(
		r.Context(),
		workspaceRelayUncostedUsageSQL,
		wsUUID,
		hidden.Param(),
		since,
	)
	writeJSON(w, http.StatusOK, map[string]any{"metrics": metrics})
}

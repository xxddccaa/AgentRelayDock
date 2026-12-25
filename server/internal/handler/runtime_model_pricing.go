package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	// taskUsageHourlyRollupAdvisoryLock matches the global lock key used by
	// rollup_task_usage_hourly() and internal/taskusagebackfill.
	taskUsageHourlyRollupAdvisoryLock int64 = 4246
	pricingRollupTimeout                    = 3 * time.Second
)

type runtimeModelPricing struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cache_read"`
	CacheWrite float64 `json:"cache_write"`
	SourceURL  string  `json:"source_url"`
}

func (h *Handler) manageRuntimeModelPricing(w http.ResponseWriter, r *http.Request, tool string, args map[string]json.RawMessage) {
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, managementString(args, "runtime_id"))
	if !ok {
		return
	}
	if tool == "runtime_model_pricing_list" {
		writeJSON(w, http.StatusOK, json.RawMessage(runtime.ModelPricing))
		return
	}
	model := managementString(args, "model")
	if strings.TrimSpace(model) != model || strings.ContainsRune(model, 0) || len(model) > 256 {
		writeError(w, http.StatusBadRequest, "invalid model ID")
		return
	}
	var updated int64
	var backfilledRows int64
	var backfillAt time.Time
	var err error
	var pricing *runtimeModelPricing
	if tool == "runtime_model_pricing_set" {
		pricing = new(runtimeModelPricing)
		if json.NewDecoder(r.Body).Decode(pricing) != nil {
			writeError(w, http.StatusBadRequest, "invalid model pricing")
			return
		}
		if pricing.Input < 0 || pricing.Output < 0 || pricing.CacheRead < 0 || pricing.CacheWrite < 0 ||
			math.IsNaN(pricing.Input) || math.IsNaN(pricing.Output) || math.IsNaN(pricing.CacheRead) || math.IsNaN(pricing.CacheWrite) ||
			math.IsInf(pricing.Input, 0) || math.IsInf(pricing.Output, 0) || math.IsInf(pricing.CacheRead, 0) || math.IsInf(pricing.CacheWrite, 0) {
			writeError(w, http.StatusBadRequest, "model pricing rates must be non-negative finite numbers")
			return
		}
		source, parseErr := url.ParseRequestURI(pricing.SourceURL)
		if parseErr != nil || source.Hostname() == "" || source.User != nil || (source.Scheme != "https" && source.Scheme != "http") || len(pricing.SourceURL) > 2048 {
			writeError(w, http.StatusBadRequest, "source_url must be an HTTP(S) URL without credentials")
			return
		}
		payload, marshalErr := json.Marshal(pricing)
		if marshalErr != nil {
			writeError(w, http.StatusBadRequest, "invalid model pricing")
			return
		}
		tx, txErr := h.TxStarter.Begin(r.Context())
		if txErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to update runtime model pricing")
			return
		}
		defer tx.Rollback(r.Context())
		qtx := h.Queries.WithTx(tx)
		updated, err = qtx.SetRuntimeModelPricing(r.Context(), db.SetRuntimeModelPricingParams{
			RuntimeID: runtime.ID, WorkspaceID: runtime.WorkspaceID, Model: model, Pricing: payload,
		})
		if err == nil && updated > 0 {
			err = tx.QueryRow(r.Context(), `SELECT now()`).Scan(&backfillAt)
		}
		if err == nil && updated > 0 {
			backfilledRows, err = qtx.BackfillTaskUsageCostByRuntimeModel(r.Context(), db.BackfillTaskUsageCostByRuntimeModelParams{
				RuntimeID:      runtime.ID,
				Model:          model,
				InputPerM:      pricing.Input,
				OutputPerM:     pricing.Output,
				CacheReadPerM:  pricing.CacheRead,
				CacheWritePerM: pricing.CacheWrite,
			})
		}
		if err == nil && updated > 0 {
			err = tx.Commit(r.Context())
		}
	} else {
		updated, err = h.Queries.RemoveRuntimeModelPricing(r.Context(), db.RemoveRuntimeModelPricingParams{
			RuntimeID: runtime.ID, WorkspaceID: runtime.WorkspaceID, Model: model,
		})
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update runtime model pricing")
		return
	}
	if updated == 0 {
		writeError(w, http.StatusNotFound, "runtime not found")
		return
	}
	resp := map[string]any{"runtime_id": uuidToString(runtime.ID), "model": model, "pricing": pricing}
	if tool == "runtime_model_pricing_set" {
		rollupRefreshed := false
		if backfilledRows > 0 {
			rollupRefreshed = h.refreshTaskUsageHourlyAfterPricingBackfill(r.Context(), runtime.ID, model, backfilledRows, backfillAt)
		}
		resp["backfilled_rows"] = backfilledRows
		resp["rollup_refreshed"] = rollupRefreshed
	}
	writeJSON(w, http.StatusOK, resp)
}

// refreshTaskUsageHourlyAfterPricingBackfill recomputes hourly buckets touched
// by BackfillTaskUsageCostByRuntimeModel right after the pricing transaction
// commits. It runs rollup_task_usage_hourly_window under advisory lock 4246
// rather than rollup_task_usage_hourly(), because the cron entrypoint caps v_to
// at now() - 5 minutes and would miss rows whose updated_at was just set to
// now(), and it avoids advancing the cron watermark.
func (h *Handler) refreshTaskUsageHourlyAfterPricingBackfill(
	reqCtx context.Context,
	runtimeID pgtype.UUID,
	model string,
	backfilledRows int64,
	backfillAt time.Time,
) bool {
	rollupCtx, cancel := context.WithTimeout(context.WithoutCancel(reqCtx), pricingRollupTimeout)
	defer cancel()

	tx, err := h.TxStarter.Begin(rollupCtx)
	if err != nil {
		slog.Warn("runtime model pricing: begin rollup tx failed",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows, "error", err)
		return false
	}
	defer tx.Rollback(rollupCtx)

	// Share one snapshot across rollup_task_usage_hourly_window's WITH read
	// and subsequent DELETE FROM task_usage_hourly_dirty so concurrent dirty
	// rows committed in between cannot be deleted without recomputation.
	if _, err := tx.Exec(rollupCtx, `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`); err != nil {
		slog.Warn("runtime model pricing: set rollup isolation level failed",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows, "error", err)
		return false
	}

	var locked bool
	if err := tx.QueryRow(rollupCtx, `SELECT pg_try_advisory_xact_lock($1)`, taskUsageHourlyRollupAdvisoryLock).Scan(&locked); err != nil {
		slog.Warn("runtime model pricing: acquire rollup advisory lock failed",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows, "error", err)
		return false
	}
	if !locked {
		slog.Warn("runtime model pricing: rollup advisory lock busy, skipping immediate refresh",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows)
		return false
	}

	windowFrom := backfillAt.Add(-time.Second)
	var rolledUp int64
	if err := tx.QueryRow(rollupCtx,
		`SELECT rollup_task_usage_hourly_window($1::timestamptz, GREATEST(now(), $2::timestamptz) + interval '1 millisecond')`,
		windowFrom,
		backfillAt,
	).Scan(&rolledUp); err != nil {
		slog.Warn("runtime model pricing: refresh hourly rollup failed",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows, "error", err)
		return false
	}
	if err := tx.Commit(rollupCtx); err != nil {
		slog.Warn("runtime model pricing: commit rollup tx failed",
			"runtime_id", uuidToString(runtimeID), "model", model, "backfilled_rows", backfilledRows, "error", err)
		return false
	}
	return true
}

func readRuntimeModelPricing(runtime db.AgentRuntime) map[string]*runtimeModelPricing {
	var pricing map[string]*runtimeModelPricing
	_ = json.Unmarshal(runtime.ModelPricing, &pricing)
	return pricing
}

// runtimeModelPricingCostTicks computes cost in 1e-10 USD ticks from an exact
// runtime model_pricing override. A valid all-zero free rate returns (0, true)
// so callers distinguish explicitly priced $0 models from uncosted NULL rows.
func runtimeModelPricingCostTicks(
	pricing map[string]*runtimeModelPricing,
	model string,
	inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens int64,
) (int64, bool) {
	p, ok := pricing[model]
	if !ok || !isValidRuntimeModelPricing(p) {
		return 0, false
	}
	usd := positiveTokenCostUSD(inputTokens, p.Input) +
		positiveTokenCostUSD(outputTokens, p.Output) +
		positiveTokenCostUSD(cacheReadTokens, p.CacheRead) +
		positiveTokenCostUSD(cacheWriteTokens, p.CacheWrite)
	return int64(math.Round(usd * obsmetrics.CostUSDTicksPerUSD)), true
}

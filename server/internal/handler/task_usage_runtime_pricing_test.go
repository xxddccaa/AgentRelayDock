package handler

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/events"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func setTestRuntimeModelPricing(t *testing.T, runtimeID, model string, pricing runtimeModelPricing) {
	t.Helper()
	payload, err := json.Marshal(pricing)
	if err != nil {
		t.Fatalf("marshal runtime model pricing: %v", err)
	}
	updated, err := testHandler.Queries.SetRuntimeModelPricing(context.Background(), db.SetRuntimeModelPricingParams{
		RuntimeID:   parseUUID(runtimeID),
		WorkspaceID: parseUUID(testWorkspaceID),
		Model:       model,
		Pricing:     payload,
	})
	if err != nil || updated != 1 {
		t.Fatalf("SetRuntimeModelPricing updated=%d err=%v", updated, err)
	}
}

func newTaskUsagePricingTestHandler() (Handler, *obsmetrics.BusinessMetrics) {
	h := *testHandler
	h.Bus = events.New()
	h.TaskService = service.NewTaskService(h.Queries, testPool, h.Hub, h.Bus)
	m := obsmetrics.NewBusinessMetrics()
	h.TaskService.Metrics = m
	return h, m
}

func postTaskUsage(t *testing.T, h *Handler, taskID string, entries []TaskUsagePayload, snapshot bool) {
	t.Helper()
	body := map[string]any{"usage": entries}
	if snapshot {
		body["snapshot"] = true
	}
	path := "/api/daemon/tasks/" + taskID + "/usage"
	req := withURLParam(newOwnerDaemonRequest(http.MethodPost, path, body), "taskId", taskID)
	var response map[string]string
	testutil.Call(t, h.ReportTaskUsage, req).Want(http.StatusOK).JSON(&response)
	if response["status"] != "ok" {
		t.Fatalf("usage response = %v", response)
	}
}

func TestReportTaskUsageAppliesRuntimeModelPricingAndUpdatesDashboard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	runtimeID := dbfx.Runtime(t, "pricing ingest runtime", testutil.Cols{"provider": "antigravity"})
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly WHERE runtime_id = $1`, runtimeID)
	})
	model := "gemini-helium-ingest-" + uuid.NewString()[:8]
	pricing := runtimeModelPricing{
		Input:      1.5,
		Output:     7.5,
		CacheRead:  0.075,
		CacheWrite: 1.5,
		SourceURL:  "https://example.com/pricing/gemini-helium",
	}
	setTestRuntimeModelPricing(t, runtimeID, model, pricing)

	issueID := dbfx.Issue(t, "runtime pricing ingest")
	agentID := dbfx.Agent(t, "runtime pricing agent", runtimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": runtimeID, "status": "running"})

	h, m := newTaskUsagePricingTestHandler()

	// Snapshot 1: empty provider exercises merged runtime lookup for both
	// provider backfill and model_pricing override in a single request.
	entry := TaskUsagePayload{
		Provider:         "",
		Model:            model,
		InputTokens:      100_000,
		OutputTokens:     20_000,
		CacheReadTokens:  400_000,
		CacheWriteTokens: 50_000,
		CostUSDTicks:     0,
	}
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{entry}, true)
	const wantSnap1Ticks int64 = 4_050_000_000 // 0.15 + 0.15 + 0.03 + 0.075 = $0.405
	rows, err := h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("snapshot 1 rows = %v, err=%v; want 1 row", rows, err)
	}
	if rows[0].Provider != "antigravity" || !rows[0].CostUsdTicks.Valid || rows[0].CostUsdTicks.Int64 != wantSnap1Ticks {
		t.Fatalf("snapshot 1 row = %+v; want provider=antigravity cost_usd_ticks=%d", rows[0], wantSnap1Ticks)
	}
	if got := counterValue(t, m, "multica_llm_cost_usd_total"); got != 0 {
		t.Fatalf("snapshot 1 incremented multica_llm_cost_usd_total by %v", got)
	}

	// Snapshot 2: updated cumulative usage overwrites cost_usd_ticks without metering.
	entry.InputTokens = 200_000
	entry.OutputTokens = 40_000
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{entry}, true)
	const wantSnap2Ticks int64 = 7_050_000_000 // 0.30 + 0.30 + 0.03 + 0.075 = $0.705
	rows, err = h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("snapshot 2 rows = %v, err=%v; want 1 row", rows, err)
	}
	if !rows[0].CostUsdTicks.Valid || rows[0].CostUsdTicks.Int64 != wantSnap2Ticks {
		t.Fatalf("snapshot 2 cost_usd_ticks = %+v; want %d", rows[0].CostUsdTicks, wantSnap2Ticks)
	}
	if got := counterValue(t, m, "multica_llm_cost_usd_total"); got != 0 {
		t.Fatalf("snapshot 2 incremented multica_llm_cost_usd_total by %v", got)
	}

	// Terminal report: persists final computed ticks and meters cost once.
	entry.Provider = "Antigravity"
	entry.InputTokens = 300_000
	entry.OutputTokens = 60_000
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{entry}, false)
	const wantFinalTicks int64 = 10_050_000_000 // 0.45 + 0.45 + 0.03 + 0.075 = $1.005
	rows, err = h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("terminal rows = %v, err=%v; want 1 row", rows, err)
	}
	if !rows[0].CostUsdTicks.Valid || rows[0].CostUsdTicks.Int64 != wantFinalTicks {
		t.Fatalf("terminal cost_usd_ticks = %+v; want %d", rows[0].CostUsdTicks, wantFinalTicks)
	}
	wantCostUSD := float64(wantFinalTicks) / obsmetrics.CostUSDTicksPerUSD
	if got := counterValue(t, m, "multica_llm_cost_usd_total"); math.Abs(got-wantCostUSD) > 1e-10 {
		t.Fatalf("terminal multica_llm_cost_usd_total = %v; want %v", got, wantCostUSD)
	}

	// Roll up into task_usage_hourly and verify workspace daily dashboard sees
	// the model as fully costed with zero uncosted tokens.
	dbfx.Exec(t, `SELECT rollup_task_usage_hourly_window(now() - interval '2 hours', now() + interval '1 hour')`)
	var daily []DashboardUsageDailyResponse
	testutil.Call(t, h.GetDashboardUsageDaily, newRequest(http.MethodGet, "/api/dashboard/usage/daily?days=2&tz=UTC", nil)).
		Want(http.StatusOK).JSON(&daily)

	var found *DashboardUsageDailyResponse
	for i := range daily {
		if daily[i].Model == model {
			found = &daily[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("dashboard usage daily missing model %q in %+v", model, daily)
	}
	if found.CostUSDTicks != wantFinalTicks {
		t.Errorf("dashboard cost_usd_ticks = %d; want %d", found.CostUSDTicks, wantFinalTicks)
	}
	if found.UncostedInputTokens != 0 || found.UncostedOutputTokens != 0 ||
		found.UncostedCacheReadTokens != 0 || found.UncostedCacheWriteTokens != 0 {
		t.Errorf("dashboard uncosted tokens must all be 0, got %+v", *found)
	}
}

func TestReportTaskUsagePreservesAuthoritativeCostOverRuntimePricing(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	runtimeID := dbfx.Runtime(t, "pricing authoritative runtime", testutil.Cols{"provider": "anthropic"})
	model := "claude-authoritative-" + uuid.NewString()[:8]
	setTestRuntimeModelPricing(t, runtimeID, model, runtimeModelPricing{
		Input:      10,
		Output:     50,
		CacheRead:  1,
		CacheWrite: 10,
		SourceURL:  "https://example.com/pricing/override",
	})

	issueID := dbfx.Issue(t, "authoritative cost preserved")
	agentID := dbfx.Agent(t, "authoritative cost agent", runtimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": runtimeID, "status": "running"})

	h, m := newTaskUsagePricingTestHandler()
	const authoritativeTicks int64 = 123_456_789
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{{
		Provider:         "anthropic",
		Model:            model,
		InputTokens:      1_000_000,
		OutputTokens:     500_000,
		CacheReadTokens:  100_000,
		CacheWriteTokens: 50_000,
		CostUSDTicks:     authoritativeTicks,
	}}, false)

	rows, err := h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows = %v, err=%v; want 1 row", rows, err)
	}
	if !rows[0].CostUsdTicks.Valid || rows[0].CostUsdTicks.Int64 != authoritativeTicks {
		t.Fatalf("cost_usd_ticks = %+v; want authoritative %d", rows[0].CostUsdTicks, authoritativeTicks)
	}
	wantCostUSD := float64(authoritativeTicks) / obsmetrics.CostUSDTicksPerUSD
	if got := counterValue(t, m, "multica_llm_cost_usd_total"); math.Abs(got-wantCostUSD) > 1e-10 {
		t.Fatalf("multica_llm_cost_usd_total = %v; want %v", got, wantCostUSD)
	}
}

func TestReportTaskUsageLeavesNullCostWhenRuntimePricingUnconfigured(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	runtimeID := dbfx.Runtime(t, "pricing unconfigured runtime", testutil.Cols{"provider": "antigravity"})
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly WHERE runtime_id = $1`, runtimeID)
	})
	setTestRuntimeModelPricing(t, runtimeID, "some-other-model", runtimeModelPricing{
		Input: 1, Output: 2, CacheRead: 0.1, CacheWrite: 1, SourceURL: "https://example.com/pricing/other",
	})

	model := "unconfigured-model-" + uuid.NewString()[:8]
	issueID := dbfx.Issue(t, "unconfigured model null cost")
	agentID := dbfx.Agent(t, "unconfigured model agent", runtimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": runtimeID, "status": "running"})

	h, _ := newTaskUsagePricingTestHandler()
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{{
		Provider:     "antigravity",
		Model:        model,
		InputTokens:  12_345,
		OutputTokens: 6_789,
		CostUSDTicks: 0,
	}}, false)

	rows, err := h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows = %v, err=%v; want 1 row", rows, err)
	}
	if rows[0].CostUsdTicks.Valid {
		t.Fatalf("cost_usd_ticks = %+v; want NULL (Valid=false)", rows[0].CostUsdTicks)
	}

	dbfx.Exec(t, `SELECT rollup_task_usage_hourly_window(now() - interval '2 hours', now() + interval '1 hour')`)
	var daily []DashboardUsageDailyResponse
	testutil.Call(t, h.GetDashboardUsageDaily, newRequest(http.MethodGet, "/api/dashboard/usage/daily?days=2&tz=UTC", nil)).
		Want(http.StatusOK).JSON(&daily)

	var found *DashboardUsageDailyResponse
	for i := range daily {
		if daily[i].Model == model {
			found = &daily[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("dashboard usage daily missing model %q", model)
	}
	if found.CostUSDTicks != 0 || found.UncostedInputTokens != 12_345 || found.UncostedOutputTokens != 6_789 {
		t.Errorf("dashboard unconfigured model row = %+v; want cost=0 and all tokens uncosted", *found)
	}
}

func TestReportTaskUsageWritesZeroCostForExplicitFreeRuntimePricing(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	runtimeID := dbfx.Runtime(t, "pricing free runtime", testutil.Cols{"provider": "antigravity"})
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly WHERE runtime_id = $1`, runtimeID)
	})
	model := "free-model-" + uuid.NewString()[:8]
	setTestRuntimeModelPricing(t, runtimeID, model, runtimeModelPricing{
		Input:      0,
		Output:     0,
		CacheRead:  0,
		CacheWrite: 0,
		SourceURL:  "https://example.com/pricing/free",
	})

	issueID := dbfx.Issue(t, "free model explicit zero cost")
	agentID := dbfx.Agent(t, "free model agent", runtimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": runtimeID, "status": "running"})

	h, m := newTaskUsagePricingTestHandler()
	postTaskUsage(t, &h, taskID, []TaskUsagePayload{{
		Provider:         "antigravity",
		Model:            model,
		InputTokens:      50_000,
		OutputTokens:     10_000,
		CacheReadTokens:  20_000,
		CacheWriteTokens: 5_000,
		CostUSDTicks:     0,
	}}, false)

	rows, err := h.Queries.GetTaskUsage(context.Background(), parseUUID(taskID))
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows = %v, err=%v; want 1 row", rows, err)
	}
	if !rows[0].CostUsdTicks.Valid || rows[0].CostUsdTicks.Int64 != 0 {
		t.Fatalf("cost_usd_ticks = %+v; want Int64=0, Valid=true", rows[0].CostUsdTicks)
	}
	if got := counterValue(t, m, "multica_llm_cost_usd_total"); got != 0 {
		t.Fatalf("multica_llm_cost_usd_total = %v; want 0", got)
	}

	dbfx.Exec(t, `SELECT rollup_task_usage_hourly_window(now() - interval '2 hours', now() + interval '1 hour')`)
	var daily []DashboardUsageDailyResponse
	testutil.Call(t, h.GetDashboardUsageDaily, newRequest(http.MethodGet, "/api/dashboard/usage/daily?days=2&tz=UTC", nil)).
		Want(http.StatusOK).JSON(&daily)

	var found *DashboardUsageDailyResponse
	for i := range daily {
		if daily[i].Model == model {
			found = &daily[i]
			break
		}
	}
	if found == nil {
		t.Fatalf("dashboard usage daily missing model %q", model)
	}
	if found.CostUSDTicks != 0 || found.UncostedInputTokens != 0 || found.UncostedOutputTokens != 0 ||
		found.UncostedCacheReadTokens != 0 || found.UncostedCacheWriteTokens != 0 {
		t.Errorf("dashboard free model row = %+v; want cost=0 and uncosted=0", *found)
	}
}

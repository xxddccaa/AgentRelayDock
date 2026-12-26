package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type workspaceRelayMetricsResponse struct {
	Metrics db.GetWorkspaceRelayMetricsRow `json:"metrics"`
}

func getWorkspaceRelayMetrics(t *testing.T, userID, workspaceID string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+workspaceID+"/relays/metrics", nil), userID)
	req = withURLParam(req, "id", workspaceID)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayMetrics(w, req)
	return w
}

func decodeWorkspaceRelayMetrics(t *testing.T, w *httptest.ResponseRecorder) db.GetWorkspaceRelayMetricsRow {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("get workspace relay metrics: %d %s", w.Code, w.Body.String())
	}
	var resp workspaceRelayMetricsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode workspace relay metrics: %v", err)
	}
	return resp.Metrics
}

func insertMetricRelayRun(t *testing.T, f workspaceRelayFixture, issueID, stage string, round, maxContextRounds int) string {
	t.Helper()
	return dbfx.Insert(t, "issue_relay_run", testutil.Cols{
		"id":                 uuid.NewString(),
		"workspace_id":       f.workspaceID,
		"issue_id":           issueID,
		"coder_agent_id":     f.coderID,
		"reviewer_agent_id":  f.reviewerID,
		"lead_agent_id":      f.leadID,
		"stage":              stage,
		"round":              round,
		"max_context_rounds": maxContextRounds,
		"created_by_user_id": testUserID,
	})
}

func TestWorkspaceRelayMetricsAggregatesRunsDecisionsTasksAndUsage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Add(-time.Hour)

	firstPassIssue := dbfx.Issue(t, "metrics first pass", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	rescueIssue := dbfx.Issue(t, "metrics rescue", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	codingIssue := dbfx.Issue(t, "metrics coding", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	blockedIssue := dbfx.Issue(t, "metrics blocked", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	failedIssue := dbfx.Issue(t, "metrics failed", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	pausedIssue := dbfx.Issue(t, "metrics paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	queuedIssue := dbfx.Issue(t, "metrics queued", testutil.Cols{"workspace_id": f.workspaceID, "status": "todo"})

	firstPassRun := insertMetricRelayRun(t, f, firstPassIssue, issuerelay.StageApproved, 1, 8)
	rescueRun := insertMetricRelayRun(t, f, rescueIssue, issuerelay.StageApproved, 9, 8)
	codingRun := insertMetricRelayRun(t, f, codingIssue, issuerelay.StageCoding, 1, 8)
	blockedRun := insertMetricRelayRun(t, f, blockedIssue, issuerelay.StageB2Blocked, 2, 8)
	insertMetricRelayRun(t, f, failedIssue, issuerelay.StageFailed, 3, 8)
	insertMetricRelayRun(t, f, pausedIssue, issuerelay.StagePaused, 2, 8)
	insertMetricRelayRun(t, f, queuedIssue, issuerelay.StageQueuedDependency, 1, 8)

	// The rescue run carries the B1 trail and a settled B2 (approved history);
	// the blocked run carries the open B2. b2_total counts both, b2_pending
	// counts only the open decision on a non-approved run.
	insertWorkspaceRelayDecision(t, f, rescueIssue, rescueRun, issuerelay.DecisionB1, issuerelay.StatusResolved, "lead call", now)
	insertWorkspaceRelayDecision(t, f, rescueIssue, rescueRun, issuerelay.DecisionB1, issuerelay.StatusOverridden, "human override", now)
	insertWorkspaceRelayDecision(t, f, rescueIssue, rescueRun, issuerelay.DecisionB2, issuerelay.StatusResolved, "settled red line", now)
	insertWorkspaceRelayDecision(t, f, blockedIssue, blockedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open red line", now)

	for _, submission := range []struct {
		issueID, runID, stage string
	}{
		{firstPassIssue, firstPassRun, "reviewing"},
		{rescueIssue, rescueRun, "b1_pending"},
		{codingIssue, codingRun, "full_testing"},
	} {
		dbfx.Insert(t, "issue_relay_submission", testutil.Cols{
			"id":           uuid.NewString(),
			"workspace_id": f.workspaceID,
			"issue_id":     submission.issueID,
			"relay_run_id": submission.runID,
			"task_id":      uuid.NewString(),
			"stage":        submission.stage,
			"tool":         "relay_submit",
			"payload_json": "{}",
		})
	}

	completedTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     firstPassIssue,
		"status":       "completed",
		"started_at":   now.Add(-2 * time.Minute),
		"completed_at": now.Add(-time.Minute),
	})
	failedTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     firstPassIssue,
		"status":       "failed",
		"started_at":   now.Add(-50 * time.Second),
		"completed_at": now.Add(-30 * time.Second),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   codingIssue,
		"status":     "running",
		"started_at": now.Add(-5 * time.Second),
	})
	// A second relay run on the same issue would double-count; use the blocked
	// issue for the cancelled task instead.
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     blockedIssue,
		"status":       "cancelled",
		"started_at":   now.Add(-20 * time.Second),
		"completed_at": now.Add(-10 * time.Second),
	})

	// Two provider rows for one task must not multiply the task count or the
	// summed duration; only the token and cost totals add up.
	for _, usage := range []testutil.Cols{
		{"task_id": completedTask, "provider": "p1", "model": "m1", "input_tokens": 100, "output_tokens": 20, "cache_read_tokens": 5, "cache_write_tokens": 1, "cost_usd_ticks": 1000},
		{"task_id": completedTask, "provider": "p2", "model": "m2", "input_tokens": 50, "output_tokens": 10, "cache_read_tokens": 5, "cache_write_tokens": 2, "cost_usd_ticks": 500},
		{"task_id": failedTask, "provider": "p1", "model": "m1", "input_tokens": 10, "output_tokens": 1},
	} {
		dbfx.Insert(t, "task_usage", usage)
	}

	metrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	if metrics.TotalRuns != 7 || metrics.ActiveRuns != 2 || metrics.ApprovedRuns != 2 ||
		metrics.FailedRuns != 1 || metrics.B2BlockedRuns != 1 || metrics.PausedRuns != 1 ||
		metrics.QueuedDependencyRuns != 1 {
		t.Fatalf("run metrics = %+v, want 7 total / 2 active / 2 approved / 1 each failed-blocked-paused-queued", metrics)
	}
	if metrics.FirstPassApprovedRuns != 1 || metrics.RoundNineRescueRuns != 1 {
		t.Fatalf("quality metrics = first pass %d rescue %d, want 1 and 1", metrics.FirstPassApprovedRuns, metrics.RoundNineRescueRuns)
	}
	if metrics.AvgApprovedRounds != 5 {
		t.Fatalf("avg approved rounds = %v, want 5", metrics.AvgApprovedRounds)
	}
	if metrics.B1Total != 2 || metrics.B1Overridden != 1 || metrics.B2Total != 2 || metrics.B2Pending != 1 {
		t.Fatalf("decision metrics = b1 %d/%d b2 %d/%d, want 2/1 and 2/1",
			metrics.B1Total, metrics.B1Overridden, metrics.B2Total, metrics.B2Pending)
	}
	if metrics.StructuredSubmissions != 3 || metrics.StructuredSubmissionsReviewing != 1 ||
		metrics.StructuredSubmissionsB1Pending != 1 || metrics.StructuredSubmissionsFullTesting != 1 {
		t.Fatalf("submission metrics = %+v, want 3 with one per stage", metrics)
	}
	if metrics.TotalRelayTasks != 4 || metrics.CompletedRelayTasks != 1 {
		t.Fatalf("task metrics = %d total / %d completed, want 4 and 1", metrics.TotalRelayTasks, metrics.CompletedRelayTasks)
	}
	if metrics.TotalDurationSeconds != 90 {
		t.Fatalf("total duration = %d, want 90 (60+20+10, not multiplied by usage rows)", metrics.TotalDurationSeconds)
	}
	if metrics.TotalInputTokens != 160 || metrics.TotalOutputTokens != 31 ||
		metrics.TotalCacheReadTokens != 10 || metrics.TotalCacheWriteTokens != 3 {
		t.Fatalf("token metrics = %+v, want input 160 output 31 cache 10/3", metrics)
	}
	if metrics.TotalCostUsdTicks != 1500 {
		t.Fatalf("cost ticks = %d, want 1500", metrics.TotalCostUsdTicks)
	}
}

func TestWorkspaceRelayMetricsHidesPrivateProjectsFromNonMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-metrics-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	project := dbfx.Project(t, "secret metrics project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", project, testUserID)

	secretIssue := dbfx.Issue(t, "secret metrics issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": project})
	secretB2Issue := dbfx.Issue(t, "secret metrics b2 issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": project})
	publicIssue := dbfx.Issue(t, "public metrics issue", testutil.Cols{"workspace_id": f.workspaceID})
	secretRun := insertMetricRelayRun(t, f, secretIssue, issuerelay.StageApproved, 1, 8)
	secretB2Run := insertMetricRelayRun(t, f, secretB2Issue, issuerelay.StageB2Blocked, 2, 8)
	insertMetricRelayRun(t, f, publicIssue, issuerelay.StageCoding, 1, 8)
	insertWorkspaceRelayDecision(t, f, secretIssue, secretRun, issuerelay.DecisionB2, issuerelay.StatusResolved, "secret settled red line", time.Now().UTC())
	insertWorkspaceRelayDecision(t, f, secretB2Issue, secretB2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "secret red line", time.Now().UTC())
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     secretIssue,
		"status":       "completed",
		"started_at":   time.Now().UTC().Add(-time.Minute),
		"completed_at": time.Now().UTC(),
	})

	outsiderMetrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, outsider, f.workspaceID))
	if outsiderMetrics.TotalRuns != 1 || outsiderMetrics.ApprovedRuns != 0 ||
		outsiderMetrics.B2Pending != 0 || outsiderMetrics.TotalRelayTasks != 0 {
		t.Fatalf("outsider metrics = %+v, want only the public run with no private tasks or decisions", outsiderMetrics)
	}

	memberMetrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	if memberMetrics.TotalRuns != 3 || memberMetrics.ApprovedRuns != 1 ||
		memberMetrics.B2Pending != 1 || memberMetrics.TotalRelayTasks != 1 {
		t.Fatalf("member metrics = %+v, want the private run included", memberMetrics)
	}
}

func TestWorkspaceRelayMetricsBlocksNonWorkspaceMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-metrics-nonmember-"+uuid.NewString()+"@example.test")

	if w := getWorkspaceRelayMetrics(t, outsider, f.workspaceID); w.Code != http.StatusNotFound && w.Code != http.StatusForbidden {
		t.Fatalf("non-member metrics access = %d %s, want 403 or 404", w.Code, w.Body.String())
	}
	if w := getWorkspaceRelayMetrics(t, testUserID, uuid.NewString()); w.Code != http.StatusNotFound {
		t.Fatalf("missing workspace metrics access = %d %s, want 404", w.Code, w.Body.String())
	}
}

func TestRelayActiveTaskAnchorsBoardAndIssueRelay(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	issueID := dbfx.Issue(t, "active task anchor issue", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	runID := insertWorkspaceRelayRun(t, f, issueID, issuerelay.StageCoding, time.Now().UTC())
	taskID := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":  f.runtimeID,
		"issue_id":    issueID,
		"status":      "running",
		"branch_name": "selfdev/active-anchor",
		"work_dir":    "/srv/worktrees/active-anchor",
		"started_at":  time.Now().UTC().Add(-time.Minute),
	})
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = $2 WHERE id = $1`, runID, taskID)

	summary := relaySummaryByRunID(t, decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, "")), runID)
	if summary.ActiveTask == nil {
		t.Fatal("board summary has no active task anchor")
	}
	if summary.ActiveTask.ID != taskID || summary.ActiveTask.Status != "running" ||
		summary.ActiveTask.BranchName == nil || *summary.ActiveTask.BranchName != "selfdev/active-anchor" ||
		summary.ActiveTask.WorkDir == nil || *summary.ActiveTask.WorkDir != "/srv/worktrees/active-anchor" ||
		summary.ActiveTask.RuntimeID != f.runtimeID || summary.ActiveTask.StartedAt == nil {
		t.Fatalf("board active task = %+v, want the bound task with branch and work dir", summary.ActiveTask)
	}

	w := httptest.NewRecorder()
	req := relayURLParam("GET", nil, map[string]string{"id": issueID})
	req.Header.Set("X-Workspace-ID", f.workspaceID)
	testHandler.GetIssueRelay(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get issue relay: %d %s", w.Code, w.Body.String())
	}
	var relay relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &relay); err != nil {
		t.Fatalf("decode issue relay: %v", err)
	}
	if relay.Run.ActiveTask == nil || relay.Run.ActiveTask.ID != taskID ||
		relay.Run.ActiveTask.BranchName == nil || *relay.Run.ActiveTask.BranchName != "selfdev/active-anchor" {
		t.Fatalf("issue relay active task = %+v, want the bound task", relay.Run.ActiveTask)
	}
}

// A reconfigure swaps the run's role agents. The work the earlier agents
// already did stays on the issue, so its cost must not disappear from the
// totals: the task CTE counts tasks on a visible issue, not tasks by whoever
// currently holds a role.
func TestWorkspaceRelayMetricsKeepsHistoryAcrossRoleReconfigure(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	issueID := dbfx.Issue(t, "metrics reconfigure issue", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	runID := insertMetricRelayRun(t, f, issueID, issuerelay.StageApproved, 2, 8)

	// The run's current coder did the work, then a reconfigure replaced it.
	currentAgent := dbfx.Agent(t, "metrics current coder "+uuid.NewString()[:8], f.runtimeID, testutil.Cols{"workspace_id": f.workspaceID})
	dbfx.Exec(t, `UPDATE issue_relay_run SET coder_agent_id = $2 WHERE id = $1`, runID, currentAgent)
	replacementAgent := dbfx.Agent(t, "metrics replacement coder "+uuid.NewString()[:8], f.runtimeID, testutil.Cols{"workspace_id": f.workspaceID})
	started := time.Now().UTC().Add(-2 * time.Minute)
	taskID := dbfx.Task(t, currentAgent, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     issueID,
		"status":       "completed",
		"started_at":   started,
		"completed_at": started.Add(time.Minute),
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskID, "provider": "p1", "model": "m1",
		"input_tokens": 100, "output_tokens": 20, "cost_usd_ticks": 1000,
	})

	before := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	if before.TotalRelayTasks != 1 || before.TotalCostUsdTicks != 1000 {
		t.Fatalf("metrics before reconfigure = tasks %d cost %d, want the current coder's task", before.TotalRelayTasks, before.TotalCostUsdTicks)
	}
	dbfx.Exec(t, `UPDATE issue_relay_run SET coder_agent_id = $2 WHERE id = $1`, runID, replacementAgent)

	after := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	if after.TotalRelayTasks != 1 || after.CompletedRelayTasks != 1 ||
		after.TotalDurationSeconds != 60 || after.TotalInputTokens != 100 ||
		after.TotalOutputTokens != 20 || after.TotalCostUsdTicks != 1000 {
		t.Fatalf("metrics after reconfigure = %+v, want the replaced agent's task kept", after)
	}
	if after.TotalRelayTasks != before.TotalRelayTasks ||
		after.TotalDurationSeconds != before.TotalDurationSeconds ||
		after.TotalCostUsdTicks != before.TotalCostUsdTicks {
		t.Fatalf("reconfigure changed the history: before %+v after %+v", before, after)
	}
}

func TestEstimateUncostedTaskUsageTicks(t *testing.T) {
	if got := (*Handler)(nil).sumUncostedUsageTicks(context.Background(), "SELECT 1"); got != 0 {
		t.Fatalf("nil handler sumUncostedUsageTicks = %d, want 0", got)
	}
	if got := (&Handler{}).sumUncostedUsageTicks(context.Background(), "SELECT 1"); got != 0 {
		t.Fatalf("nil DB sumUncostedUsageTicks = %d, want 0", got)
	}

	const (
		inTokens  int64 = 100_000
		outTokens int64 = 20_000
		crTokens  int64 = 400_000
		cwTokens  int64 = 50_000
	)
	builtinTicks := int64(4_050_000_000)

	cases := []struct {
		name    string
		prov    string
		model   string
		pricing string
		in      int64
		out     int64
		cr      int64
		cw      int64
		want    int64
	}{
		{"builtin fallback on empty json", "antigravity", "gemini-helium-high", "{}", inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"builtin fallback on null bytes", "antigravity", "gemini-helium-high", "", inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"builtin fallback on invalid json", "antigravity", "gemini-helium-high", "{invalid", inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"builtin fallback on null entry", "antigravity", "gemini-helium-high", `{"gemini-helium-high":null}`, inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"builtin fallback on negative rate", "antigravity", "gemini-helium-high", `{"gemini-helium-high":{"input":-1,"output":1,"cache_read":0,"cache_write":0}}`, inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"builtin fallback on non-exact key", "antigravity", "gemini-helium-high", `{"gemini-helium":{"input":10,"output":20,"cache_read":1,"cache_write":2}}`, inTokens, outTokens, crTokens, cwTokens, builtinTicks},
		{"custom override wins", "antigravity", "gemini-helium-high", `{"gemini-helium-high":{"input":10,"output":20,"cache_read":1,"cache_write":2}}`, 100_000, 10_000, 0, 0, 12_000_000_000},
		{"custom zero override does not fall back", "antigravity", "gemini-helium-high", `{"gemini-helium-high":{"input":0,"output":0,"cache_read":0,"cache_write":0}}`, inTokens, outTokens, crTokens, cwTokens, 0},
		{"custom override clamps negative tokens", "antigravity", "gemini-helium-high", `{"gemini-helium-high":{"input":10,"output":20,"cache_read":1,"cache_write":2}}`, -100_000, 10_000, -50_000, 0, 2_000_000_000},
		{"unknown model without override returns zero", "antigravity", "unknown-model-xyz", "{}", inTokens, outTokens, crTokens, cwTokens, 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := estimateUncostedTaskUsageTicks(tc.prov, tc.model, []byte(tc.pricing), tc.in, tc.out, tc.cr, tc.cw)
			if got != tc.want {
				t.Fatalf("estimateUncostedTaskUsageTicks = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestWorkspaceRelayMetricsEstimatesUncostedUsage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-metrics-est-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	customRuntime := dbfx.Runtime(t, "custom-pricing-rt-"+uuid.NewString()[:8], testutil.Cols{
		"workspace_id":  f.workspaceID,
		"model_pricing": `{"gemini-helium-high":{"input":10,"output":20,"cache_read":1,"cache_write":2,"source_url":"https://example.test/pricing"}}`,
	})
	privateProject := dbfx.Project(t, "secret metrics est project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   privateProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privateProject, testUserID)

	publicIssue := dbfx.Issue(t, "public metrics uncosted", testutil.Cols{"workspace_id": f.workspaceID})
	secretIssue := dbfx.Issue(t, "secret metrics uncosted", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})
	insertMetricRelayRun(t, f, publicIssue, issuerelay.StageCoding, 1, 8)
	insertMetricRelayRun(t, f, secretIssue, issuerelay.StageCoding, 1, 8)

	builtinTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": publicIssue, "status": "completed"})
	zeroCostTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": publicIssue, "status": "completed"})
	customTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": customRuntime, "issue_id": publicIssue, "status": "completed"})
	secretTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": secretIssue, "status": "completed"})

	// Reported non-null cost (1000) and explicit zero (0) must be preserved;
	// NULL rows use runtime override when present, otherwise built-in rates.
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": builtinTask, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 100, "output_tokens": 10, "cost_usd_ticks": 1000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": zeroCostTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "cost_usd_ticks": 0,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": builtinTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 400_000, "cache_write_tokens": 50_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": builtinTask, "provider": "antigravity", "model": "unknown-model-xyz",
		"input_tokens": 50_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": customTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 10_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": secretTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 400_000, "cache_write_tokens": 50_000,
	})

	const (
		reportedTicks int64 = 1000
		builtinTicks  int64 = 4_050_000_000
		customTicks   int64 = 12_000_000_000
	)
	outsiderMetrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, outsider, f.workspaceID))
	wantOutsider := reportedTicks + builtinTicks + customTicks
	if outsiderMetrics.TotalCostUsdTicks != wantOutsider {
		t.Fatalf("outsider TotalCostUsdTicks = %d, want %d (must exclude private project)", outsiderMetrics.TotalCostUsdTicks, wantOutsider)
	}

	memberMetrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	wantMember := wantOutsider + builtinTicks
	if memberMetrics.TotalCostUsdTicks != wantMember {
		t.Fatalf("member TotalCostUsdTicks = %d, want %d (must include private project)", memberMetrics.TotalCostUsdTicks, wantMember)
	}
}

func TestWorkspaceRelayMetricsSinceWindow(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	since := now.Add(-12 * time.Hour)

	getWithQuery := func(query string) *httptest.ResponseRecorder {
		t.Helper()
		req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+f.workspaceID+"/relays/metrics"+query, nil), testUserID)
		req = withURLParam(req, "id", f.workspaceID)
		w := httptest.NewRecorder()
		testHandler.GetWorkspaceRelayMetrics(w, req)
		return w
	}

	if w := getWithQuery("?since=not-a-timestamp"); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid since = %d %s, want 400", w.Code, w.Body.String())
	}

	recentIssue := dbfx.Issue(t, "metrics since recent", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	oldIssue := dbfx.Issue(t, "metrics since old", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	recentRun := insertMetricRelayRun(t, f, recentIssue, issuerelay.StageApproved, 1, 8)
	oldRun := insertMetricRelayRun(t, f, oldIssue, issuerelay.StageApproved, 2, 8)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = $2 WHERE id = $1`, recentRun, now.Add(-time.Hour))
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = $2 WHERE id = $1`, oldRun, now.Add(-48*time.Hour))

	// Recent run has one in-window costed task, one in-window uncosted task,
	// and one historical task whose completed_at falls outside the window.
	recentCostedTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     recentIssue,
		"status":       "completed",
		"started_at":   now.Add(-2 * time.Hour),
		"completed_at": now.Add(-time.Hour),
	})
	recentUncostedTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     recentIssue,
		"status":       "completed",
		"started_at":   now.Add(-3 * time.Hour),
		"completed_at": now.Add(-2 * time.Hour),
	})
	staleTaskOnRecentRun := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     recentIssue,
		"status":       "completed",
		"started_at":   now.Add(-36 * time.Hour),
		"completed_at": now.Add(-35 * time.Hour),
	})
	oldRunTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     oldIssue,
		"status":       "completed",
		"started_at":   now.Add(-49 * time.Hour),
		"completed_at": now.Add(-48 * time.Hour),
	})

	const builtinTicks int64 = 4_050_000_000
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": recentCostedTask, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 1000, "output_tokens": 200, "cost_usd_ticks": 5000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": recentUncostedTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 400_000, "cache_write_tokens": 50_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": staleTaskOnRecentRun, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 400_000, "cache_write_tokens": 50_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": oldRunTask, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 9000, "output_tokens": 1000, "cost_usd_ticks": 90_000,
	})

	windowed := decodeWorkspaceRelayMetrics(t, getWithQuery("?since="+since.Format(time.RFC3339)))
	if windowed.TotalRuns != 1 || windowed.ApprovedRuns != 1 {
		t.Fatalf("windowed runs = %+v, want only recent run", windowed)
	}
	if windowed.TotalRelayTasks != 2 || windowed.CompletedRelayTasks != 2 {
		t.Fatalf("windowed tasks = %d/%d, want 2/2 (must exclude stale task on recent run)", windowed.TotalRelayTasks, windowed.CompletedRelayTasks)
	}
	if windowed.TotalInputTokens != 101_000 || windowed.TotalOutputTokens != 20_200 {
		t.Fatalf("windowed tokens = %d/%d, want 101000/20200", windowed.TotalInputTokens, windowed.TotalOutputTokens)
	}
	if windowed.TotalCostUsdTicks != 5000+builtinTicks {
		t.Fatalf("windowed cost ticks = %d, want %d (must include only in-window costed + uncosted)", windowed.TotalCostUsdTicks, 5000+builtinTicks)
	}

	// Omitting since keeps full historical totals unchanged.
	all := decodeWorkspaceRelayMetrics(t, getWithQuery(""))
	if all.TotalRuns != 2 || all.TotalRelayTasks != 4 {
		t.Fatalf("all-time metrics = %+v, want 2 runs / 4 tasks", all)
	}
	if all.TotalCostUsdTicks != 95_000+2*builtinTicks {
		t.Fatalf("all-time cost ticks = %d, want %d", all.TotalCostUsdTicks, 95_000+2*builtinTicks)
	}
}

func TestWorkspaceRelayMetricsExcludesClosedAndApprovedPendingB2(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Add(-time.Hour)

	donePaused := dbfx.Issue(t, "metrics done paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	cancelledPaused := dbfx.Issue(t, "metrics cancelled paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "cancelled"})
	doneApproved := dbfx.Issue(t, "metrics done approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	cancelledApproved := dbfx.Issue(t, "metrics cancelled approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "cancelled"})
	openBlocked := dbfx.Issue(t, "metrics open blocked", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	openPaused := dbfx.Issue(t, "metrics open paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "todo"})
	openApproved := dbfx.Issue(t, "metrics open approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})

	donePausedRun := insertMetricRelayRun(t, f, donePaused, issuerelay.StagePaused, 2, 8)
	cancelledPausedRun := insertMetricRelayRun(t, f, cancelledPaused, issuerelay.StagePaused, 2, 8)
	doneApprovedRun := insertMetricRelayRun(t, f, doneApproved, issuerelay.StageApproved, 3, 8)
	cancelledApprovedRun := insertMetricRelayRun(t, f, cancelledApproved, issuerelay.StageApproved, 1, 8)
	openBlockedRun := insertMetricRelayRun(t, f, openBlocked, issuerelay.StageB2Blocked, 2, 8)
	openPausedRun := insertMetricRelayRun(t, f, openPaused, issuerelay.StagePaused, 2, 8)
	openApprovedRun := insertMetricRelayRun(t, f, openApproved, issuerelay.StageApproved, 1, 8)

	insertWorkspaceRelayDecision(t, f, donePaused, donePausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done paused open b2", now)
	insertWorkspaceRelayDecision(t, f, cancelledPaused, cancelledPausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "cancelled paused open b2", now)
	insertWorkspaceRelayDecision(t, f, doneApproved, doneApprovedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done approved open b2", now)
	insertWorkspaceRelayDecision(t, f, cancelledApproved, cancelledApprovedRun, issuerelay.DecisionB2, issuerelay.StatusResolved, "cancelled approved settled b2", now)
	insertWorkspaceRelayDecision(t, f, openBlocked, openBlockedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open blocked b2", now)
	insertWorkspaceRelayDecision(t, f, openPaused, openPausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open paused b2", now)
	insertWorkspaceRelayDecision(t, f, openApproved, openApprovedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open approved b2", now)

	metrics := decodeWorkspaceRelayMetrics(t, getWorkspaceRelayMetrics(t, testUserID, f.workspaceID))
	if metrics.TotalRuns != 7 || metrics.ApprovedRuns != 3 {
		t.Fatalf("run metrics = %+v, want 7 total / 3 approved with closed history preserved", metrics)
	}
	if metrics.B2Total != 7 {
		t.Fatalf("b2_total = %d, want 7 (closed and approved history preserved)", metrics.B2Total)
	}
	if metrics.B2Pending != 2 {
		t.Fatalf("b2_pending = %d, want 2 (only open non-approved pending B2 decisions)", metrics.B2Pending)
	}
}

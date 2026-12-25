package handler

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func getWorkspaceRelayAnalytics(t *testing.T, userID, workspaceID string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+workspaceID+"/relays/analytics", nil), userID)
	req = withURLParam(req, "id", workspaceID)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayAnalytics(w, req)
	return w
}

func decodeWorkspaceRelayAnalytics(t *testing.T, w *httptest.ResponseRecorder) WorkspaceRelayAnalytics {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("get workspace relay analytics: %d %s", w.Code, w.Body.String())
	}
	var resp WorkspaceRelayAnalytics
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode workspace relay analytics: %v", err)
	}
	return resp
}

func insertAnalyticsRelayRun(t *testing.T, f workspaceRelayFixture, issueID, stage string, round int, updatedAt time.Time) string {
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
		"max_context_rounds": 8,
		"created_by_user_id": testUserID,
		"created_at":         updatedAt,
		"updated_at":         updatedAt,
	})
}

func insertAnalyticsSubmission(t *testing.T, f workspaceRelayFixture, issueID, runID, stage, tool, payloadJSON string) {
	t.Helper()
	dbfx.Insert(t, "issue_relay_submission", testutil.Cols{
		"id":           uuid.NewString(),
		"workspace_id": f.workspaceID,
		"issue_id":     issueID,
		"relay_run_id": runID,
		"task_id":      uuid.NewString(),
		"stage":        stage,
		"tool":         tool,
		"payload_json": payloadJSON,
	})
}

func TestWorkspaceRelayAnalyticsEmptyWorkspace(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)

	got := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, testUserID, f.workspaceID))
	if got.FirstPassRate != 0 || got.AvgRoundsApproved != 0 ||
		got.MultiRoundRuns != 0 || got.FailedRuns != 0 || got.B2BlockedRuns != 0 {
		t.Fatalf("empty analytics summary = %+v, want all zeroes", got)
	}
	if got.RevisionBreakdown != (RelayRevisionBreakdown{}) {
		t.Fatalf("empty revision breakdown = %+v, want all zeroes", got.RevisionBreakdown)
	}
	if got.ReworkHotspots == nil || len(got.ReworkHotspots) != 0 {
		t.Fatalf("empty rework hotspots = %#v, want empty non-nil slice", got.ReworkHotspots)
	}
	if got.ModelEfficiency == nil || len(got.ModelEfficiency) != 0 {
		t.Fatalf("empty model efficiency = %#v, want empty non-nil slice", got.ModelEfficiency)
	}
	if len(got.DailyTrend) != 14 {
		t.Fatalf("empty daily trend len = %d, want 14", len(got.DailyTrend))
	}
	for _, point := range got.DailyTrend {
		if point.ApprovedCount != 0 || point.FirstPassCount != 0 || point.FailedCount != 0 {
			t.Fatalf("unexpected non-zero trend point on empty workspace: %+v", point)
		}
	}
}

func TestWorkspaceRelayAnalyticsAggregatesAttributionHotspotsAndTrend(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, time.UTC)
	twoDaysAgo := today.AddDate(0, 0, -2)
	twentyDaysAgo := today.AddDate(0, 0, -20)

	firstPassIssue := dbfx.Issue(t, "analytics first pass", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	multiApprovedIssue := dbfx.Issue(t, "analytics multi approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	failedRoundOneIssue := dbfx.Issue(t, "analytics failed r1", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	b2BlockedIssue := dbfx.Issue(t, "analytics b2 blocked", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	oldApprovedIssue := dbfx.Issue(t, "analytics old approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})

	firstPassRun := insertAnalyticsRelayRun(t, f, firstPassIssue, issuerelay.StageApproved, 1, today)
	multiApprovedRun := insertAnalyticsRelayRun(t, f, multiApprovedIssue, issuerelay.StageApproved, 3, twoDaysAgo)
	failedRun := insertAnalyticsRelayRun(t, f, failedRoundOneIssue, issuerelay.StageFailed, 1, today)
	b2Run := insertAnalyticsRelayRun(t, f, b2BlockedIssue, issuerelay.StageB2Blocked, 2, today)
	insertAnalyticsRelayRun(t, f, oldApprovedIssue, issuerelay.StageApproved, 2, twentyDaysAgo)

	// Decisions: 2 B1 on multiApprovedRun, 1 B1 + 1 B2 on b2Run.
	insertWorkspaceRelayDecision(t, f, multiApprovedIssue, multiApprovedRun, issuerelay.DecisionB1, issuerelay.StatusResolved, "b1 one", today)
	insertWorkspaceRelayDecision(t, f, multiApprovedIssue, multiApprovedRun, issuerelay.DecisionB1, issuerelay.StatusOverridden, "b1 two", today)
	insertWorkspaceRelayDecision(t, f, b2BlockedIssue, b2Run, issuerelay.DecisionB1, issuerelay.StatusResolved, "b1 three", today)
	insertWorkspaceRelayDecision(t, f, b2BlockedIssue, b2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "b2 redline", today)

	// Submissions: 3 [A] items (2 + 1), malformed payload ignored, 2 FAIL full tests (1 ENV_BLOCKED ignored).
	insertAnalyticsSubmission(t, f, multiApprovedIssue, multiApprovedRun, issuerelay.StageReviewing, issuerelay.ToolSubmitReview,
		`{"verdict":"REVISE","items":[{"category":"A","text":"fix nil"},{"category":"a","text":"add check"},{"category":"B1","text":"tradeoff"},{"category":"D","text":"nit"}]}`)
	insertAnalyticsSubmission(t, f, b2BlockedIssue, b2Run, issuerelay.StageReviewing, issuerelay.ToolSubmitReview,
		`{"verdict":"BLOCKED","items":[{"category":"A","text":"typo"},{"category":"B2","text":"contract"}]}`)
	insertAnalyticsSubmission(t, f, firstPassIssue, firstPassRun, issuerelay.StageReviewing, issuerelay.ToolSubmitReview,
		`{"verdict":"APPROVE","items":"not-an-array"}`)
	insertAnalyticsSubmission(t, f, multiApprovedIssue, multiApprovedRun, issuerelay.StageFullTesting, issuerelay.ToolSubmitFullTest,
		`{"status":"fail","summary":"unit failed"}`)
	insertAnalyticsSubmission(t, f, failedRoundOneIssue, failedRun, issuerelay.StageFullTesting, issuerelay.ToolSubmitFullTest,
		`{"status":"FAIL","summary":"regression"}`)
	insertAnalyticsSubmission(t, f, b2BlockedIssue, b2Run, issuerelay.StageFullTesting, issuerelay.ToolSubmitFullTest,
		`{"status":"ENV_BLOCKED","summary":"missing dep"}`)

	got := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, testUserID, f.workspaceID))

	// Approved runs: firstPass(1), multiApproved(3), oldApproved(2) => 1/3 first pass, avg 2.0
	if math.Abs(got.FirstPassRate-(1.0/3.0)) > 1e-6 {
		t.Fatalf("first_pass_rate = %v, want %v", got.FirstPassRate, 1.0/3.0)
	}
	if math.Abs(got.AvgRoundsApproved-2.0) > 1e-6 {
		t.Fatalf("avg_rounds_approved = %v, want 2.0", got.AvgRoundsApproved)
	}
	// multi_round_runs: multiApproved(3), b2Blocked(2), oldApproved(2) = 3
	if got.MultiRoundRuns != 3 || got.FailedRuns != 1 || got.B2BlockedRuns != 1 {
		t.Fatalf("counts = multi:%d failed:%d b2:%d, want 3/1/1", got.MultiRoundRuns, got.FailedRuns, got.B2BlockedRuns)
	}
	wantBreakdown := RelayRevisionBreakdown{
		ItemACount:        3,
		B1Count:           3,
		B2Count:           1,
		FullTestFailCount: 2,
	}
	if got.RevisionBreakdown != wantBreakdown {
		t.Fatalf("revision_breakdown = %+v, want %+v", got.RevisionBreakdown, wantBreakdown)
	}

	// Rework hotspots: multiApproved(r3), b2Blocked(r2), oldApproved(r2), failedRoundOne(r1).
	// firstPass(r1, approved) must be excluded.
	if len(got.ReworkHotspots) != 4 {
		t.Fatalf("rework_hotspots len = %d (%+v), want 4", len(got.ReworkHotspots), got.ReworkHotspots)
	}
	if got.ReworkHotspots[0].IssueID != multiApprovedIssue || got.ReworkHotspots[0].Round != 3 ||
		got.ReworkHotspots[0].B1Count != 2 || got.ReworkHotspots[0].B2Count != 0 || got.ReworkHotspots[0].Identifier == "" {
		t.Fatalf("hotspot[0] = %+v, want multiApproved r3 b1=2 b2=0 with identifier", got.ReworkHotspots[0])
	}
	if got.ReworkHotspots[1].IssueID != b2BlockedIssue || got.ReworkHotspots[1].Round != 2 ||
		got.ReworkHotspots[1].B1Count != 1 || got.ReworkHotspots[1].B2Count != 1 {
		t.Fatalf("hotspot[1] = %+v, want b2Blocked r2 b1=1 b2=1 (tie-broken by decisions)", got.ReworkHotspots[1])
	}
	if got.ReworkHotspots[3].IssueID != failedRoundOneIssue || got.ReworkHotspots[3].Stage != issuerelay.StageFailed {
		t.Fatalf("hotspot[3] = %+v, want failed r1 issue included", got.ReworkHotspots[3])
	}

	// Daily trend: 14 days, today has 1 approved (1 first-pass) + 1 failed; twoDaysAgo has 1 approved (0 first-pass);
	// twentyDaysAgo is outside the 14-day window.
	if len(got.DailyTrend) != 14 {
		t.Fatalf("daily_trend len = %d, want 14", len(got.DailyTrend))
	}
	byDate := make(map[string]RelayDailyTrendPoint, len(got.DailyTrend))
	for _, p := range got.DailyTrend {
		byDate[p.Date] = p
	}
	todayKey := today.Format("2006-01-02")
	twoDaysKey := twoDaysAgo.Format("2006-01-02")
	if got.DailyTrend[len(got.DailyTrend)-1].Date != todayKey {
		t.Fatalf("last trend date = %s, want %s", got.DailyTrend[len(got.DailyTrend)-1].Date, todayKey)
	}
	if p := byDate[todayKey]; p.ApprovedCount != 1 || p.FirstPassCount != 1 || p.FailedCount != 1 {
		t.Fatalf("trend[%s] = %+v, want approved=1 first_pass=1 failed=1", todayKey, p)
	}
	if p := byDate[twoDaysKey]; p.ApprovedCount != 1 || p.FirstPassCount != 0 || p.FailedCount != 0 {
		t.Fatalf("trend[%s] = %+v, want approved=1 first_pass=0 failed=0", twoDaysKey, p)
	}
}

func TestWorkspaceRelayAnalyticsCapsReworkHotspotsAtTen(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()

	for i := 1; i <= 12; i++ {
		issueID := dbfx.Issue(t, fmt.Sprintf("hotspot %d", i), testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
		insertAnalyticsRelayRun(t, f, issueID, issuerelay.StageCoding, i+1, now)
	}

	got := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, testUserID, f.workspaceID))
	if len(got.ReworkHotspots) != 10 {
		t.Fatalf("rework_hotspots len = %d, want 10", len(got.ReworkHotspots))
	}
	if got.ReworkHotspots[0].Round != 13 || got.ReworkHotspots[9].Round != 4 {
		t.Fatalf("hotspot rounds = [%d..%d], want [13..4]", got.ReworkHotspots[0].Round, got.ReworkHotspots[9].Round)
	}
}

func TestWorkspaceRelayAnalyticsHidesPrivateProjectsFromNonMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-analytics-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	project := dbfx.Project(t, "secret analytics project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", project, testUserID)

	now := time.Now().UTC()
	secretIssue := dbfx.Issue(t, "secret analytics issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": project})
	publicIssue := dbfx.Issue(t, "public analytics issue", testutil.Cols{"workspace_id": f.workspaceID})

	secretRun := insertAnalyticsRelayRun(t, f, secretIssue, issuerelay.StageFailed, 5, now)
	insertAnalyticsRelayRun(t, f, publicIssue, issuerelay.StageApproved, 1, now)
	insertWorkspaceRelayDecision(t, f, secretIssue, secretRun, issuerelay.DecisionB2, issuerelay.StatusPending, "secret redline", now)
	insertAnalyticsSubmission(t, f, secretIssue, secretRun, issuerelay.StageReviewing, issuerelay.ToolSubmitReview,
		`{"verdict":"BLOCKED","items":[{"category":"A","text":"hidden"}]}`)
	insertAnalyticsSubmission(t, f, secretIssue, secretRun, issuerelay.StageFullTesting, issuerelay.ToolSubmitFullTest,
		`{"status":"FAIL","summary":"hidden fail"}`)

	outsiderGot := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, outsider, f.workspaceID))
	if outsiderGot.FirstPassRate != 1 || outsiderGot.FailedRuns != 0 || outsiderGot.MultiRoundRuns != 0 {
		t.Fatalf("outsider analytics = %+v, want only public approved r1 run", outsiderGot)
	}
	if outsiderGot.RevisionBreakdown != (RelayRevisionBreakdown{}) {
		t.Fatalf("outsider revision_breakdown = %+v, want zeroes", outsiderGot.RevisionBreakdown)
	}
	if len(outsiderGot.ReworkHotspots) != 0 {
		t.Fatalf("outsider hotspots = %+v, want empty", outsiderGot.ReworkHotspots)
	}

	memberGot := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, testUserID, f.workspaceID))
	if memberGot.FailedRuns != 1 || memberGot.MultiRoundRuns != 1 ||
		memberGot.RevisionBreakdown.ItemACount != 1 || memberGot.RevisionBreakdown.B2Count != 1 ||
		memberGot.RevisionBreakdown.FullTestFailCount != 1 || len(memberGot.ReworkHotspots) != 1 {
		t.Fatalf("member analytics = %+v, want private project data included", memberGot)
	}
}

func TestWorkspaceRelayAnalyticsBlocksNonWorkspaceMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-analytics-nonmember-"+uuid.NewString()+"@example.test")

	if w := getWorkspaceRelayAnalytics(t, outsider, f.workspaceID); w.Code != http.StatusNotFound && w.Code != http.StatusForbidden {
		t.Fatalf("non-member analytics access = %d %s, want 403 or 404", w.Code, w.Body.String())
	}
	if w := getWorkspaceRelayAnalytics(t, testUserID, uuid.NewString()); w.Code != http.StatusNotFound {
		t.Fatalf("missing workspace analytics access = %d %s, want 404", w.Code, w.Body.String())
	}
}

func TestWorkspaceRelayAnalyticsModelEfficiency(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-eff-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	otherAgent := dbfx.Agent(t, "other-agent", f.runtimeID, testutil.Cols{"workspace_id": f.workspaceID})
	privateProject := dbfx.Project(t, "secret efficiency project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   privateProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privateProject, testUserID)

	now := time.Now().UTC()
	firstPassIssue := dbfx.Issue(t, "eff first pass", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	multiApprovedIssue := dbfx.Issue(t, "eff multi approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	secretIssue := dbfx.Issue(t, "eff secret", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})

	insertAnalyticsRelayRun(t, f, firstPassIssue, issuerelay.StageApproved, 1, now)
	insertAnalyticsRelayRun(t, f, multiApprovedIssue, issuerelay.StageApproved, 3, now)
	insertAnalyticsRelayRun(t, f, secretIssue, issuerelay.StageApproved, 1, now)

	// Coder tasks: t1 (explicit cost 1e9, 60s), t2 (NULL cost estimated via catalog, 120s),
	// t3 (explicit cost 0 preserved, missing completed_at so excluded from avg duration).
	// t1 also has a second provider/model usage row to ensure task_count is distinct per group.
	coderTask1 := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     firstPassIssue,
		"status":       "completed",
		"started_at":   now.Add(-60 * time.Second),
		"completed_at": now,
	})
	coderTask2 := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     multiApprovedIssue,
		"status":       "completed",
		"started_at":   now.Add(-120 * time.Second),
		"completed_at": now,
	})
	coderTask3 := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   multiApprovedIssue,
		"status":     "running",
		"started_at": now.Add(-10 * time.Second),
	})
	reviewerTask := dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     firstPassIssue,
		"status":       "completed",
		"started_at":   now.Add(-40 * time.Second),
		"completed_at": now,
	})
	leadTask := dbfx.Task(t, f.leadID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     multiApprovedIssue,
		"status":       "completed",
		"started_at":   now.Add(-30 * time.Second),
		"completed_at": now,
	})
	otherTask := dbfx.Task(t, otherAgent, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     firstPassIssue,
		"status":       "completed",
		"started_at":   now.Add(-20 * time.Second),
		"completed_at": now,
	})
	secretTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     secretIssue,
		"status":       "completed",
		"started_at":   now.Add(-500 * time.Second),
		"completed_at": now,
	})

	estimatedTicks, ok := obsmetrics.EstimateCostUSDTicks("anthropic", "claude-sonnet-5", 100_000, 10_000, 0, 0)
	if !ok || estimatedTicks <= 0 {
		t.Fatalf("expected catalog estimate for anthropic/claude-sonnet-5, got (%d, %v)", estimatedTicks, ok)
	}

	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": coderTask1, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 1000, "output_tokens": 100, "cost_usd_ticks": 1_000_000_000,
	})
	// Second usage row on coderTask1 with a different provider/model.
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": coderTask1, "provider": "openai", "model": "gpt-5.4",
		"input_tokens": 1000, "output_tokens": 100, "cost_usd_ticks": 2_000_000_000,
	})
	// NULL cost row must be estimated via obsmetrics.EstimateCostUSDTicks.
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": coderTask2, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 100_000, "output_tokens": 10_000,
	})
	// Explicit 0 cost must remain 0 and not be re-estimated.
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": coderTask3, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 500_000, "output_tokens": 50_000, "cost_usd_ticks": 0,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": reviewerTask, "provider": "openai", "model": "gpt-5.4",
		"input_tokens": 2000, "output_tokens": 500, "cost_usd_ticks": 500_000_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": leadTask, "provider": "google", "model": "gemini-3-flash",
		"input_tokens": 500, "output_tokens": 50, "cost_usd_ticks": 200_000_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": otherTask, "provider": "google", "model": "gemini-3-flash",
		"input_tokens": 100, "output_tokens": 10, "cost_usd_ticks": 100_000_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": secretTask, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 1000, "output_tokens": 100, "cost_usd_ticks": 9_000_000_000,
	})

	outsiderGot := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, outsider, f.workspaceID))
	if len(outsiderGot.ModelEfficiency) != 5 {
		t.Fatalf("outsider model_efficiency len = %d (%+v), want 5", len(outsiderGot.ModelEfficiency), outsiderGot.ModelEfficiency)
	}
	wantCoderTotal := int64(1_000_000_000) + estimatedTicks
	want := []RelayModelEfficiencyRow{
		{
			Provider:           "anthropic",
			Model:              "claude-sonnet-5",
			Role:               "coder",
			TaskCount:          3,
			FirstPassRate:      0.5,
			AvgDurationSeconds: 90,
			TotalCostUSDTicks:  wantCoderTotal,
			AvgCostUSDTicks:    wantCoderTotal / 3,
		},
		{
			Provider:           "openai",
			Model:              "gpt-5.4",
			Role:               "coder",
			TaskCount:          1,
			FirstPassRate:      1,
			AvgDurationSeconds: 60,
			TotalCostUSDTicks:  2_000_000_000,
			AvgCostUSDTicks:    2_000_000_000,
		},
		{
			Provider:           "openai",
			Model:              "gpt-5.4",
			Role:               "reviewer",
			TaskCount:          1,
			FirstPassRate:      1,
			AvgDurationSeconds: 40,
			TotalCostUSDTicks:  500_000_000,
			AvgCostUSDTicks:    500_000_000,
		},
		{
			Provider:           "google",
			Model:              "gemini-3-flash",
			Role:               "lead",
			TaskCount:          1,
			FirstPassRate:      0,
			AvgDurationSeconds: 30,
			TotalCostUSDTicks:  200_000_000,
			AvgCostUSDTicks:    200_000_000,
		},
		{
			Provider:           "google",
			Model:              "gemini-3-flash",
			Role:               "other",
			TaskCount:          1,
			FirstPassRate:      1,
			AvgDurationSeconds: 20,
			TotalCostUSDTicks:  100_000_000,
			AvgCostUSDTicks:    100_000_000,
		},
	}
	for i, w := range want {
		gotRow := outsiderGot.ModelEfficiency[i]
		if gotRow.Provider != w.Provider || gotRow.Model != w.Model || gotRow.Role != w.Role ||
			gotRow.TaskCount != w.TaskCount ||
			math.Abs(gotRow.FirstPassRate-w.FirstPassRate) > 1e-6 ||
			math.Abs(gotRow.AvgDurationSeconds-w.AvgDurationSeconds) > 1e-6 ||
			gotRow.TotalCostUSDTicks != w.TotalCostUSDTicks ||
			gotRow.AvgCostUSDTicks != w.AvgCostUSDTicks {
			t.Fatalf("outsider row[%d] = %+v, want %+v", i, gotRow, w)
		}
	}

	// Project member sees the private project's task folded into anthropic/claude-sonnet-5/coder.
	memberGot := decodeWorkspaceRelayAnalytics(t, getWorkspaceRelayAnalytics(t, testUserID, f.workspaceID))
	memberCoder := memberGot.ModelEfficiency[0]
	wantMemberTotal := wantCoderTotal + 9_000_000_000
	if memberCoder.Provider != "anthropic" || memberCoder.Model != "claude-sonnet-5" || memberCoder.Role != "coder" ||
		memberCoder.TaskCount != 4 ||
		memberCoder.TotalCostUSDTicks != wantMemberTotal ||
		memberCoder.AvgCostUSDTicks != wantMemberTotal/4 {
		t.Fatalf("member coder row = %+v, want task_count=4 total=%d avg=%d", memberCoder, wantMemberTotal, wantMemberTotal/4)
	}
}

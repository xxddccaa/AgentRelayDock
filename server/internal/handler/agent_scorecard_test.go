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
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func getAgentScorecard(t *testing.T, userID, workspaceID, agentID string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/agents/"+agentID+"/scorecard", nil), userID)
	req.Header.Set("X-Workspace-ID", workspaceID)
	req = withURLParam(req, "id", agentID)
	w := httptest.NewRecorder()
	testHandler.GetAgentScorecard(w, req)
	return w
}

func decodeAgentScorecard(t *testing.T, w *httptest.ResponseRecorder) AgentScorecard {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("get agent scorecard: %d %s", w.Code, w.Body.String())
	}
	var resp AgentScorecard
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode agent scorecard: %v", err)
	}
	return resp
}

func TestGetAgentScorecardEmptyAgent(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)

	got := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.coderID))
	if got != (AgentScorecard{}) {
		t.Fatalf("empty agent scorecard = %+v, want all zeroes", got)
	}
}

func TestGetAgentScorecardAggregatesTasksUsageAndRelayRoles(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Truncate(time.Second)

	issue1 := dbfx.Issue(t, "scorecard issue 1", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	issue2 := dbfx.Issue(t, "scorecard issue 2", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	issue3 := dbfx.Issue(t, "scorecard issue 3", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	issue4 := dbfx.Issue(t, "scorecard issue 4", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})

	// Coder tasks: 2 completed (60s, 120s), 1 failed (180s), 1 cancelled (excluded from success rate & avg duration).
	completed1 := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     issue1,
		"status":       "completed",
		"started_at":   now.Add(-60 * time.Second),
		"completed_at": now,
	})
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     issue2,
		"status":       "completed",
		"started_at":   now.Add(-120 * time.Second),
		"completed_at": now,
	})
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     issue3,
		"status":       "failed",
		"started_at":   now.Add(-180 * time.Second),
		"completed_at": now,
	})
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     issue4,
		"status":       "cancelled",
		"started_at":   now.Add(-900 * time.Second),
		"completed_at": now,
	})

	// Two task_usage rows on the same task must sum usage without multiplying task counts or avg duration.
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id":           completed1,
		"provider":          "anthropic",
		"model":             "claude-a",
		"input_tokens":      1000,
		"output_tokens":     250,
		"cache_read_tokens": 400,
		"cost_usd_ticks":    5_000_000_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id":           completed1,
		"provider":          "openai",
		"model":             "codex-b",
		"input_tokens":      500,
		"output_tokens":     150,
		"cache_read_tokens": 100,
		"cost_usd_ticks":    2_500_000_000,
	})

	// Non-issue task (chat) is still included for normal workspace members.
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"status":     "completed",
	})

	// Relay runs where coder is coder, reviewer is reviewer, lead is lead:
	// - issue1: approved round 1 (first-pass)
	// - issue2: approved round 3 (2 revision rounds, 1 B1 resolved)
	// - issue3: b1_pending round 1 (1 B1 overridden — catches revision even though round is still 1!)
	// - issue4: failed round 2 (not approved, excluded from first-pass denominator & avg_approved_rounds)
	insertAnalyticsRelayRun(t, f, issue1, issuerelay.StageApproved, 1, now)
	run2 := insertAnalyticsRelayRun(t, f, issue2, issuerelay.StageApproved, 3, now)
	run3 := insertAnalyticsRelayRun(t, f, issue3, issuerelay.StageB1Pending, 1, now)
	insertAnalyticsRelayRun(t, f, issue4, issuerelay.StageFailed, 2, now)

	insertWorkspaceRelayDecision(t, f, issue2, run2, issuerelay.DecisionB1, issuerelay.StatusResolved, "resolved b1", now)
	insertWorkspaceRelayDecision(t, f, issue3, run3, issuerelay.DecisionB1, issuerelay.StatusOverridden, "overridden b1", now)
	insertWorkspaceRelayDecision(t, f, issue3, run3, issuerelay.DecisionB2, issuerelay.StatusPending, "pending b2", now)

	coderGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.coderID))
	if coderGot.TotalTasks != 5 || coderGot.CompletedTasks != 3 || coderGot.FailedTasks != 1 {
		t.Fatalf("coder task totals = %+v, want total=5 completed=3 failed=1", coderGot)
	}
	if math.Abs(coderGot.SuccessRate-0.75) > 1e-9 {
		t.Fatalf("coder success_rate = %v, want 0.75", coderGot.SuccessRate)
	}
	if math.Abs(coderGot.AvgDurationSeconds-120) > 1e-6 {
		t.Fatalf("coder avg_duration_seconds = %v, want 120", coderGot.AvgDurationSeconds)
	}
	if coderGot.TotalInputTokens != 1500 || coderGot.TotalOutputTokens != 400 ||
		coderGot.TotalCacheReadTokens != 500 || coderGot.TotalCostUsdTicks != 7_500_000_000 {
		t.Fatalf("coder usage = %+v, want 1500/400/500/7500000000", coderGot)
	}
	if coderGot.RelayCoderRuns != 4 || coderGot.RelayFirstPassRuns != 1 {
		t.Fatalf("coder relay runs = %+v, want coder_runs=4 first_pass=1", coderGot)
	}
	if math.Abs(coderGot.RelayFirstPassRate-0.5) > 1e-9 {
		t.Fatalf("coder relay_first_pass_rate = %v, want 0.5", coderGot.RelayFirstPassRate)
	}
	if math.Abs(coderGot.AvgApprovedRounds-2.0) > 1e-9 {
		t.Fatalf("coder avg_approved_rounds = %v, want 2.0", coderGot.AvgApprovedRounds)
	}

	reviewerGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.reviewerID))
	// run1: max(0,0)=0; run2: max(2,1)=2; run3: max(0,2)=2; run4: max(1,0)=1 => total 5
	if reviewerGot.RelayReviewerRuns != 4 || reviewerGot.ReviewerRevisionsCaught != 5 {
		t.Fatalf("reviewer relay = %+v, want runs=4 caught=5", reviewerGot)
	}

	leadGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.leadID))
	if leadGot.LeadB1Decisions != 2 || leadGot.LeadB1Overridden != 1 {
		t.Fatalf("lead b1 = %+v, want decisions=2 overridden=1", leadGot)
	}
}

func TestGetAgentScorecardHidesPrivateProjectsAndEnforcesPrivateAgent(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "agent-scorecard-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")
	// dbfx.Agent defaults to private; grant workspace access to the fixture's
	// coder and lead so the outsider exercises private-project filtering.
	dbfx.Exec(t, `UPDATE agent SET visibility = 'workspace', permission_mode = 'public_to' WHERE id IN ($1, $2)`, f.coderID, f.leadID)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{
		"agent_id":    f.coderID,
		"target_type": "workspace",
		"target_id":   f.workspaceID,
	})
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{
		"agent_id":    f.leadID,
		"target_type": "workspace",
		"target_id":   f.workspaceID,
	})

	privateProject := dbfx.Project(t, "secret scorecard project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   privateProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privateProject, testUserID)

	now := time.Now().UTC().Truncate(time.Second)
	secretIssue := dbfx.Issue(t, "secret scorecard issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})
	publicIssue := dbfx.Issue(t, "public scorecard issue", testutil.Cols{"workspace_id": f.workspaceID})

	secretTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     secretIssue,
		"status":       "failed",
		"started_at":   now.Add(-300 * time.Second),
		"completed_at": now,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id":           secretTask,
		"provider":          "anthropic",
		"model":             "secret-model",
		"input_tokens":      9000,
		"output_tokens":     3000,
		"cache_read_tokens": 1000,
		"cost_usd_ticks":    99_000_000_000,
	})
	publicTask := dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id":   f.runtimeID,
		"issue_id":     publicIssue,
		"status":       "completed",
		"started_at":   now.Add(-30 * time.Second),
		"completed_at": now,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id":           publicTask,
		"provider":          "anthropic",
		"model":             "public-model",
		"input_tokens":      200,
		"output_tokens":     50,
		"cache_read_tokens": 10,
		"cost_usd_ticks":    1_000_000_000,
	})

	secretRun := insertAnalyticsRelayRun(t, f, secretIssue, issuerelay.StageFailed, 4, now)
	insertAnalyticsRelayRun(t, f, publicIssue, issuerelay.StageApproved, 1, now)
	insertWorkspaceRelayDecision(t, f, secretIssue, secretRun, issuerelay.DecisionB1, issuerelay.StatusOverridden, "secret b1", now)

	outsiderGot := decodeAgentScorecard(t, getAgentScorecard(t, outsider, f.workspaceID, f.coderID))
	if outsiderGot.TotalTasks != 1 || outsiderGot.CompletedTasks != 1 || outsiderGot.FailedTasks != 0 ||
		outsiderGot.TotalInputTokens != 200 || outsiderGot.TotalCostUsdTicks != 1_000_000_000 ||
		outsiderGot.RelayCoderRuns != 1 || outsiderGot.RelayFirstPassRuns != 1 {
		t.Fatalf("outsider scorecard leaked private project data: %+v", outsiderGot)
	}
	outsiderLead := decodeAgentScorecard(t, getAgentScorecard(t, outsider, f.workspaceID, f.leadID))
	if outsiderLead.LeadB1Decisions != 0 || outsiderLead.LeadB1Overridden != 0 {
		t.Fatalf("outsider lead scorecard leaked private project decision: %+v", outsiderLead)
	}

	memberGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.coderID))
	if memberGot.TotalTasks != 2 || memberGot.FailedTasks != 1 || memberGot.RelayCoderRuns != 2 ||
		memberGot.TotalInputTokens != 9200 || memberGot.TotalCostUsdTicks != 100_000_000_000 {
		t.Fatalf("project member scorecard missing private project data: %+v", memberGot)
	}

	// Private agent gate returns 403 for an unauthorized workspace member.
	privateAgent := dbfx.Agent(t, "private scorecard agent "+uuid.NewString()[:8], f.runtimeID, testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     testUserID,
		"visibility":   "private",
	})
	if w := getAgentScorecard(t, outsider, f.workspaceID, privateAgent); w.Code != http.StatusForbidden {
		t.Fatalf("private agent scorecard for outsider = %d %s, want 403", w.Code, w.Body.String())
	}
	if w := getAgentScorecard(t, testUserID, f.workspaceID, privateAgent); w.Code != http.StatusOK {
		t.Fatalf("private agent scorecard for owner = %d %s, want 200", w.Code, w.Body.String())
	}
}

func TestGetAgentScorecardExcludesSystemDecisionsFromReviewerCaught(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Truncate(time.Second)

	envBlockedIssue := dbfx.Issue(t, "scorecard env blocked r1", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	exhaustedIssue := dbfx.Issue(t, "scorecard exhausted r1", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	reviewerIssue := dbfx.Issue(t, "scorecard real reviewer b1", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})

	envRun := insertAnalyticsRelayRun(t, f, envBlockedIssue, issuerelay.StageB1Pending, 1, now)
	exhaustedRun := insertAnalyticsRelayRun(t, f, exhaustedIssue, issuerelay.StageB2Blocked, 1, now)
	reviewerRun := insertAnalyticsRelayRun(t, f, reviewerIssue, issuerelay.StageB1Pending, 1, now)

	// System-generated decisions must not inflate reviewer_revisions_caught.
	insertWorkspaceRelayDecision(t, f, envBlockedIssue, envRun, issuerelay.DecisionB1, issuerelay.StatusPending, issuerelay.EnvBlockedTitle, now)
	insertWorkspaceRelayDecision(t, f, exhaustedIssue, exhaustedRun, issuerelay.DecisionB2, issuerelay.StatusPending, fmt.Sprintf(issuerelay.ExhaustedTitleFmt, 10), now)
	// A genuine reviewer-triggered B1 finding still counts.
	insertWorkspaceRelayDecision(t, f, reviewerIssue, reviewerRun, issuerelay.DecisionB1, issuerelay.StatusPending, "real reviewer finding", now)

	reviewerGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.reviewerID))
	if reviewerGot.RelayReviewerRuns != 3 || reviewerGot.ReviewerRevisionsCaught != 1 {
		t.Fatalf("reviewer scorecard = %+v, want runs=3 caught=1 (system decisions excluded)", reviewerGot)
	}

	// Lead still sees both B1 decisions (including the env-blocked one it must settle).
	leadGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.leadID))
	if leadGot.LeadB1Decisions != 2 {
		t.Fatalf("lead b1 decisions = %d, want 2", leadGot.LeadB1Decisions)
	}
}

func TestGetAgentScorecardEstimatesUncostedUsage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "agent-scorecard-est-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")
	dbfx.Exec(t, `UPDATE agent SET visibility = 'workspace', permission_mode = 'public_to' WHERE id = $1`, f.coderID)
	dbfx.Insert(t, "agent_invocation_target", testutil.Cols{
		"agent_id":    f.coderID,
		"target_type": "workspace",
		"target_id":   f.workspaceID,
	})

	customRuntime := dbfx.Runtime(t, "scorecard-custom-rt-"+uuid.NewString()[:8], testutil.Cols{
		"workspace_id":  f.workspaceID,
		"model_pricing": `{"gemini-helium-high":{"input":10,"output":20,"cache_read":1,"cache_write":2,"source_url":"https://example.test/pricing"}}`,
	})
	privateProject := dbfx.Project(t, "secret scorecard est project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   privateProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privateProject, testUserID)

	publicIssue := dbfx.Issue(t, "public scorecard uncosted", testutil.Cols{"workspace_id": f.workspaceID})
	secretIssue := dbfx.Issue(t, "secret scorecard uncosted", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})

	builtinTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": publicIssue, "status": "completed"})
	zeroCostTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": publicIssue, "status": "completed"})
	customTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": customRuntime, "issue_id": publicIssue, "status": "completed"})
	secretTask := dbfx.Task(t, f.coderID, testutil.Cols{"runtime_id": f.runtimeID, "issue_id": secretIssue, "status": "completed"})

	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": builtinTask, "provider": "anthropic", "model": "claude-sonnet-5",
		"input_tokens": 1000, "cost_usd_ticks": 1_000_000_000,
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
		"task_id": customTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 10_000,
	})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": secretTask, "provider": "antigravity", "model": "gemini-helium-high",
		"input_tokens": 100_000, "output_tokens": 20_000, "cache_read_tokens": 400_000, "cache_write_tokens": 50_000,
	})

	const (
		reportedTicks int64 = 1_000_000_000
		builtinTicks  int64 = 4_050_000_000
		customTicks   int64 = 12_000_000_000
	)
	outsiderGot := decodeAgentScorecard(t, getAgentScorecard(t, outsider, f.workspaceID, f.coderID))
	wantOutsider := reportedTicks + builtinTicks + customTicks
	if outsiderGot.TotalCostUsdTicks != wantOutsider {
		t.Fatalf("outsider TotalCostUsdTicks = %d, want %d (must exclude private project)", outsiderGot.TotalCostUsdTicks, wantOutsider)
	}

	memberGot := decodeAgentScorecard(t, getAgentScorecard(t, testUserID, f.workspaceID, f.coderID))
	wantMember := wantOutsider + builtinTicks
	if memberGot.TotalCostUsdTicks != wantMember {
		t.Fatalf("member TotalCostUsdTicks = %d, want %d (must include private project)", memberGot.TotalCostUsdTicks, wantMember)
	}
}

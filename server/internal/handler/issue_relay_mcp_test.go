package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/middleware"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type relayMCPTestResponse struct {
	Error  *managementRPCError `json:"error"`
	Result struct {
		Tools   []relayMCPTool `json:"tools"`
		IsError bool           `json:"isError"`
		Content []struct{ Text string }
	} `json:"result"`
}

func relayMCPTestRouter() http.Handler {
	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Post("/api/relay/mcp", testHandler.RelayMCP)
	return router
}

func relayTaskToken(t *testing.T, task db.AgentTaskQueue) string {
	t.Helper()
	token := "mat_relay_test_" + uuidToString(task.ID)
	_, err := testHandler.Queries.CreateTaskToken(context.Background(), db.CreateTaskTokenParams{
		TokenHash:   auth.HashToken(token),
		TaskID:      task.ID,
		AgentID:     task.AgentID,
		UserID:      parseUUID(testUserID),
		WorkspaceID: parseUUID(testWorkspaceID),
		ExpiresAt:   pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testHandler.Queries.DeleteTaskTokensByTask(context.Background(), task.ID) })
	return token
}

func relayMCPCall(t *testing.T, router http.Handler, token, method string, params any) relayMCPTestResponse {
	t.Helper()
	req := newRequest(http.MethodPost, "/api/relay/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": method, "params": params,
	})
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("relay MCP %s: %d %s", method, w.Code, w.Body.String())
	}
	var out relayMCPTestResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode relay MCP response: %v", err)
	}
	return out
}

func relayMCPInvokeTool(t *testing.T, router http.Handler, token, tool string, arguments map[string]any) relayMCPTestResponse {
	t.Helper()
	return relayMCPCall(t, router, token, "tools/call", map[string]any{"name": tool, "arguments": arguments})
}

func relayMCPText(response relayMCPTestResponse) string {
	if len(response.Result.Content) == 0 {
		return ""
	}
	return response.Result.Content[0].Text
}

// The task-level endpoint exposes exactly the structured submission tools and
// never the workspace management surface, which stays behind management_enabled
// on the agent.
func TestIssueRelayMCPListsOnlySubmissionTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "implemented")
	reviewerTask := f.latestTaskFor(t, f.reviewerID)

	response := relayMCPCall(t, relayMCPTestRouter(), relayTaskToken(t, reviewerTask), "tools/list", nil)
	if response.Error != nil {
		t.Fatalf("tools/list error: %+v", response.Error)
	}
	if len(response.Result.Tools) != 3 {
		t.Fatalf("got %d tools, want 3", len(response.Result.Tools))
	}
	names := map[string]bool{}
	for _, tool := range response.Result.Tools {
		names[tool.Name] = true
	}
	for _, want := range []string{issuerelay.ToolSubmitReview, issuerelay.ToolSubmitLeadDecision, issuerelay.ToolSubmitFullTest} {
		if !names[want] {
			t.Fatalf("tool list is missing %q", want)
		}
	}
	for _, management := range []string{"issue_update", "run_trigger", "agent_create"} {
		if names[management] {
			t.Fatalf("relay endpoint exposed the management tool %q", management)
		}
	}
}

// A validated review submission drives the transition even when the task's
// final text carries no protocol line, which the fallback parser cannot read.
func TestIssueRelayMCPStructuredReviewDrivesApproval(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "implemented")
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	router := relayMCPTestRouter()
	token := relayTaskToken(t, reviewerTask)

	approveWithFinding := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "APPROVE",
		"items":   []map[string]any{{"category": "A", "text": "rename the helper"}},
	})
	if !approveWithFinding.Result.IsError || !strings.Contains(relayMCPText(approveWithFinding), "cannot carry") {
		t.Fatalf("APPROVE with an A item was not rejected: %+v", approveWithFinding.Result)
	}

	wrongStage := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitLeadDecision, map[string]any{"decision": "A"})
	if !wrongStage.Result.IsError || !strings.Contains(relayMCPText(wrongStage), "b1_pending") {
		t.Fatalf("lead tool at the reviewing stage was not rejected: %+v", wrongStage.Result)
	}

	first := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "APPROVE",
		"summary": "first",
	})
	if first.Result.IsError {
		t.Fatalf("valid review submission rejected: %s", relayMCPText(first))
	}
	second := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "APPROVE",
		"summary": "second",
	})
	if second.Result.IsError {
		t.Fatalf("repeat submission rejected: %s", relayMCPText(second))
	}
	var count int
	dbfx.QueryRow(t, `SELECT count(*) FROM issue_relay_submission WHERE task_id = $1`, uuidToString(reviewerTask.ID)).Scan(&count)
	if count != 1 {
		t.Fatalf("got %d submission rows, want the repeat call to overwrite", count)
	}
	submission, err := testHandler.Queries.GetIssueRelaySubmissionByTask(context.Background(), reviewerTask.ID)
	if err != nil {
		t.Fatalf("load submission: %v", err)
	}
	var stored issuerelay.ReviewSubmission
	if err := json.Unmarshal(submission.PayloadJson, &stored); err != nil {
		t.Fatalf("decode stored submission: %v", err)
	}
	if stored.Summary != "second" {
		t.Fatalf("stored summary = %q, want the latest submission", stored.Summary)
	}

	// No VERDICT line: only the structured submission can approve this round.
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageApproved)
	}

	// A task that is not the run's active task is refused even while its token
	// is live, so an earlier stage's task cannot submit for the current one.
	coderTask := f.latestTaskFor(t, f.coderID)
	markRelayTaskRunning(t, uuidToString(coderTask.ID))
	nonActive := relayTaskToken(t, coderTask)
	stale := relayMCPInvokeTool(t, router, nonActive, issuerelay.ToolSubmitReview, map[string]any{"verdict": "APPROVE"})
	if !stale.Result.IsError || !strings.Contains(relayMCPText(stale), "not the relay's active task") {
		t.Fatalf("submission from a non-active task was not rejected: %+v", stale.Result)
	}
}

func TestIssueRelayMCPStructuredLeadDecisionDrivesTheRun(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "implemented")
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	router := relayMCPTestRouter()

	review := relayMCPInvokeTool(t, router, relayTaskToken(t, reviewerTask), issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "REVISE",
		"items": []map[string]any{{
			"category":    "B1",
			"text":        "where to cache the lookup",
			"options":     map[string]any{"a": "in memory", "b": "redis"},
			"recommended": "A",
		}},
	})
	if review.Result.IsError {
		t.Fatalf("valid B1 review rejected: %s", relayMCPText(review))
	}
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageB1Pending {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageB1Pending)
	}

	leadTask := f.latestTaskFor(t, f.leadID)
	decision := relayMCPInvokeTool(t, router, relayTaskToken(t, leadTask), issuerelay.ToolSubmitLeadDecision, map[string]any{
		"decision":  "A",
		"rationale": "the spec keeps the lookup in memory",
	})
	if decision.Result.IsError {
		t.Fatalf("valid lead decision rejected: %s", relayMCPText(decision))
	}
	completeRelayTask(t, uuidToString(leadTask.ID), "no protocol lines in this reply")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("run = %s round %d, want coding round 2", run.Stage, run.Round)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) == 0 || decisions[0].ChosenOption.String != "A" || decisions[0].Status != issuerelay.StatusResolved {
		t.Fatalf("lead decision row not settled: %+v", decisions)
	}
}

func TestIssueRelayMCPStructuredFullTestDrivesApproval(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "implemented")
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	router := relayMCPTestRouter()

	review := relayMCPInvokeTool(t, router, relayTaskToken(t, reviewerTask), issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "APPROVE",
	})
	if review.Result.IsError {
		t.Fatalf("valid review rejected: %s", relayMCPText(review))
	}
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageFullTesting)
	}

	fullTestTask := f.latestTaskFor(t, f.coderID)
	report := relayMCPInvokeTool(t, router, relayTaskToken(t, fullTestTask), issuerelay.ToolSubmitFullTest, map[string]any{
		"status":  "PASS",
		"summary": "make check is green",
	})
	if report.Result.IsError {
		t.Fatalf("valid full-test report rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(fullTestTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageApproved)
	}
}

func TestIssueRelayMCPRejectsMalformedArgumentsAndMissingToken(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "implemented")
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	router := relayMCPTestRouter()
	token := relayTaskToken(t, reviewerTask)

	unknownField := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "APPROVE",
		"comment": "not part of the schema",
	})
	if !unknownField.Result.IsError || !strings.Contains(relayMCPText(unknownField), "unknown field") {
		t.Fatalf("unknown argument was not rejected: %+v", unknownField.Result)
	}

	unknownCategory := relayMCPInvokeTool(t, router, token, issuerelay.ToolSubmitReview, map[string]any{
		"verdict": "REVISE",
		"items":   []map[string]any{{"category": "C", "text": "x"}},
	})
	if !unknownCategory.Result.IsError || !strings.Contains(relayMCPText(unknownCategory), "category must be") {
		t.Fatalf("unknown category was not rejected: %+v", unknownCategory.Result)
	}

	noToken := newRequest(http.MethodPost, "/api/relay/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	w := httptest.NewRecorder()
	testHandler.RelayMCP(w, noToken)
	if w.Code != http.StatusForbidden {
		t.Fatalf("call without a task token: %d %s", w.Code, w.Body.String())
	}
}

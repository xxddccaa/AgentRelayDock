package handler

import (
	"context"
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestRerunTaskByUserContinuity(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	for _, tc := range []struct {
		name              string
		fresh, reassigned bool
	}{
		{name: "assignee reuse"},
		{name: "assignee fresh", fresh: true},
		{name: "reassigned reuse", reassigned: true},
		{name: "reassigned fresh", fresh: true, reassigned: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fresh := tc.fresh
			agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, context.Background())
			currentAgentID := agentID
			if tc.reassigned {
				currentAgentID = createHandlerTestAgent(t, "New assignee", []byte("[]"))
			}
			issueID := dbfx.Issue(t, "rerun a displaced agent", testutil.Cols{
				"assignee_type": "agent", "assignee_id": currentAgentID,
			})
			commentID := dbfx.Comment(t, issueID, "continue this work")
			sourceID := dbfx.Task(t, agentID, testutil.Cols{
				"runtime_id": runtimeID, "issue_id": issueID, "status": "completed",
				"session_id": "source-session", "work_dir": "/tmp/source-workdir",
				"trigger_comment_id": commentID,
			})
			req := withURLParam(newRequest(http.MethodPost, "/api/tasks/"+sourceID+"/rerun", map[string]any{"fresh": fresh}), "taskId", sourceID)
			var result struct {
				ID          string `json:"id"`
				SessionMode string `json:"session_mode"`
			}
			testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(http.StatusAccepted).JSON(&result)
			// An explicit fresh rerun never attempts a resume, so it is known
			// before claim; a resumed rerun is only known once claim has run.
			if fresh != (result.SessionMode == "fresh") || (!fresh && result.SessionMode != "") {
				t.Fatalf("fresh=%v: session_mode = %q", fresh, result.SessionMode)
			}
			row, err := testHandler.Queries.GetAgentTask(t.Context(), parseUUID(result.ID))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE id = $1`, result.ID) })
			if uuidToString(row.AgentID) != agentID || uuidToString(row.RerunOfTaskID) != sourceID || uuidToString(row.TriggerCommentID) != commentID {
				t.Fatalf("rerun lost source agent, lineage, or comment: %+v", row)
			}
			if !row.ForceFreshSession || service.IsFreshRerun(row) != fresh {
				t.Fatalf("fresh=%v: unexpected stored continuity flags", fresh)
			}
			claimed := claimTaskForRuntimeGuard(t, runtimeID, daemonID)
			if fresh {
				if claimed.PriorSessionID != "" || claimed.PriorWorkDir != "" {
					t.Fatalf("fresh rerun resumed %q / %q", claimed.PriorSessionID, claimed.PriorWorkDir)
				}
			} else if claimed.PriorSessionID != "source-session" || claimed.PriorWorkDir != "/tmp/source-workdir" {
				t.Fatalf("default rerun lost continuity: %q / %q", claimed.PriorSessionID, claimed.PriorWorkDir)
			}
			// Claiming is not execution: without the daemon's receipt only an
			// explicit fresh rerun is known.
			if got := workbenchSessionMode(t, issueID, result.ID); got != modeBeforeReceipt(fresh) {
				t.Fatalf("fresh=%v: session_mode after claim = %q, want %q", fresh, got, modeBeforeReceipt(fresh))
			}
			reportContextReceipt(t, result.ID, mockReceipt(claimed.PriorSessionID != "", false)).Want(http.StatusNoContent)
			if got := workbenchSessionMode(t, issueID, result.ID); got != modeAfterClaim(fresh) {
				t.Fatalf("fresh=%v: session_mode after receipt = %q, want %q", fresh, got, modeAfterClaim(fresh))
			}
		})
	}
}

func TestRerunTaskByUserRejectsInvalidSource(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "RerunSource", []byte("[]"))
	foreignWorkspaceID := dbfx.Workspace(t, "foreign rerun workspace", "foreign-rerun-workspace")
	foreignIssueID := dbfx.Issue(t, "foreign issue", testutil.Cols{"workspace_id": foreignWorkspaceID})
	foreignAgentID := dbfx.Agent(t, "foreign agent", testRuntimeID, testutil.Cols{"workspace_id": foreignWorkspaceID})
	for _, tc := range []struct {
		name, agent string
		cols        testutil.Cols
		code        int
	}{
		{name: "issue-less", agent: agentID, cols: testutil.Cols{}, code: http.StatusBadRequest},
		{name: "foreign issue", agent: agentID, cols: testutil.Cols{"issue_id": foreignIssueID}, code: http.StatusNotFound},
		{name: "foreign task", agent: foreignAgentID, cols: testutil.Cols{"issue_id": foreignIssueID}, code: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.cols["runtime_id"] = testRuntimeID
			sourceID := dbfx.Task(t, tc.agent, tc.cols)
			req := withURLParam(newRequest(http.MethodPost, "/api/tasks/"+sourceID+"/rerun", nil), "taskId", sourceID)
			testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(tc.code)
			row, err := testHandler.Queries.GetAgentTask(t.Context(), parseUUID(sourceID))
			if err != nil || row.Status != "queued" {
				t.Fatalf("rejected source mutated: %s, %v", row.Status, err)
			}
		})
	}
}

func TestRerunTaskByUserPrivateHistoricalAgent(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agentID, ownerID, _ := privateAgentTestFixture(t)
	currentAgentID := createHandlerTestAgent(t, "Current public assignee", []byte("[]"))
	issueID := dbfx.Issue(t, "private historical run", testutil.Cols{
		"assignee_type": "agent", "assignee_id": currentAgentID,
	})
	sourceID := dbfx.Task(t, agentID, testutil.Cols{"issue_id": issueID, "runtime_id": testRuntimeID})
	for _, fresh := range []bool{false, true} {
		req := withURLParam(newRequest(http.MethodPost, "/api/tasks/"+sourceID+"/rerun", map[string]any{"fresh": fresh}), "taskId", sourceID)
		testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(http.StatusForbidden)
		if n := dbfx.Count(t, `SELECT count(*) FROM agent_task_queue WHERE issue_id = $1`, issueID); n != 1 {
			t.Fatalf("denied rerun created tasks: count=%d", n)
		}
		row, err := testHandler.Queries.GetAgentTask(t.Context(), parseUUID(sourceID))
		if err != nil || row.Status != "queued" {
			t.Fatalf("denied rerun cancelled source: %s, %v", row.Status, err)
		}
	}
	req := withURLParam(newRequestAs(ownerID, http.MethodPost, "/api/tasks/"+sourceID+"/rerun", nil), "taskId", sourceID)
	var result struct {
		ID string `json:"id"`
	}
	testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(http.StatusAccepted).JSON(&result)
	t.Cleanup(func() { testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE id = $1`, result.ID) })
}

// modeBeforeReceipt is what a rerun's session_mode must read before the daemon
// reported how it actually started.
func modeBeforeReceipt(fresh bool) string {
	if fresh {
		return "fresh"
	}
	return ""
}

// modeAfterClaim is what a rerun's session_mode must read once execution
// evidence says whether a session was actually resumed.
func modeAfterClaim(fresh bool) string {
	if fresh {
		return "fresh"
	}
	return "resumed"
}

func workbenchSessionMode(t *testing.T, issueID, taskID string) string {
	t.Helper()
	req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+issueID+"/task-runs", nil), "id", issueID)
	var tasks []AgentTaskResponse
	testutil.Call(t, testHandler.ListTasksByIssue, withChatTestWorkspaceCtx(t, req)).Want(http.StatusOK).JSON(&tasks)
	for _, task := range tasks {
		if task.ID == taskID {
			return task.SessionMode
		}
	}
	t.Fatalf("run %s missing from the issue's runs", taskID)
	return ""
}

// TestRerunTaskByUserSessionModeFromClaim covers the cases where the resume a
// rerun asked for is not the continuity it got.
func TestRerunTaskByUserSessionModeFromClaim(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	for _, tc := range []struct {
		name string
		cols testutil.Cols
		want string
	}{
		{name: "source session unresumable", cols: testutil.Cols{"failure_reason": "api_invalid_request"}, want: "fresh"},
		{name: "source still resumable", cols: testutil.Cols{}, want: "resumed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, context.Background())
			issueID := dbfx.Issue(t, "rerun continuity evidence", testutil.Cols{
				"assignee_type": "agent", "assignee_id": agentID,
			})
			cols := testutil.Cols{
				"runtime_id": runtimeID, "issue_id": issueID, "status": "completed",
				"session_id": "source-session", "work_dir": "/tmp/source-workdir",
			}
			for key, value := range tc.cols {
				cols[key] = value
			}
			sourceID := dbfx.Task(t, agentID, cols)
			req := withURLParam(newRequest(http.MethodPost, "/api/tasks/"+sourceID+"/rerun", map[string]any{"fresh": false}), "taskId", sourceID)
			var result struct {
				ID string `json:"id"`
			}
			testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(http.StatusAccepted).JSON(&result)
			t.Cleanup(func() { testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE id = $1`, result.ID) })

			claimed := claimTaskForRuntimeGuard(t, runtimeID, daemonID)
			if tc.want == "resumed" && claimed.PriorSessionID != "source-session" {
				t.Fatalf("precondition: expected the claim to resume, got %q", claimed.PriorSessionID)
			}
			if tc.want == "fresh" && claimed.PriorSessionID != "" {
				t.Fatalf("precondition: expected the claim to start fresh, got %q", claimed.PriorSessionID)
			}
			// A claim is not execution evidence; the receipt is.
			if got := workbenchSessionMode(t, issueID, result.ID); got != "" {
				t.Fatalf("session_mode before the receipt = %q, want omitted", got)
			}
			reportContextReceipt(t, result.ID, mockReceipt(claimed.PriorSessionID != "", false)).Want(http.StatusNoContent)
			if got := workbenchSessionMode(t, issueID, result.ID); got != tc.want {
				t.Fatalf("session_mode = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestTaskSessionModeFreshFallbackAfterCompletion covers a resume the provider
// abandoned mid-run: claim did resume, completion retired that session, so the
// run's continuity is a fresh fallback rather than the resume it started with.
func TestTaskSessionModeFreshFallbackAfterCompletion(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, context.Background())
	issueID := dbfx.Issue(t, "resume abandoned mid-run", testutil.Cols{
		"assignee_type": "agent", "assignee_id": agentID,
	})
	sourceID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id": runtimeID, "issue_id": issueID, "status": "completed", "session_id": "source-session",
	})
	req := withURLParam(newRequest(http.MethodPost, "/api/tasks/"+sourceID+"/rerun", map[string]any{"fresh": false}), "taskId", sourceID)
	var result struct {
		ID string `json:"id"`
	}
	testutil.Call(t, testHandler.RerunTaskByUser, withChatTestWorkspaceCtx(t, req)).Want(http.StatusAccepted).JSON(&result)
	t.Cleanup(func() { testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE id = $1`, result.ID) })

	claimed := claimTaskForRuntimeGuard(t, runtimeID, daemonID)
	if claimed.PriorSessionID != "source-session" {
		t.Fatalf("precondition: expected a resumed claim, got %q", claimed.PriorSessionID)
	}
	reportContextReceipt(t, result.ID, mockReceipt(true, false)).Want(http.StatusNoContent)
	if got := workbenchSessionMode(t, issueID, result.ID); got != "resumed" {
		t.Fatalf("session_mode before the fallback = %q, want resumed", got)
	}
	if _, err := testHandler.TaskService.StartTask(context.Background(), parseUUID(result.ID)); err != nil {
		t.Fatalf("start the rerun: %v", err)
	}
	if _, err := testHandler.TaskService.CompleteTask(context.Background(), parseUUID(result.ID), []byte(`{}`), "new-session", "", "", false, "source-session", ""); err != nil {
		t.Fatalf("complete with a retired fallback: %v", err)
	}
	if got := workbenchSessionMode(t, issueID, result.ID); got != "fresh" {
		t.Fatalf("session_mode after the fresh fallback = %q, want fresh", got)
	}
}

func mockReceipt(resumed, freshRetry bool) map[string]any {
	return map[string]any{
		"schema_version":  1,
		"runtime":         "kiro",
		"brief_delivery":  "stdin",
		"resumed_session": resumed,
		"fresh_retry":     freshRetry,
		"mcp_servers":     []string{},
		"sources":         []map[string]any{},
	}
}

// TestTaskContextReceiptSessionMode covers the execution evidence that decides
// a run's reported continuity.
func TestTaskContextReceiptSessionMode(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	for _, tc := range []struct {
		name    string
		resumed bool
		fresh   bool
		want    string
	}{
		{name: "resumed the prior session", resumed: true, want: "resumed"},
		{name: "fresh fallback without a retired session", fresh: true, want: "fresh"},
		{name: "resume gate cleared the prior session", want: "fresh"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			issueID, taskID := contextReceiptFixture(t, "session mode", tc.name)
			if got := workbenchSessionMode(t, issueID, taskID); got != "" {
				t.Fatalf("session_mode before the receipt = %q, want omitted", got)
			}
			reportContextReceipt(t, taskID, mockReceipt(tc.resumed, tc.fresh)).Want(http.StatusNoContent)
			if got := workbenchSessionMode(t, issueID, taskID); got != tc.want {
				t.Fatalf("session_mode = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestTaskContextReceiptSessionModeIsWorkspaceScoped proves the batch read only
// answers for runs in the workspace it was asked about.
func TestTaskContextReceiptSessionModeIsWorkspaceScoped(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	issueID, taskID := contextReceiptFixture(t, "session mode workspace")
	reportContextReceipt(t, taskID, mockReceipt(true, false)).Want(http.StatusNoContent)
	var got []AgentTaskResponse
	req := withURLParam(newRequest(http.MethodGet, "/api/issues/"+issueID+"/task-runs", nil), "id", issueID)
	testutil.Call(t, testHandler.ListTasksByIssue, withChatTestWorkspaceCtx(t, req)).Want(http.StatusOK).JSON(&got)
	found := false
	for _, task := range got {
		if task.ID != taskID {
			continue
		}
		found = true
		if task.SessionMode != "resumed" {
			t.Fatalf("session_mode = %q, want resumed", task.SessionMode)
		}
	}
	if !found {
		t.Fatal("fixture run missing from its issue's runs")
	}
}

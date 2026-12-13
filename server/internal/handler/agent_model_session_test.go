package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/testutil"
)

// updateAgentForTest drives the real UpdateAgent handler with id in the route.
func updateAgentForTest(t *testing.T, agentID string, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.UpdateAgent(w, withURLParam(newRequest(http.MethodPut, "/api/agents/"+agentID, body), "id", agentID))
	return w
}

// priorSessionForIssue reads the resume pointer the claim path would use.
func priorSessionForIssue(t *testing.T, agentID, issueID string) string {
	t.Helper()
	session, _ := lastIssueSession(t, agentID, issueID)
	return session
}

// aSessionProducingTask seeds a completed issue task that recorded sessionID,
// which is what the next claim would resume from.
func aSessionProducingTask(t *testing.T, agentID, issueID, sessionID string) string {
	t.Helper()
	return dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":   handlerTestRuntimeID(t),
		"issue_id":     issueID,
		"status":       "completed",
		"session_id":   sessionID,
		"work_dir":     "/tmp/model-change-workdir",
		"started_at":   testutil.Raw("now() - interval '4 minutes'"),
		"completed_at": testutil.Raw("now() - interval '3 minutes'"),
	})
}

// Changing the model must retire the sessions the old model produced. A
// session is model-scoped, so replaying it against a newly selected model is
// rejected outright and the run wedges on every retry.
func TestUpdateAgentModelChangeRetiresPriorSessions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-change-retires-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "model-change issue", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-old-model")

	if got := priorSessionForIssue(t, agentID, issueID); got != "ses-old-model" {
		t.Fatalf("precondition: prior session = %q, want ses-old-model", got)
	}

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "reviewer-model-v2"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}

	if got := priorSessionForIssue(t, agentID, issueID); got != "" {
		t.Fatalf("prior session after a model change = %q, want empty (a fresh session)", got)
	}
	var retired string
	dbfx.QueryRow(t, `SELECT COALESCE(retired_session_id, '') FROM agent_task_queue WHERE agent_id = $1`, agentID).Scan(&retired)
	if retired != "ses-old-model" {
		t.Fatalf("retired_session_id = %q, want ses-old-model", retired)
	}
}

// The same model spelled with surrounding whitespace, or a model-only edit, is
// not a change as far as the session is concerned.
func TestUpdateAgentSameModelKeepsPriorSessions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-same-keeps-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "model-same issue", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-same-model")
	dbfx.Exec(t, `UPDATE agent SET model = 'minimax-m4' WHERE id = $1`, agentID)

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "  minimax-m4  "}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if got := priorSessionForIssue(t, agentID, issueID); got != "ses-same-model" {
		t.Fatalf("prior session after a whitespace-only model edit = %q, want ses-same-model", got)
	}
}

// Editing a non-model field must leave the conversation alone: descriptions and
// instructions do not change what the transcript was written by.
func TestUpdateAgentDescriptionKeepsPriorSessions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-description-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "model-description issue", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-kept")
	dbfx.Exec(t, `UPDATE agent SET model = 'minimax-m4' WHERE id = $1`, agentID)

	if w := updateAgentForTest(t, agentID, map[string]any{"description": "a new description", "instructions": "new instructions"}); w.Code != http.StatusOK {
		t.Fatalf("update description: %d %s", w.Code, w.Body.String())
	}
	if got := priorSessionForIssue(t, agentID, issueID); got != "ses-kept" {
		t.Fatalf("prior session after a description edit = %q, want ses-kept", got)
	}
}

// Clearing the model is a binding change too: the runtime then picks its own
// default, which is not the model that wrote the stored transcript.
func TestUpdateAgentClearingModelRetiresPriorSessions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-clear-retires-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "model-clear issue", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-cleared-model")
	dbfx.Exec(t, `UPDATE agent SET model = 'minimax-m4' WHERE id = $1`, agentID)

	if w := updateAgentForTest(t, agentID, map[string]any{"model": ""}); w.Code != http.StatusOK {
		t.Fatalf("clear model: %d %s", w.Code, w.Body.String())
	}
	if got := priorSessionForIssue(t, agentID, issueID); got != "" {
		t.Fatalf("prior session after clearing the model = %q, want empty", got)
	}
}

// Triage sessions never cross into execution, so the retire sweep leaves them
// untouched rather than recording a retirement nothing consults.
func TestUpdateAgentModelChangeLeavesTriageSessionsAlone(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-triage-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "model-triage issue", testutil.Cols{"status": "in_progress"})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":   handlerTestRuntimeID(t),
		"issue_id":     issueID,
		"status":       "completed",
		"session_id":   "ses-triage",
		"context":      testutil.Raw(`'{"type":"triage"}'::jsonb`),
		"started_at":   testutil.Raw("now() - interval '4 minutes'"),
		"completed_at": testutil.Raw("now() - interval '3 minutes'"),
	})

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "other-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	var retired string
	dbfx.QueryRow(t, `SELECT COALESCE(retired_session_id, '') FROM agent_task_queue WHERE agent_id = $1`, agentID).Scan(&retired)
	if retired != "" {
		t.Fatalf("retired_session_id = %q, want empty for a triage session", retired)
	}
}

// A model edit that fails as a whole must not have retired anything: the
// session belongs to the stored binding, which did not change. A rename
// collision is the cheapest real failure that reaches this path.
func TestUpdateAgentRejectedModelEditKeepsPriorSession(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-rejected-"+uuid.NewString()[:8], nil)
	takenName := "model-taken-" + uuid.NewString()[:8]
	createHandlerTestAgent(t, takenName, nil)
	issueID := dbfx.Issue(t, "rejected edit issue", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-rejected-edit")
	dbfx.Exec(t, `UPDATE agent SET model = 'old-model' WHERE id = $1`, agentID)

	w := updateAgentForTest(t, agentID, map[string]any{"name": takenName, "model": "new-model"})
	if w.Code != http.StatusConflict {
		t.Fatalf("rename collision: %d %s, want 409", w.Code, w.Body.String())
	}
	if got := priorSessionForIssue(t, agentID, issueID); got != "ses-rejected-edit" {
		t.Fatalf("rejected edit retired the unchanged binding's session: got %q, want ses-rejected-edit", got)
	}
	var model string
	dbfx.QueryRow(t, `SELECT model FROM agent WHERE id = $1`, agentID).Scan(&model)
	if model != "old-model" {
		t.Fatalf("rejected edit changed the model to %q", model)
	}
}

// A task that is already running has recorded its session id. Switching the
// model then must retire that session too, or the next claim resumes it from
// the old model when the in-flight turn finishes.
func TestUpdateAgentModelChangeRetiresRunningSession(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "model-running-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "running session issue", testutil.Cols{"status": "in_progress"})
	taskID := aSessionProducingTask(t, agentID, issueID, "ses-running-old-model")
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'running', completed_at = NULL WHERE id = $1`, taskID)

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, taskID); retired != "ses-running-old-model" {
		t.Fatalf("running session retirement = %q, want ses-running-old-model", retired)
	}

	// The old-model turn ends after the switch; its completion must not revive
	// the retired session for the next claim.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, taskID)
	if got := priorSessionForIssue(t, agentID, issueID); got != "" {
		t.Fatalf("completed old-model task revived the retired session: got %q, want fresh", got)
	}
}

// Chat turns resume from chat_session.session_id directly, bypassing the task
// retirement filters. A model change must clear that pointer while keeping the
// transcript and work directory, and the real claim handler must then return
// no resume id.
func TestUpdateAgentModelChangeClearsChatSessionResumePointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := newRequest(http.MethodPost, "/", nil).Context()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "model change chat",
		"session_id": "ses-chat-old-model",
		"work_dir":   "/model-change-chat-workdir",
		"runtime_id": runtimeID,
	})
	dbfx.Insert(t, "chat_message", testutil.Cols{
		"chat_session_id": chatSessionID, "role": "user", "content": "continue",
	})
	historyID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "completed",
		"session_id":      "ses-chat-old-model",
		"work_dir":        "/model-change-chat-workdir",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '3 minutes'"),
	})

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, historyID); retired != "ses-chat-old-model" {
		t.Fatalf("chat task history retirement = %q, want ses-chat-old-model", retired)
	}
	var pointer, workDir string
	dbfx.QueryRow(t, `SELECT COALESCE(session_id, ''), COALESCE(work_dir, '') FROM chat_session WHERE id = $1`, chatSessionID).Scan(&pointer, &workDir)
	if pointer != "" {
		t.Fatalf("chat resume pointer = %q, want cleared", pointer)
	}
	if workDir != "/model-change-chat-workdir" {
		t.Fatalf("chat work_dir = %q, want it preserved", workDir)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM chat_message WHERE chat_session_id = $1`, chatSessionID); n != 1 {
		t.Fatalf("chat messages = %d, want the transcript preserved", n)
	}

	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/runtimes/"+runtimeID+"/claim", nil, testWorkspaceID, daemonID)
	req = testutil.WithURLParams(req, "runtimeId", runtimeID)
	var claimed struct {
		Task *claimRuntimeGuardTask `json:"task"`
	}
	testutil.Call(t, testHandler.ClaimTaskByRuntime, req).Want(http.StatusOK).JSON(&claimed)
	if claimed.Task == nil {
		t.Fatal("expected a claimed task")
	}
	if claimed.Task.PriorSessionID != "" {
		t.Fatalf("chat claim resumed the retired old-model session: PriorSessionID=%q", claimed.Task.PriorSessionID)
	}
}

// The resume queries mirror taskfailure.crossModelHistoryRe in SQL, so the two
// layers must classify the same text the same way. An ordinary request-field
// rejection keeps the session resumable; a cross-model transcript rejection
// does not.
func TestGetLastTaskSessionMatchesTheCrossModelGuard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	cases := []struct {
		name   string
		errMsg string
		want   bool
	}{
		{
			name:   "ordinary request field",
			errMsg: `400 Invalid 'file_id': 'not-a-file'. Expected an ID that begins with 'file'.`,
			want:   true,
		},
		{
			name:   "cross-model reasoning id",
			errMsg: `Bad Request: Invalid 'input[4].id': '076c8b8df9855329c3450e1e10dffc97_rs'. Expected an ID that begins with 'rs'.`,
			want:   false,
		},
		{
			name:   "cross-model thinking signature",
			errMsg: `thinking block signature is invalid; it was produced by a different model`,
			want:   false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			agentID := createHandlerTestAgent(t, "resume-guard-"+uuid.NewString()[:8], nil)
			issueID := dbfx.Issue(t, "resume guard issue", testutil.Cols{"status": "in_progress"})
			dbfx.Task(t, agentID, testutil.Cols{
				"runtime_id":     handlerTestRuntimeID(t),
				"issue_id":       issueID,
				"status":         "failed",
				"failure_reason": "agent_error.unknown",
				"error":          tc.errMsg,
				"session_id":     "ses-guarded",
				"started_at":     testutil.Raw("now() - interval '4 minutes'"),
				"completed_at":   testutil.Raw("now() - interval '3 minutes'"),
			})
			session, found := lastIssueSession(t, agentID, issueID)
			if tc.want && (!found || session != "ses-guarded") {
				t.Fatalf("resumable error was filtered out: session=%q found=%v", session, found)
			}
			if !tc.want && found {
				t.Fatalf("cross-model rejection stayed resumable: session=%q", session)
			}
		})
	}
}

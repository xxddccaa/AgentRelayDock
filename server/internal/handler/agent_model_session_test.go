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

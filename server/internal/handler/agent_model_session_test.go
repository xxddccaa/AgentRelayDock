package handler

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/multica-ai/multica/server/internal/service"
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
	if !claimed.Task.PriorSessionResumeUnavailable {
		t.Fatal("chat claim after a model change must disclose the retired-session continuity gap")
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
			name:   "nested request field",
			errMsg: `400 Invalid 'input[0].content[0].file_id': 'not-a-file'. Expected an ID that begins with 'file'.`,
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

// chatResumePointer reads the resume pointer and work directory stored on a
// chat session, which is what the claim path reads before any history filter.
func chatResumePointer(t *testing.T, chatSessionID string) (session, workDir string) {
	t.Helper()
	dbfx.QueryRow(t, `SELECT COALESCE(session_id, ''), COALESCE(work_dir, '') FROM chat_session WHERE id = $1`, chatSessionID).
		Scan(&session, &workDir)
	return session, workDir
}

func claimOneChatTask(t *testing.T, runtimeID, daemonID string) *claimRuntimeGuardTask {
	t.Helper()
	req := newDaemonTokenRequest(http.MethodPost, "/api/daemon/runtimes/"+runtimeID+"/claim", nil, testWorkspaceID, daemonID)
	req = testutil.WithURLParams(req, "runtimeId", runtimeID)
	var claimed struct {
		Task *claimRuntimeGuardTask `json:"task"`
	}
	testutil.Call(t, testHandler.ClaimTaskByRuntime, req).Want(http.StatusOK).JSON(&claimed)
	if claimed.Task == nil {
		t.Fatal("expected a claimed task")
	}
	return claimed.Task
}

// A chat task that was running when the model changed already carries a
// persisted retirement marker. Its completion callback must not write that
// dead session back into the chat pointer: the claim reads the pointer before
// any history filter, so the old-model transcript would be resumed again. The
// work directory and transcript stay; only the pointer does.
func TestUpdateAgentOldChatTaskCompletionDoesNotReviveRetirement(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "old running chat",
		"session_id": "ses-running-old-model",
		"runtime_id": runtimeID,
		"work_dir":   "/model-change-chat-workdir",
	})
	dbfx.Insert(t, "chat_message", testutil.Cols{
		"chat_session_id": chatSessionID, "role": "user", "content": "continue",
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "running",
		"session_id":      "ses-running-old-model",
		"work_dir":        "/model-change-chat-workdir",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
	})
	if w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, taskID); retired != "ses-running-old-model" {
		t.Fatalf("retirement precondition: %q", retired)
	}

	completed, err := testHandler.TaskService.CompleteTask(ctx, parseUUID(taskID),
		[]byte(`{"output":"done"}`), "ses-running-old-model", "/model-change-chat-workdir", "", false, "", "")
	if err != nil {
		t.Fatalf("complete the old-model chat task: %v", err)
	}
	if completed.RetiredSessionID.String != "ses-running-old-model" {
		t.Fatalf("persisted retirement lost: %q", completed.RetiredSessionID.String)
	}
	if pointer, workDir := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("completion revived the retired chat session: pointer=%q", pointer)
	} else if workDir != "/model-change-chat-workdir" {
		t.Fatalf("completion lost the chat work_dir: %q", workDir)
	}
	// The user turn stays, and the completion still writes its assistant
	// outcome; only the resume pointer is gone.
	if n := dbfx.Count(t, `SELECT count(*) FROM chat_message WHERE chat_session_id = $1`, chatSessionID); n != 2 {
		t.Fatalf("chat messages = %d, want the transcript preserved (user turn + assistant outcome)", n)
	}

	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id": runtimeID, "chat_session_id": chatSessionID, "priority": 1000,
	})
	if claimed := claimOneChatTask(t, runtimeID, daemonID); claimed.PriorSessionID != "" {
		t.Fatalf("claim resumed the retired chat session: PriorSessionID=%q", claimed.PriorSessionID)
	}
}

// The same suppression applies to the failure callback, which writes the chat
// pointer through its own path.
func TestUpdateAgentOldChatTaskFailureDoesNotReviveRetirement(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "old failing chat",
		"session_id": "ses-failing-old-model",
		"runtime_id": runtimeID,
		"work_dir":   "/model-change-chat-workdir",
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "running",
		"session_id":      "ses-failing-old-model",
		"work_dir":        "/model-change-chat-workdir",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
	})
	if w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	failed, err := testHandler.TaskService.FailTask(ctx, parseUUID(taskID),
		"run died", "ses-failing-old-model", "/model-change-chat-workdir", "", "", false, "", "")
	if err != nil {
		t.Fatalf("fail the old-model chat task: %v", err)
	}
	if failed.RetiredSessionID.String != "ses-failing-old-model" {
		t.Fatalf("persisted retirement lost: %q", failed.RetiredSessionID.String)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("failure revived the retired chat session: pointer=%q", pointer)
	}

	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id": runtimeID, "chat_session_id": chatSessionID, "priority": 1000,
	})
	if claimed := claimOneChatTask(t, runtimeID, daemonID); claimed.PriorSessionID != "" {
		t.Fatalf("claim resumed the retired chat session: PriorSessionID=%q", claimed.PriorSessionID)
	}
}

// A run that reports a genuinely new session still wins: only the retired id
// is kept out of the pointer.
func TestUpdateAgentOldChatTaskCompletionPromotesANewSession(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, _ := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "recovered chat",
		"session_id": "ses-running-old-model",
		"runtime_id": runtimeID,
		"work_dir":   "/model-change-chat-workdir",
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "running",
		"session_id":      "ses-running-old-model",
		"work_dir":        "/model-change-chat-workdir",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
	})
	if w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if _, err := testHandler.TaskService.CompleteTask(ctx, parseUUID(taskID),
		[]byte(`{"output":"done"}`), "ses-new-model", "/model-change-chat-workdir", "", false, "", ""); err != nil {
		t.Fatalf("complete the recovered chat task: %v", err)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "ses-new-model" {
		t.Fatalf("genuinely new session was not promoted: pointer=%q", pointer)
	}
}

// updateGateStarter pauses the first RetireAgentSessionsForModelChange
// statement inside a real transaction, so two UpdateAgent calls can be forced
// into the interleaving that used to deadlock: a runtime edit holding the
// agent row while a model-only edit took the task rows first.
type updateGateStarter struct {
	delegate txStarter
	before   bool
	pid      int
	reached  chan struct{}
	release  chan struct{}
}

func (g *updateGateStarter) Begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := g.delegate.Begin(ctx)
	if err != nil {
		return nil, err
	}
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&g.pid); err != nil {
		_ = tx.Rollback(ctx)
		return nil, err
	}
	return &updateGateTx{Tx: tx, gate: g}, nil
}

type updateGateTx struct {
	pgx.Tx
	gate *updateGateStarter
}

func (tx *updateGateTx) Exec(ctx context.Context, query string, args ...any) (pgconn.CommandTag, error) {
	if !strings.Contains(query, "-- name: RetireAgentSessionsForModelChange") {
		return tx.Tx.Exec(ctx, query, args...)
	}
	wait := func() error {
		close(tx.gate.reached)
		select {
		case <-tx.gate.release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if tx.gate.before {
		if err := wait(); err != nil {
			return pgconn.CommandTag{}, err
		}
	}
	result, err := tx.Tx.Exec(ctx, query, args...)
	if err != nil {
		return result, err
	}
	if !tx.gate.before {
		if err := wait(); err != nil {
			return pgconn.CommandTag{}, err
		}
	}
	return result, nil
}

// A runtime edit and a model-only edit on the same agent must take the agent
// row before any task row. When they reversed that order, holding one while
// waiting for the other produced SQLSTATE 40P01 and a 500. The interleaving is
// forced: the runtime edit parks inside its retirement statement with the
// agent row held, the model edit starts and blocks on that agent row, then the
// runtime edit is released.
func TestUpdateAgentModelAndRuntimeEditsShareLockOrder(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	agentID := createHandlerTestAgent(t, "lock-order-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "binding lock order", testutil.Cols{"status": "in_progress"})
	aSessionProducingTask(t, agentID, issueID, "ses-lock-order")
	targetRuntimeID := createRuntimeGuardRuntime(t, ctx, "claude")

	gate := &updateGateStarter{
		delegate: testHandler.TxStarter,
		before:   true,
		reached:  make(chan struct{}),
		release:  make(chan struct{}),
	}
	gatedHandler := *testHandler
	gatedHandler.TxStarter = gate

	type result struct {
		name string
		code int
		body string
	}
	results := make(chan result, 2)
	go func() {
		w := httptest.NewRecorder()
		body := map[string]any{"runtime_id": targetRuntimeID}
		gatedHandler.UpdateAgent(w, withURLParam(newRequest(http.MethodPut, "/api/agents/"+agentID, body), "id", agentID))
		results <- result{name: "runtime edit", code: w.Code, body: w.Body.String()}
	}()
	select {
	case <-gate.reached:
	case r := <-results:
		t.Fatalf("runtime edit did not reach retirement: %d %s", r.code, r.body)
	case <-ctx.Done():
		t.Fatal("runtime retirement gate timed out")
	}

	go func() {
		w := updateAgentForTest(t, agentID, map[string]any{"model": "new-model"})
		results <- result{name: "model edit", code: w.Code, body: w.Body.String()}
	}()
	// Wait until the model edit is actually parked on a lock the runtime
	// transaction holds, so the release below cannot race ahead of it.
	runtimePID := gate.pid
	if pid := waitForWaiterPIDBlockedBy(t, runtimePID, 5*time.Second); pid == 0 {
		t.Fatal("model edit never blocked on the runtime edit's locks")
	}
	close(gate.release)

	for i := 0; i < 2; i++ {
		select {
		case r := <-results:
			if r.code != http.StatusOK {
				t.Fatalf("%s failed: %d %s", r.name, r.code, r.body)
			}
		case <-ctx.Done():
			t.Fatal("updates did not finish after the gate released")
		}
	}
}

// A model change during a running chat turn retires that turn's session and
// clears the chat pointer. Cancelling the turn afterwards must not promote the
// dead session back onto the chat, whether the retirement marker lives on the
// cancelled row itself or on another run of the same chat.
func TestUpdateAgentModelCancelledChatTaskKeepsChatPointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("same row retirement", func(t *testing.T) {
		agentID, runtimeID, _ := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "retired cancelled chat",
			"session_id": "ses-healthy",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/retired-cancel",
		})
		taskID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "running",
			"session_id":         "ses-retired",
			"retired_session_id": "ses-retired",
			"work_dir":           "/tmp/retired-cancel",
			"started_at":         testutil.Raw("now()"),
		})
		if _, err := testHandler.TaskService.CancelTaskWithResult(ctx, parseUUID(taskID),
			service.CancelTaskOptions{ClientSupportsDraftRestore: true}); err != nil {
			t.Fatalf("cancel retired chat task: %v", err)
		}
		if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "ses-healthy" {
			t.Fatalf("cancel promoted retired session: pointer=%q, want ses-healthy", pointer)
		}
	})

	t.Run("retired by another row", func(t *testing.T) {
		agentID, runtimeID, _ := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "retired by sibling",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/retired-sibling",
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"retired_session_id": "ses-retired-by-sibling",
			"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
		})
		taskID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "running",
			"session_id":      "ses-retired-by-sibling",
			"work_dir":        "/tmp/retired-sibling",
			"started_at":      testutil.Raw("now()"),
		})
		if _, err := testHandler.TaskService.CancelTaskWithResult(ctx, parseUUID(taskID),
			service.CancelTaskOptions{ClientSupportsDraftRestore: true}); err != nil {
			t.Fatalf("cancel sibling-retired chat task: %v", err)
		}
		if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
			t.Fatalf("cancel wrote back sibling-retired session: pointer=%q, want empty", pointer)
		}
	})
}

// A late pin landing on an already-cancelled chat row must not publish a
// session the chat already retired, either on that row or on a sibling row.
func TestUpdateAgentModelLateCancelledPinKeepsChatPointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("same row retirement", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "late pin retired row",
			"session_id": "ses-healthy",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/late-pin-retired",
		})
		taskID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "cancelled",
			"retired_session_id": "ses-late-retired",
			"started_at":         testutil.Raw("now()"),
			"completed_at":       testutil.Raw("now()"),
		})
		pinTaskSessionViaAPI(t, taskID, daemonID, "ses-late-retired", "/tmp/late-pin-retired")
		if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "ses-healthy" {
			t.Fatalf("late pin promoted retired session: pointer=%q, want ses-healthy", pointer)
		}
	})

	t.Run("retired by another row", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "late pin sibling retired",
			"session_id": "ses-healthy",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/late-pin-sibling",
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"retired_session_id": "ses-late-sibling",
			"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
		})
		taskID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "cancelled",
			"started_at":      testutil.Raw("now()"),
			"completed_at":    testutil.Raw("now()"),
		})
		pinTaskSessionViaAPI(t, taskID, daemonID, "ses-late-sibling", "/tmp/late-pin-sibling")
		if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "ses-healthy" {
			t.Fatalf("late pin advertised sibling-retired session: pointer=%q, want ses-healthy", pointer)
		}
	})
}

// On the same binding, a cancel-ack retires session A and clears its chat
// pointer while the daemon's asynchronous pin for a healthy cold-start session
// B is still in flight. A's scalar marker must reject only A: B fills the empty
// cancelled slot, is not directly promoted onto the chat pointer, and remains
// resumable through task-history fallback on the next claim.
func TestUpdateAgentModelSameBindingAckAllowsHealthyLatePin(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "healthy late pin chat",
		"session_id": "ses-ack-retired",
		"runtime_id": runtimeID,
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "cancelled",
		"work_dir":        "/tmp/healthy-late-pin",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '3 minutes'"),
	})

	ackCancelled(t, taskID, map[string]any{"retired_session_id": "ses-ack-retired"})
	if retired := retiredSessionOf(t, taskID); retired != "ses-ack-retired" {
		t.Fatalf("ack retirement marker = %q, want ses-ack-retired", retired)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("ack kept retired chat pointer %q, want cleared", pointer)
	}

	pinTaskSessionViaAPI(t, taskID, daemonID, "ses-healthy-cold-start", "/tmp/healthy-late-pin")
	if got := taskSessionOf(t, taskID); got != "ses-healthy-cold-start" {
		t.Fatalf("late pin session = %q, want ses-healthy-cold-start", got)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("late pin promoted cold-start session: pointer=%q, want empty", pointer)
	}

	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	claimed := claimOneChatTask(t, runtimeID, daemonID)
	if claimed.PriorSessionID != "ses-healthy-cold-start" {
		t.Fatalf("claim after late pin PriorSessionID=%q, want ses-healthy-cold-start", claimed.PriorSessionID)
	}
	if claimed.PriorWorkDir != "/tmp/healthy-late-pin" {
		t.Fatalf("claim after late pin PriorWorkDir=%q, want /tmp/healthy-late-pin", claimed.PriorWorkDir)
	}
	if claimed.PriorSessionResumeUnavailable {
		t.Fatal("a healthy session recorded on the same cancelled row must not trigger a retirement gap")
	}
}

// The direct chat claim reads chat_session.session_id before consulting any
// task history, so a retired pointer must be skipped there or the next turn
// resumes the transcript the model switch removed.
func TestUpdateAgentModelDirectChatClaimSkipsRetiredSessionPointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "retired chat pointer",
		"session_id": "ses-retired-pointer",
		"runtime_id": runtimeID,
	})
	// A healthy older session on the same runtime proves the fallback cannot
	// replace the retired pointer with another history entry.
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "completed",
		"session_id":      "ses-healthy-older",
		"work_dir":        "/tmp/healthy-history-workdir",
		"started_at":      testutil.Raw("now() - interval '6 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '5 minutes'"),
	})
	// An ordinary retirement marker must block fallback by itself; no overflow
	// failure is present to filter older history independently.
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":         runtimeID,
		"chat_session_id":    chatSessionID,
		"status":             "completed",
		"session_id":         "ses-retired-pointer",
		"retired_session_id": "ses-retired-pointer",
		"work_dir":           "/tmp/retired-chat-pointer",
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	claimed := claimOneChatTask(t, runtimeID, daemonID)
	if claimed.PriorSessionID != "" {
		t.Fatalf("claim resumed settled session via fallback: PriorSessionID=%q", claimed.PriorSessionID)
	}
	if claimed.PriorWorkDir != "/tmp/healthy-history-workdir" {
		t.Fatalf("claim lost work_dir fallback: PriorWorkDir=%q, want /tmp/healthy-history-workdir", claimed.PriorWorkDir)
	}
	if !claimed.PriorSessionResumeUnavailable {
		t.Fatal("a retired pointer newer than the healthy fallback must disclose the continuity gap")
	}
}

// Triage rows never mark execution sessions, so a triage retirement must not
// suppress the chat's own resume pointer.
func TestUpdateAgentModelDirectChatClaimIgnoresTriageRetirement(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "triage retired pointer",
		"session_id": "ses-triage-retired",
		"runtime_id": runtimeID,
		"work_dir":   "/tmp/triage-retired",
	})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":         runtimeID,
		"chat_session_id":    chatSessionID,
		"status":             "completed",
		"session_id":         "ses-triage-retired",
		"retired_session_id": "ses-triage-retired",
		"context":            testutil.Raw(`'{"type":"triage"}'::jsonb`),
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	if claimed := claimOneChatTask(t, runtimeID, daemonID); claimed.PriorSessionID != "ses-triage-retired" {
		t.Fatalf("triage retirement suppressed the chat pointer: PriorSessionID=%q", claimed.PriorSessionID)
	} else if claimed.PriorSessionResumeUnavailable {
		t.Fatal("triage retirement must not trigger a chat continuity notice")
	}
}

// Complete and fail callbacks must preserve an existing retirement marker and
// keep every different callback report in the context ledger. A model change
// during the run records the first marker, and the terminal report must leave
// both the stored and newly reported sessions unresumable.
func TestUpdateAgentModelCallbacksKeepStoredRetirement(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	const (
		storedRetired   = "ses-callback-stored"
		ledgerRetired   = "ses-callback-ledger"
		reportedRetired = "ses-callback-reported"
		healthySession  = "ses-callback-healthy"
	)
	cases := []struct {
		name       string
		existing   string
		hasLedger  bool
		reported   string
		wantScalar string
		wantLedger []string
	}{
		{
			name:       "keeps stored marker and appends reported marker",
			existing:   storedRetired,
			reported:   reportedRetired,
			wantScalar: storedRetired,
			wantLedger: []string{reportedRetired},
		},
		{
			name:       "appends reported marker beside stored scalar and ledger",
			existing:   storedRetired,
			hasLedger:  true,
			reported:   reportedRetired,
			wantScalar: storedRetired,
			wantLedger: []string{ledgerRetired, reportedRetired},
		},
		{
			name:       "dedupes reported marker already in ledger",
			existing:   storedRetired,
			hasLedger:  true,
			reported:   ledgerRetired,
			wantScalar: storedRetired,
			wantLedger: []string{ledgerRetired},
		},
		{
			name:       "dedupes reported marker equal to stored scalar",
			existing:   storedRetired,
			hasLedger:  true,
			reported:   storedRetired,
			wantScalar: storedRetired,
			wantLedger: []string{ledgerRetired},
		},
		{
			name:       "records callback marker when none stored",
			reported:   reportedRetired,
			wantScalar: reportedRetired,
			wantLedger: []string{},
		},
	}
	for _, callback := range []string{"complete", "fail"} {
		for _, tc := range cases {
			t.Run(callback+"/"+tc.name, func(t *testing.T) {
				agentID := createHandlerTestAgent(t, "callback-retire-"+uuid.NewString()[:8], nil)
				runtimeID := handlerTestRuntimeID(t)
				issueID := dbfx.Issue(t, "callback retire issue", testutil.Cols{"status": "in_progress"})
				candidates := append([]string{tc.wantScalar}, tc.wantLedger...)
				for _, sessionID := range candidates {
					dbfx.Task(t, agentID, testutil.Cols{
						"runtime_id":   runtimeID,
						"issue_id":     issueID,
						"status":       "completed",
						"session_id":   sessionID,
						"work_dir":     "/tmp/callback-retire-candidate",
						"started_at":   testutil.Raw("now() - interval '3 minutes'"),
						"completed_at": testutil.Raw("now() - interval '2 minutes'"),
					})
				}
				dbfx.Task(t, agentID, testutil.Cols{
					"runtime_id":   runtimeID,
					"issue_id":     issueID,
					"status":       "completed",
					"session_id":   healthySession,
					"work_dir":     "/tmp/callback-retire-healthy",
					"started_at":   testutil.Raw("now() - interval '11 minutes'"),
					"completed_at": testutil.Raw("now() - interval '10 minutes'"),
				})
				cols := testutil.Cols{
					"runtime_id": runtimeID,
					"issue_id":   issueID,
					"status":     "running",
					"session_id": tc.reported,
					"started_at": testutil.Raw("now()"),
				}
				if tc.existing != "" {
					cols["retired_session_id"] = tc.existing
				}
				if tc.hasLedger {
					cols["context"] = testutil.Raw(`'{"retired_session_ids":["ses-callback-ledger"]}'::jsonb`)
				}
				taskID := dbfx.Task(t, agentID, cols)
				var gotRetired string
				if callback == "complete" {
					completed, err := testHandler.TaskService.CompleteTask(ctx, parseUUID(taskID),
						[]byte(`{"output":"done"}`), tc.reported, "/tmp/callback-retire", "", false, tc.reported, "")
					if err != nil {
						t.Fatalf("complete task: %v", err)
					}
					gotRetired = completed.RetiredSessionID.String
				} else {
					failed, err := testHandler.TaskService.FailTask(ctx, parseUUID(taskID),
						"run died", tc.reported, "/tmp/callback-retire", "", "", false, tc.reported, "")
					if err != nil {
						t.Fatalf("fail task: %v", err)
					}
					gotRetired = failed.RetiredSessionID.String
				}
				if gotRetired != tc.wantScalar {
					t.Fatalf("%s returned retired_session_id=%q, want %q", callback, gotRetired, tc.wantScalar)
				}
				var stored string
				dbfx.QueryRow(t, `SELECT COALESCE(retired_session_id, '') FROM agent_task_queue WHERE id = $1`, taskID).Scan(&stored)
				if stored != tc.wantScalar {
					t.Fatalf("%s stored retired_session_id=%q, want %q", callback, stored, tc.wantScalar)
				}
				if ledger := retiredSessionLedgerOf(t, taskID); !slices.Equal(ledger, tc.wantLedger) {
					t.Fatalf("%s retired ledger = %v, want %v", callback, ledger, tc.wantLedger)
				}
				if got := priorSessionForIssue(t, agentID, issueID); got != healthySession {
					t.Fatalf("%s left a retired session resumable: %q (want healthy %q; stored=%q ledger=%v)", callback, got, healthySession, tc.wantScalar, tc.wantLedger)
				}
			})
		}
	}
}

// A running task may already have retired A and a live session B when a model
// switch also retires B into the ledger and clears the chat pointer. A late
// complete or fail callback reporting B must keep work_dir updated without
// promoting B back onto chat_session.session_id.
func TestUpdateAgentModelCallbacksKeepLedgerRetirementOutOfChatPointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	for _, callback := range []string{"complete", "fail"} {
		t.Run(callback, func(t *testing.T) {
			agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
			dbfx.Exec(t, `UPDATE agent SET model = 'model-a' WHERE id = $1`, agentID)
			chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
				"title":      "ledger callback chat",
				"session_id": "ses-ledger-b",
				"runtime_id": runtimeID,
				"work_dir":   "/tmp/ledger-b-before",
			})
			taskID := dbfx.Task(t, agentID, testutil.Cols{
				"runtime_id":         runtimeID,
				"chat_session_id":    chatSessionID,
				"status":             "running",
				"session_id":         "ses-ledger-b",
				"retired_session_id": "ses-ledger-a",
				"work_dir":           "/tmp/ledger-b-before",
				"started_at":         testutil.Raw("now() - interval '4 minutes'"),
			})
			if w := updateAgentForTest(t, agentID, map[string]any{"model": "model-b"}); w.Code != http.StatusOK {
				t.Fatalf("update model: %d %s", w.Code, w.Body.String())
			}
			if retired := retiredSessionOf(t, taskID); retired != "ses-ledger-a" {
				t.Fatalf("retirement marker after model switch = %q, want ses-ledger-a", retired)
			}
			if ledger := retiredSessionLedgerOf(t, taskID); len(ledger) != 1 || ledger[0] != "ses-ledger-b" {
				t.Fatalf("retired ledger after model switch = %v, want [ses-ledger-b]", ledger)
			}
			if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
				t.Fatalf("precondition: model switch kept chat pointer %q", pointer)
			}

			afterWorkDir := "/tmp/ledger-b-after-" + callback
			if callback == "complete" {
				completed, err := testHandler.TaskService.CompleteTask(ctx, parseUUID(taskID),
					[]byte(`{"output":"done"}`), "ses-ledger-b", afterWorkDir, "", false, "", "")
				if err != nil {
					t.Fatalf("complete ledger-retired task: %v", err)
				}
				if completed.RetiredSessionID.String != "ses-ledger-a" {
					t.Fatalf("completion replaced scalar marker: %q", completed.RetiredSessionID.String)
				}
			} else {
				failed, err := testHandler.TaskService.FailTask(ctx, parseUUID(taskID),
					"run died", "ses-ledger-b", afterWorkDir, "", "", false, "", "")
				if err != nil {
					t.Fatalf("fail ledger-retired task: %v", err)
				}
				if failed.RetiredSessionID.String != "ses-ledger-a" {
					t.Fatalf("failure replaced scalar marker: %q", failed.RetiredSessionID.String)
				}
			}
			if pointer, workDir := chatResumePointer(t, chatSessionID); pointer != "" {
				t.Fatalf("%s re-promoted ledger-retired session: pointer=%q", callback, pointer)
			} else if workDir != afterWorkDir {
				t.Fatalf("%s lost chat work_dir: %q, want %q", callback, workDir, afterWorkDir)
			}

			dbfx.Task(t, agentID, testutil.Cols{
				"runtime_id":      runtimeID,
				"chat_session_id": chatSessionID,
				"priority":        1000,
			})
			claimed := claimOneChatTask(t, runtimeID, daemonID)
			if claimed.PriorSessionID != "" {
				t.Fatalf("%s let claim resume ledger-retired session: PriorSessionID=%q", callback, claimed.PriorSessionID)
			}
			if claimed.PriorWorkDir != afterWorkDir {
				t.Fatalf("%s claim PriorWorkDir=%q, want %q", callback, claimed.PriorWorkDir, afterWorkDir)
			}
		})
	}
}

// Two concurrent edits used to let an explicit write of the old model land on
// top of a just-committed A -> B switch without retiring sessions: the second
// request had compared against its pre-lock snapshot. It must now see the
// locked row, refuse to skip retirement without the chat locks, and retire the
// B sessions once the caller retries.
func TestUpdateAgentModelConcurrentRevertRetiresSessions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	agentID := createHandlerTestAgent(t, "model-concurrent-revert-"+uuid.NewString()[:8], nil)
	dbfx.Exec(t, `UPDATE agent SET model = 'model-a' WHERE id = $1`, agentID)
	issueID := dbfx.Issue(t, "concurrent revert issue", testutil.Cols{"status": "in_progress"})
	oldIssueTaskID := aSessionProducingTask(t, agentID, issueID, "ses-model-a")
	runtimeID := handlerTestRuntimeID(t)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "concurrent revert chat",
		"session_id": "ses-model-a-chat",
		"runtime_id": runtimeID,
		"work_dir":   "/tmp/concurrent-revert",
	})
	oldChatTaskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "completed",
		"session_id":      "ses-model-a-chat",
		"work_dir":        "/tmp/concurrent-revert",
		"started_at":      testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '3 minutes'"),
	})

	gate := &updateGateStarter{
		delegate: testHandler.TxStarter,
		before:   true,
		reached:  make(chan struct{}),
		release:  make(chan struct{}),
	}
	gatedHandler := *testHandler
	gatedHandler.TxStarter = gate

	type result struct {
		name string
		code int
		body string
	}
	results := make(chan result, 2)
	go func() {
		w := httptest.NewRecorder()
		body := map[string]any{"model": "model-b"}
		gatedHandler.UpdateAgent(w, withURLParam(newRequest(http.MethodPut, "/api/agents/"+agentID, body), "id", agentID))
		results <- result{name: "A->B", code: w.Code, body: w.Body.String()}
	}()
	select {
	case <-gate.reached:
	case r := <-results:
		t.Fatalf("A->B edit did not reach retirement: %d %s", r.code, r.body)
	case <-ctx.Done():
		t.Fatal("timed out waiting for A->B edit to reach retirement")
	}

	go func() {
		w := updateAgentForTest(t, agentID, map[string]any{"model": "model-a"})
		results <- result{name: "explicit A", code: w.Code, body: w.Body.String()}
	}()
	if pid := waitForWaiterPIDBlockedBy(t, gate.pid, 5*time.Second); pid == 0 {
		t.Fatal("explicit A edit never blocked behind the in-flight A->B model change")
	}
	close(gate.release)

	got := make(map[string]result, 2)
	for i := 0; i < 2; i++ {
		select {
		case r := <-results:
			got[r.name] = r
		case <-ctx.Done():
			t.Fatal("updates did not finish after releasing the gate")
		}
	}
	if got["A->B"].code != http.StatusOK {
		t.Fatalf("A->B edit failed: %d %s", got["A->B"].code, got["A->B"].body)
	}
	if got["explicit A"].code != http.StatusConflict {
		t.Fatalf("stale explicit A edit = %d %s, want 409 Conflict so the caller retries", got["explicit A"].code, got["explicit A"].body)
	}
	var model string
	dbfx.QueryRow(t, `SELECT COALESCE(model, '') FROM agent WHERE id = $1`, agentID).Scan(&model)
	if model != "model-b" {
		t.Fatalf("model after stale explicit A edit = %q, want committed model-b", model)
	}
	if retired := retiredSessionOf(t, oldIssueTaskID); retired != "ses-model-a" {
		t.Fatalf("old issue session retirement = %q, want ses-model-a", retired)
	}
	if retired := retiredSessionOf(t, oldChatTaskID); retired != "ses-model-a-chat" {
		t.Fatalf("old chat session retirement = %q, want ses-model-a-chat", retired)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("A->B edit kept chat pointer %q, want cleared", pointer)
	}

	// A retry now sees model B committed and is a real model change back to A:
	// the B session and chat pointer must be retired with it.
	bTaskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "completed",
		"session_id":      "ses-model-b",
		"work_dir":        "/tmp/concurrent-revert",
		"started_at":      testutil.Raw("now() - interval '2 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '1 minute'"),
	})
	dbfx.Exec(t, `UPDATE chat_session SET session_id = 'ses-model-b', runtime_id = $2, work_dir = '/tmp/concurrent-revert' WHERE id = $1`, chatSessionID, runtimeID)
	if w := updateAgentForTest(t, agentID, map[string]any{"model": "model-a"}); w.Code != http.StatusOK {
		t.Fatalf("retried explicit A edit: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, bTaskID); retired != "ses-model-b" {
		t.Fatalf("B session retirement = %q, want ses-model-b", retired)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("retried explicit A edit kept B chat pointer %q, want cleared", pointer)
	}
	dbfx.QueryRow(t, `SELECT COALESCE(model, '') FROM agent WHERE id = $1`, agentID).Scan(&model)
	if model != "model-a" {
		t.Fatalf("model after retried explicit A edit = %q, want model-a", model)
	}
}

func taskSessionOf(t *testing.T, taskID string) string {
	t.Helper()
	var session string
	dbfx.QueryRow(t, `SELECT COALESCE(session_id, '') FROM agent_task_queue WHERE id = $1`, taskID).Scan(&session)
	return session
}

func retiredSessionLedgerOf(t *testing.T, taskID string) []string {
	t.Helper()
	var ids []string
	dbfx.QueryRow(t, `
		SELECT COALESCE(array_agg(e.session_id ORDER BY e.session_id), '{}')
		FROM agent_task_queue r,
		     jsonb_array_elements_text(
		         CASE WHEN jsonb_typeof(r.context->'retired_session_ids') = 'array'
		              THEN r.context->'retired_session_ids'
		              ELSE '[]'::jsonb
		         END
		     ) AS e(session_id)
		WHERE r.id = $1
	`, taskID).Scan(&ids)
	return ids
}

// A cancelled row carrying retirement marker A and cold-start session B must
// keep A and durably record B as retired. Otherwise a late pin can refill the
// cleared session slot with B, and history fallback resumes that old-model
// transcript on the next claim.
func TestUpdateAgentModelConflictRowRetiresColdStartSessionOnClaim(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	dbfx.Exec(t, `UPDATE agent SET model = 'model-a' WHERE id = $1`, agentID)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "late pin conflict chat",
		"runtime_id": runtimeID,
		"work_dir":   "/tmp/late-pin-conflict",
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":         runtimeID,
		"chat_session_id":    chatSessionID,
		"status":             "cancelled",
		"session_id":         "ses-conflict-b",
		"retired_session_id": "ses-conflict-a",
		"work_dir":           "/tmp/late-pin-conflict",
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})

	if w := updateAgentForTest(t, agentID, map[string]any{"model": "model-b"}); w.Code != http.StatusOK {
		t.Fatalf("update model: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, taskID); retired != "ses-conflict-a" {
		t.Fatalf("retirement marker = %q, want preserved ses-conflict-a", retired)
	}
	if got := taskSessionOf(t, taskID); got != "" {
		t.Fatalf("cold-start session after model change = %q, want cleared", got)
	}
	if ledger := retiredSessionLedgerOf(t, taskID); len(ledger) != 1 || ledger[0] != "ses-conflict-b" {
		t.Fatalf("retired session ledger = %v, want [ses-conflict-b]", ledger)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("model change kept chat pointer %q, want cleared", pointer)
	}

	// The cleared cancelled row still satisfies the late-pin status guard, but
	// pinning the retired session must not write B back or promote it.
	pinTaskSessionViaAPI(t, taskID, daemonID, "ses-conflict-b", "/tmp/late-pin-conflict")
	if got := taskSessionOf(t, taskID); got != "" {
		t.Fatalf("late pin restored retired session %q", got)
	}
	if pointer, _ := chatResumePointer(t, chatSessionID); pointer != "" {
		t.Fatalf("late pin promoted retired chat pointer %q", pointer)
	}

	// A straggler write from an older server version could still put B into
	// session_id; the ledger must keep history fallback from selecting it.
	dbfx.Exec(t, `UPDATE agent_task_queue SET session_id = 'ses-conflict-b' WHERE id = $1`, taskID)
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	claimed := claimOneChatTask(t, runtimeID, daemonID)
	if claimed.PriorSessionID != "" {
		t.Fatalf("claim resumed retired cold-start session: PriorSessionID=%q", claimed.PriorSessionID)
	}
	if claimed.PriorWorkDir != "/tmp/late-pin-conflict" {
		t.Fatalf("claim lost work_dir fallback: PriorWorkDir=%q", claimed.PriorWorkDir)
	}
}

// A runtime-only switch preserves the chat resume pointer. Moving back to the
// original runtime must not let that pointer resume a session the switch
// durably retired into the row's ledger.
func TestUpdateAgentModelRuntimeRoundTripSkipsRetiredChatPointer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	otherRuntimeID := createRuntimeGuardRuntime(t, ctx, "opencode")

	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
		"title":      "runtime round-trip chat",
		"session_id": "ses-roundtrip-b",
		"runtime_id": runtimeID,
		"work_dir":   "/tmp/runtime-roundtrip",
	})
	taskID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":         runtimeID,
		"chat_session_id":    chatSessionID,
		"status":             "completed",
		"session_id":         "ses-roundtrip-b",
		"retired_session_id": "ses-roundtrip-a",
		"work_dir":           "/tmp/runtime-roundtrip",
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})
	chatPointerAndRuntime := func() (session, runtime string) {
		t.Helper()
		dbfx.QueryRow(t, `
			SELECT COALESCE(session_id, ''), COALESCE(runtime_id::text, '') FROM chat_session WHERE id = $1
		`, chatSessionID).Scan(&session, &runtime)
		return session, runtime
	}

	if w := updateAgentForTest(t, agentID, map[string]any{"runtime_id": otherRuntimeID}); w.Code != http.StatusOK {
		t.Fatalf("switch runtime away: %d %s", w.Code, w.Body.String())
	}
	if retired := retiredSessionOf(t, taskID); retired != "ses-roundtrip-a" {
		t.Fatalf("retirement marker after switching away = %q, want ses-roundtrip-a", retired)
	}
	if got := taskSessionOf(t, taskID); got != "" {
		t.Fatalf("session after switching away = %q, want cleared", got)
	}
	if ledger := retiredSessionLedgerOf(t, taskID); len(ledger) != 1 || ledger[0] != "ses-roundtrip-b" {
		t.Fatalf("retired session ledger after switching away = %v, want [ses-roundtrip-b]", ledger)
	}
	if session, runtime := chatPointerAndRuntime(); session != "ses-roundtrip-b" || runtime != runtimeID {
		t.Fatalf("chat pointer after switching away = (session=%q, runtime=%q), want preserved (ses-roundtrip-b, %q)", session, runtime, runtimeID)
	}

	if w := updateAgentForTest(t, agentID, map[string]any{"runtime_id": runtimeID}); w.Code != http.StatusOK {
		t.Fatalf("switch runtime back: %d %s", w.Code, w.Body.String())
	}
	var agentRuntimeID string
	dbfx.QueryRow(t, `SELECT COALESCE(runtime_id::text, '') FROM agent WHERE id = $1`, agentID).Scan(&agentRuntimeID)
	if agentRuntimeID != runtimeID {
		t.Fatalf("agent runtime after round trip = %q, want %q", agentRuntimeID, runtimeID)
	}
	if session, runtime := chatPointerAndRuntime(); session != "ses-roundtrip-b" || runtime != runtimeID {
		t.Fatalf("chat pointer after round trip = (session=%q, runtime=%q), want preserved (ses-roundtrip-b, %q)", session, runtime, runtimeID)
	}
	if ledger := retiredSessionLedgerOf(t, taskID); len(ledger) != 1 || ledger[0] != "ses-roundtrip-b" {
		t.Fatalf("retired session ledger after round trip = %v, want [ses-roundtrip-b]", ledger)
	}

	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	claimed := claimOneChatTask(t, runtimeID, daemonID)
	if claimed.PriorSessionID != "" {
		t.Fatalf("claim after runtime round trip resumed retired session: PriorSessionID=%q", claimed.PriorSessionID)
	}
	if claimed.PriorWorkDir != "/tmp/runtime-roundtrip" {
		t.Fatalf("claim after runtime round trip lost work_dir: PriorWorkDir=%q", claimed.PriorWorkDir)
	}
}

// The retired_session_ids ledger in task context must keep a cold-start
// session out of issue history even when a row still carries its session_id.
func TestGetLastTaskSessionExcludesContextRetiredSession(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	agentID := createHandlerTestAgent(t, "ledger-history-"+uuid.NewString()[:8], nil)
	issueID := dbfx.Issue(t, "ledger history issue", testutil.Cols{"status": "in_progress"})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":   handlerTestRuntimeID(t),
		"issue_id":     issueID,
		"status":       "completed",
		"session_id":   "ses-ledger-healthy",
		"work_dir":     "/tmp/ledger-healthy",
		"started_at":   testutil.Raw("now() - interval '6 minutes'"),
		"completed_at": testutil.Raw("now() - interval '5 minutes'"),
	})
	dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":         handlerTestRuntimeID(t),
		"issue_id":           issueID,
		"status":             "completed",
		"session_id":         "ses-ledger-b",
		"retired_session_id": "ses-ledger-a",
		"context":            testutil.Raw(`'{"retired_session_ids":["ses-ledger-b"]}'::jsonb`),
		"work_dir":           "/tmp/ledger-b",
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})

	if got := priorSessionForIssue(t, agentID, issueID); got != "ses-ledger-healthy" {
		t.Fatalf("prior session = %q, want older healthy ses-ledger-healthy (ledger must exclude ses-ledger-b)", got)
	}
}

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
	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func dualReviewReq(userID, workspaceID, issueID string, body any) *http.Request {
	var req *http.Request
	if userID == "" {
		req = newRequest(http.MethodPost, "/api/issues/"+issueID+"/relay/dual-review", body)
	} else {
		req = newRequestAsUser(userID, http.MethodPost, "/api/issues/"+issueID+"/relay/dual-review", body)
	}
	if workspaceID != "" {
		req.Header.Set("X-Workspace-ID", workspaceID)
	}
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", issueID)
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
}

func TestIssueRelayDualReviewDispatchesFreshTaskWithoutTouchingStateMachine(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "go test ./...")

	runBefore := f.run(t)
	secondaryID := dbfx.Agent(t, "dual review secondary "+uuid.NewString()[:8], f.runtimeID)
	focusNote := "Focus on auth boundary and error handling."

	w := httptest.NewRecorder()
	testHandler.DispatchIssueRelayDualReview(w, dualReviewReq("", testWorkspaceID, f.issueID, map[string]any{
		"secondary_reviewer_agent_id": secondaryID,
		"note":                        focusNote,
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("dispatch dual review: %d %s", w.Code, w.Body.String())
	}
	var resp DispatchIssueRelayDualReviewResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.TaskID == "" || resp.IssueID != f.issueID || resp.SecondaryReviewerAgentID != secondaryID || resp.PrimaryReviewerAgentID != f.reviewerID {
		t.Fatalf("unexpected response: %+v", resp)
	}

	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(resp.TaskID))
	if err != nil {
		t.Fatalf("load secondary review task: %v", err)
	}
	if !task.ForceFreshSession {
		t.Fatalf("expected force_fresh_session=true on secondary review task")
	}
	if uuidToString(task.AgentID) != secondaryID {
		t.Fatalf("task agent_id = %s, want %s", uuidToString(task.AgentID), secondaryID)
	}
	if !task.HandoffNote.Valid {
		t.Fatalf("expected handoff_note to be set")
	}
	note := task.HandoffNote.String
	for _, want := range []string{
		"Relay round",
		"read-only",
		"Focus note:\n" + focusNote,
		"Do not call relay_submit_review or multica relay submit-review",
		"issue comment",
		"VERDICT:",
	} {
		if !strings.Contains(note, want) {
			t.Errorf("handoff_note %q missing %q", note, want)
		}
	}
	for _, forbid := range []string{
		"Coder summary:",
		"calling the multica-relay MCP tool",
	} {
		if strings.Contains(note, forbid) {
			t.Errorf("handoff_note must not contain %q: %q", forbid, note)
		}
	}

	// Main relay run must remain unchanged.
	runAfter := f.run(t)
	if runAfter.Stage != runBefore.Stage || !sameUUID(runAfter.ActiveTaskID, runBefore.ActiveTaskID) {
		t.Fatalf("relay state mutated: before=%+v after=%+v", runBefore, runAfter)
	}

	// A second dispatch while the secondary review task is still pending yields 409.
	wDup := httptest.NewRecorder()
	testHandler.DispatchIssueRelayDualReview(wDup, dualReviewReq("", testWorkspaceID, f.issueID, map[string]any{
		"secondary_reviewer_agent_id": secondaryID,
	}))
	if wDup.Code != http.StatusConflict {
		t.Fatalf("duplicate dispatch = %d %s, want 409", wDup.Code, wDup.Body.String())
	}

	// Completing the secondary review task must not advance the single-reviewer state machine.
	completeRelayTask(t, resp.TaskID, "VERDICT: BLOCKED\n[B2] secondary objection")
	runFinal := f.run(t)
	if runFinal.Stage != runBefore.Stage || !sameUUID(runFinal.ActiveTaskID, runBefore.ActiveTaskID) {
		t.Fatalf("secondary task completion altered main relay: before=%+v final=%+v", runBefore, runFinal)
	}
}

func TestIssueRelayDualReviewRetryKeepsFreshSessionAndProvenance(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })
	f.start(t, false, "go test ./...")
	runBefore := f.run(t)
	secondaryID := dbfx.Agent(t, "dual review retry "+uuid.NewString()[:8], f.runtimeID)

	w := httptest.NewRecorder()
	testHandler.DispatchIssueRelayDualReview(w, dualReviewReq("", testWorkspaceID, f.issueID, map[string]any{
		"secondary_reviewer_agent_id": secondaryID,
		"note":                        "Check retry semantics.",
	}))
	if w.Code != http.StatusOK {
		t.Fatalf("dispatch dual review: %d %s", w.Code, w.Body.String())
	}
	var resp DispatchIssueRelayDualReviewResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	parent, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(resp.TaskID))
	if err != nil {
		t.Fatalf("load secondary review task: %v", err)
	}
	if !parent.ForceFreshSession {
		t.Fatal("secondary review must start fresh")
	}

	// The secondary reviewer is deliberately unbound. A timeout must still keep
	// its fresh-session requirement and server-enqueued relay provenance.
	failRelayTaskWithError(t, resp.TaskID, "secondary review timed out", "timeout")

	var childID string
	dbfx.QueryRow(t, `SELECT id::text FROM agent_task_queue WHERE retry_of_task_id = $1`, resp.TaskID).Scan(&childID)
	child, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(childID))
	if err != nil {
		t.Fatalf("load secondary review retry: %v", err)
	}
	if !child.ForceFreshSession {
		t.Fatal("secondary review retry lost force_fresh_session=true")
	}
	if !child.HandoffNote.Valid || child.HandoffNote.String != parent.HandoffNote.String {
		t.Fatalf("secondary review retry lost handoff_note: got %q, want %q", child.HandoffNote.String, parent.HandoffNote.String)
	}
	runAfter := f.run(t)
	if runAfter.Stage != runBefore.Stage || !sameUUID(runAfter.ActiveTaskID, runBefore.ActiveTaskID) {
		t.Fatalf("secondary review retry altered main relay: before=%+v after=%+v", runBefore, runAfter)
	}

	// Provenance must survive another retry of the child as well.
	dbfx.Exec(t, `UPDATE agent_task_queue SET max_attempts = 3 WHERE id = $1`, childID)
	failRelayTaskWithError(t, childID, "secondary review timed out again", "timeout")
	var grandchildID string
	dbfx.QueryRow(t, `SELECT id::text FROM agent_task_queue WHERE retry_of_task_id = $1`, childID).Scan(&grandchildID)
	grandchild, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(grandchildID))
	if err != nil {
		t.Fatalf("load second secondary review retry: %v", err)
	}
	if !grandchild.ForceFreshSession || grandchild.HandoffNote.String != parent.HandoffNote.String {
		t.Fatalf("second secondary review retry lost relay provenance: fresh=%v note=%q", grandchild.ForceFreshSession, grandchild.HandoffNote.String)
	}
}

func TestIssueRelayDualReviewAntiSelfReviewAndValidation(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")

	archivedID := dbfx.Agent(t, "archived secondary "+uuid.NewString()[:8], f.runtimeID, testutil.Cols{
		"archived_at": time.Now().UTC(),
	})
	noRuntimeID := dbfx.Agent(t, "no-runtime secondary "+uuid.NewString()[:8], "", testutil.Cols{
		"runtime_id": nil,
	})
	foreignWS := dbfx.Workspace(t, "dual-review-foreign-"+uuid.NewString()[:8], "drf-"+uuid.NewString()[:8])
	foreignRT := dbfx.Runtime(t, "foreign rt "+uuid.NewString()[:8], testutil.Cols{"workspace_id": foreignWS})
	foreignAgentID := dbfx.Agent(t, "foreign secondary "+uuid.NewString()[:8], foreignRT, testutil.Cols{
		"workspace_id": foreignWS,
	})
	noRelayIssue := dbfx.Issue(t, "no relay issue "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
	validSecondary := dbfx.Agent(t, "valid secondary "+uuid.NewString()[:8], f.runtimeID)

	tests := []struct {
		name       string
		issueID    string
		body       any
		wantStatus int
		wantSubstr string
	}{
		{
			name:       "missing secondary id",
			issueID:    f.issueID,
			body:       map[string]any{},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "required",
		},
		{
			name:       "malformed secondary id",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": "not-a-uuid"},
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "note too long",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": validSecondary, "note": strings.Repeat("a", dualReviewNoteMaxRunes+1)},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "too long",
		},
		{
			name:       "relay not started",
			issueID:    noRelayIssue,
			body:       map[string]any{"secondary_reviewer_agent_id": validSecondary},
			wantStatus: http.StatusNotFound,
		},
		{
			name:       "same as coder (uppercase spelling)",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": strings.ToUpper(f.coderID)},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "coder_agent_id",
		},
		{
			name:       "same as primary reviewer (uppercase spelling)",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": strings.ToUpper(f.reviewerID)},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "reviewer_agent_id",
		},
		{
			name:       "archived agent rejected",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": archivedID},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "archived",
		},
		{
			name:       "agent without runtime rejected",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": noRuntimeID},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "runtime",
		},
		{
			name:       "agent from another workspace rejected",
			issueID:    f.issueID,
			body:       map[string]any{"secondary_reviewer_agent_id": foreignAgentID},
			wantStatus: http.StatusBadRequest,
			wantSubstr: "not found",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			testHandler.DispatchIssueRelayDualReview(w, dualReviewReq("", testWorkspaceID, tc.issueID, tc.body))
			if w.Code != tc.wantStatus {
				t.Fatalf("status = %d (%s), want %d", w.Code, w.Body.String(), tc.wantStatus)
			}
			if tc.wantSubstr != "" && !strings.Contains(w.Body.String(), tc.wantSubstr) {
				t.Fatalf("body %q missing %q", w.Body.String(), tc.wantSubstr)
			}
		})
	}
}

func TestIssueRelayDualReviewPermissionsAndProjectVisibility(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	secondaryID := dbfx.Agent(t, "perm secondary "+uuid.NewString()[:8], f.runtimeID)

	t.Run("machine credential forbidden", func(t *testing.T) {
		req := dualReviewReq("", testWorkspaceID, f.issueID, map[string]any{
			"secondary_reviewer_agent_id": secondaryID,
		})
		req.Header.Set("X-Actor-Source", "task_token")
		w := httptest.NewRecorder()
		testHandler.DispatchIssueRelayDualReview(w, req)
		if w.Code != http.StatusForbidden {
			t.Fatalf("machine credential status = %d (%s), want 403", w.Code, w.Body.String())
		}
	})

	t.Run("non-member rejected", func(t *testing.T) {
		outsider := dbfx.User(t, "Dual Review Outsider", "dual-review-nonmember-"+uuid.NewString()+"@example.test")
		w := httptest.NewRecorder()
		testHandler.DispatchIssueRelayDualReview(w, dualReviewReq(outsider, testWorkspaceID, f.issueID, map[string]any{
			"secondary_reviewer_agent_id": secondaryID,
		}))
		if w.Code != http.StatusNotFound {
			t.Fatalf("non-member status = %d (%s), want 404", w.Code, w.Body.String())
		}
	})

	t.Run("workspace member outside private project gets 404", func(t *testing.T) {
		member := createPlainMember(t, "dual-review-member-"+uuid.NewString()+"@example.test")

		privateProject := dbfx.Project(t, "dual review secret "+uuid.NewString()[:8], testutil.Cols{
			"workspace_id": testWorkspaceID,
			"visibility":   projectaccess.VisibilityPrivate,
		})
		dbfx.InsertNoID(t, "project_member", testutil.Cols{
			"workspace_id": testWorkspaceID,
			"project_id":   privateProject,
			"user_id":      testUserID,
		}, "project_id = $1 AND user_id = $2", privateProject, testUserID)

		privateIssue := dbfx.Issue(t, "private dual review issue "+uuid.NewString()[:8], testutil.Cols{
			"workspace_id": testWorkspaceID,
			"project_id":   privateProject,
			"status":       "in_progress",
		})
		t.Cleanup(func() {
			dbfx.Exec(t, `DELETE FROM issue_relay_run WHERE issue_id = $1`, privateIssue)
		})
		insertWorkspaceRelayRun(t, workspaceRelayFixture{
			workspaceID: testWorkspaceID,
			runtimeID:   f.runtimeID,
			coderID:     f.coderID,
			reviewerID:  f.reviewerID,
			leadID:      f.leadID,
		}, privateIssue, issuerelay.StageReviewing, time.Now().UTC())

		w := httptest.NewRecorder()
		testHandler.DispatchIssueRelayDualReview(w, dualReviewReq(member, testWorkspaceID, privateIssue, map[string]any{
			"secondary_reviewer_agent_id": secondaryID,
		}))
		if w.Code != http.StatusNotFound {
			t.Fatalf("outsider private project status = %d (%s), want 404", w.Code, w.Body.String())
		}
	})
}

func TestIssueRelayDualReviewBlockedIssueReturns409(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blockerIssue := dbfx.Issue(t, "dual review blocker "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
	linkRelayBlocker(t, f.issueID, blockerIssue)
	startRelayWaiting(t, f, true)

	secondaryID := dbfx.Agent(t, "blocked secondary "+uuid.NewString()[:8], f.runtimeID)
	w := httptest.NewRecorder()
	testHandler.DispatchIssueRelayDualReview(w, dualReviewReq("", testWorkspaceID, f.issueID, map[string]any{
		"secondary_reviewer_agent_id": secondaryID,
	}))
	if w.Code != http.StatusConflict {
		t.Fatalf("blocked issue status = %d (%s), want 409", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "blocker") {
		t.Fatalf("expected blocker message, got %s", w.Body.String())
	}
}

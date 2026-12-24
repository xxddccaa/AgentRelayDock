package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func getRelayView(t *testing.T, issueID string) relayCallResponse {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, relayURLParam("GET", nil, map[string]string{"id": issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("get relay: %d %s", w.Code, w.Body.String())
	}
	var view relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode relay: %v", err)
	}
	return view
}

func listWorkspaceRelaySummaries(t *testing.T, workspaceID string) []WorkspaceRelaySummary {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.ListWorkspaceRelays(w, relayURLParam("GET", nil, map[string]string{"id": workspaceID}))
	if w.Code != http.StatusOK {
		t.Fatalf("list workspace relays: %d %s", w.Code, w.Body.String())
	}
	var out struct {
		Relays []WorkspaceRelaySummary `json:"relays"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode workspace relays: %v", err)
	}
	return out.Relays
}

func findWorkspaceRelaySummary(t *testing.T, summaries []WorkspaceRelaySummary, issueID string) WorkspaceRelaySummary {
	t.Helper()
	for _, s := range summaries {
		if s.IssueID == issueID {
			return s
		}
	}
	t.Fatalf("relay summary for issue %s not found", issueID)
	return WorkspaceRelaySummary{}
}

func TestIssueRelayDeadActiveTaskIsResumableAndClearsOnResume(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "make check")
	deadTask := *started.Run.ActiveTaskID

	// Move to reviewing with a terminal task still bound in active_task_id, as
	// if the task reached a terminal state without advancing the relay.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, deadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'reviewing', pending_handoff_note = 'Review round 1' WHERE issue_id = $1`, f.issueID)

	view := getRelayView(t, f.issueID)
	if !view.Run.CanResume {
		t.Fatalf("working stage with terminal active_task_id must expose can_resume=true: %+v", view.Run)
	}
	summary := findWorkspaceRelaySummary(t, listWorkspaceRelaySummaries(t, testWorkspaceID), f.issueID)
	if !summary.CanResume {
		t.Fatalf("workspace relay list must expose can_resume=true for orphaned working run: %+v", summary)
	}

	w := resumeRelay(t, f.issueID)
	if w.Code != http.StatusOK {
		t.Fatalf("resume orphaned working run: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageReviewing {
		t.Fatalf("resumed stage = %s, want reviewing", run.Stage)
	}
	if !run.ActiveTaskID.Valid || uuidToString(run.ActiveTaskID) == deadTask {
		t.Fatalf("resume must replace dead active_task_id %s, got %v", deadTask, run.ActiveTaskID)
	}
	if f.liveTasks(t) != 1 {
		t.Fatalf("expected 1 live task after resume, got %d", f.liveTasks(t))
	}
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	if uuidToString(reviewerTask.ID) != uuidToString(run.ActiveTaskID) {
		t.Fatalf("active task %s is not the new reviewer task %s", uuidToString(run.ActiveTaskID), uuidToString(reviewerTask.ID))
	}
}

func TestIssueRelayMissingActiveTaskIsResumable(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	deadTask := *started.Run.ActiveTaskID
	missingID := uuid.NewString()

	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, deadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = $2 WHERE issue_id = $1`, f.issueID, missingID)

	view := getRelayView(t, f.issueID)
	if !view.Run.CanResume {
		t.Fatalf("working stage with missing active_task_id must expose can_resume=true: %+v", view.Run)
	}
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume missing active_task_id: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if !run.ActiveTaskID.Valid || uuidToString(run.ActiveTaskID) == missingID {
		t.Fatalf("resume must replace missing active_task_id %s, got %v", missingID, run.ActiveTaskID)
	}
}

func TestIssueRelayResumeRejectsLiveWorkingTask(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	originalTask := *started.Run.ActiveTaskID

	view := getRelayView(t, f.issueID)
	if view.Run.CanResume {
		t.Fatalf("working stage with live active_task_id must not be resumable: %+v", view.Run)
	}
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusConflict {
		t.Fatalf("resume live working run: %d %s, want 409", w.Code, w.Body.String())
	}
	if err := testHandler.SweepOrphanedIssueRelays(context.Background()); err != nil {
		t.Fatalf("sweep: %v", err)
	}
	run := f.run(t)
	if uuidToString(run.ActiveTaskID) != originalTask || f.liveTasks(t) != 1 {
		t.Fatalf("live run must stay untouched: active=%v live=%d", run.ActiveTaskID, f.liveTasks(t))
	}
}

func TestIssueRelaySweepHealsOrphanedRunsAndRespectsGraceWindow(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	// 1. Orphaned past grace window (terminal active_task_id) -> healed.
	stale := newRelayFixture(t)
	staleStarted := stale.start(t, false, "make check")
	staleDeadTask := *staleStarted.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() - interval '2 minutes' WHERE id = $1`, staleDeadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'full_testing', updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, stale.issueID)

	// 2. Orphaned but still inside the 60s grace window -> untouched.
	fresh := newRelayFixture(t)
	freshStarted := fresh.start(t, false, "")
	freshDeadTask := *freshStarted.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, freshDeadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, fresh.issueID)

	// 3. Orphaned run with a NULL active_task_id still within updated_at grace -> untouched.
	nullFresh := newRelayFixture(t)
	nullFreshStarted := nullFresh.start(t, false, "")
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *nullFreshStarted.Run.ActiveTaskID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = now() WHERE issue_id = $1`, nullFresh.issueID)

	// 4. Stale live task -> untouched even past grace window.
	live := newRelayFixture(t)
	liveStarted := live.start(t, false, "")
	liveTask := *liveStarted.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '5 minutes' WHERE issue_id = $1`, live.issueID)

	// 5. Stale working run with pending B2 redline -> never bypassed.
	b2 := newRelayFixture(t)
	b2Started := b2.start(t, false, "")
	b2DeadTask := *b2Started.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() - interval '5 minutes' WHERE id = $1`, b2DeadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '5 minutes' WHERE issue_id = $1`, b2.issueID)
	b2Run := b2.run(t)
	dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":           uuid.NewString(),
		"relay_run_id": uuidToString(b2Run.ID),
		"workspace_id": uuidToString(b2Run.WorkspaceID),
		"issue_id":     b2.issueID,
		"round":        1,
		"category":     issuerelay.DecisionB2,
		"title":        "Human decision required",
		"status":       issuerelay.StatusPending,
	})

	// 6. Stale b1_pending run whose lead task died (pending B1 IS expected) -> healed.
	b1 := newRelayFixture(t)
	b1Started := b1.start(t, true, "")
	b1DeadTask := *b1Started.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() - interval '5 minutes' WHERE id = $1`, b1DeadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b1_pending', pending_handoff_note = NULL, updated_at = now() - interval '5 minutes' WHERE issue_id = $1`, b1.issueID)
	b1Run := b1.run(t)
	dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":           uuid.NewString(),
		"relay_run_id": uuidToString(b1Run.ID),
		"workspace_id": uuidToString(b1Run.WorkspaceID),
		"issue_id":     b1.issueID,
		"round":        1,
		"category":     issuerelay.DecisionB1,
		"title":        "Pick caching strategy",
		"status":       issuerelay.StatusPending,
	})

	if err := testHandler.SweepOrphanedIssueRelays(ctx); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}

	// Assert per-fixture outcomes only (never global counts).
	healed := stale.run(t)
	if healed.Stage != issuerelay.StageFullTesting || !healed.ActiveTaskID.Valid || uuidToString(healed.ActiveTaskID) == staleDeadTask {
		t.Fatalf("stale orphaned run should be healed: %+v", healed)
	}
	if note := stale.latestTaskFor(t, stale.coderID).HandoffNote.String; !strings.Contains(note, "Full test") || !strings.Contains(note, "make check") {
		t.Fatalf("healed full-test handoff = %q", note)
	}

	if got := fresh.run(t); uuidToString(got.ActiveTaskID) != freshDeadTask || fresh.liveTasks(t) != 0 {
		t.Fatalf("recently completed task must stay in grace window: active=%v live=%d", got.ActiveTaskID, fresh.liveTasks(t))
	}
	if got := nullFresh.run(t); got.ActiveTaskID.Valid || nullFresh.liveTasks(t) != 0 {
		t.Fatalf("recently updated NULL active_task_id must stay in grace window: active=%v live=%d", got.ActiveTaskID, nullFresh.liveTasks(t))
	}
	if got := live.run(t); uuidToString(got.ActiveTaskID) != liveTask || live.liveTasks(t) != 1 {
		t.Fatalf("live task past grace window must stay untouched: active=%v live=%d", got.ActiveTaskID, live.liveTasks(t))
	}
	if got := b2.run(t); uuidToString(got.ActiveTaskID) != b2DeadTask || b2.liveTasks(t) != 0 {
		t.Fatalf("run with pending B2 must never be swept: active=%v live=%d", got.ActiveTaskID, b2.liveTasks(t))
	}
	healedB1 := b1.run(t)
	if healedB1.Stage != issuerelay.StageB1Pending || !healedB1.ActiveTaskID.Valid || b1.taskCountFor(t, b1.leadID) != 1 {
		t.Fatalf("b1_pending orphan should redispatch lead task: %+v leadTasks=%d", healedB1, b1.taskCountFor(t, b1.leadID))
	}
}

func TestIssueRelaySweepMarksUnrecoverableDispatchFailed(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	deadTask := *started.Run.ActiveTaskID
	// Put the issue in triage so EnqueueRelayTask fails with ErrIssueInTriage.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() - interval '2 minutes' WHERE id = $1`, deadTask)
	dbfx.Exec(t, `UPDATE issue SET triage_state = 'pending' WHERE id = $1`, f.issueID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, f.issueID)

	if err := testHandler.SweepOrphanedIssueRelays(context.Background()); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}
	failed := f.run(t)
	if failed.Stage != issuerelay.StageFailed {
		t.Fatalf("unrecoverable dispatch must move run to failed, got stage=%s", failed.Stage)
	}
	if failed.ActiveTaskID.Valid {
		t.Fatalf("failed run must clear active_task_id, got %v", failed.ActiveTaskID)
	}
	if !strings.Contains(failed.BlockedReason.String, "Dispatch failed:") {
		t.Fatalf("blocked_reason = %q, want Dispatch failed prefix", failed.BlockedReason.String)
	}
}

func TestIssueRelayDeferredRetryTaskStaysLiveAndUnswept(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	deferredTask := *started.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'deferred', completed_at = NULL WHERE id = $1`, deferredTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '5 minutes' WHERE issue_id = $1`, f.issueID)

	view := getRelayView(t, f.issueID)
	if view.Run.CanResume {
		t.Fatalf("working stage bound to deferred retry task must report can_resume=false: %+v", view.Run)
	}
	summary := findWorkspaceRelaySummary(t, listWorkspaceRelaySummaries(t, testWorkspaceID), f.issueID)
	if summary.CanResume {
		t.Fatalf("workspace relay list must report can_resume=false for deferred retry task: %+v", summary)
	}
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusConflict {
		t.Fatalf("resume deferred retry task: %d %s, want 409", w.Code, w.Body.String())
	}
	if err := testHandler.SweepOrphanedIssueRelays(context.Background()); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || uuidToString(run.ActiveTaskID) != deferredTask {
		t.Fatalf("deferred retry run must remain untouched: %+v", run)
	}
	if got := f.taskCountFor(t, f.coderID); got != 1 {
		t.Fatalf("sweep must not enqueue a duplicate task for a deferred retry: coder tasks=%d, want 1", got)
	}
}

func TestIssueRelaySweepKeepsWorkingStageOnDuplicatePendingTask(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	inFlightTask := *started.Run.ActiveTaskID
	// Simulate an unbound working run where the (issue, agent) already has a
	// live pending task (e.g. crash between EnqueueRelayTask and bind, or a
	// concurrent manual run).
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = now() - interval '5 minutes' WHERE issue_id = $1`, f.issueID)

	if err := testHandler.SweepOrphanedIssueRelays(context.Background()); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageCoding {
		t.Fatalf("duplicate pending task must keep run in coding, got stage=%s", run.Stage)
	}
	if run.ActiveTaskID.Valid {
		t.Fatalf("active_task_id must remain NULL after duplicate-task backoff, got %v", run.ActiveTaskID)
	}
	if got := f.taskCountFor(t, f.coderID); got != 1 {
		t.Fatalf("sweep must not create another task: coder tasks=%d, want 1", got)
	}
	if got := f.latestTaskFor(t, f.coderID); uuidToString(got.ID) != inFlightTask || got.Status != "queued" {
		t.Fatalf("original in-flight task must stay queued: %+v", got)
	}
}

package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/service"
)

// startRelayWaiting starts the fixture's relay through the real handler with
// the dependency queue option.
func startRelayWaiting(t *testing.T, f relayFixture, wait bool) relayCallResponse {
	t.Helper()
	body := map[string]any{
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"focused_test_cmd":  "go test ./internal/issuerelay/...",
		"full_test_cmd":     "make check",
		"wait_for_blockers": wait,
	}
	w := httptest.NewRecorder()
	testHandler.StartIssueRelay(w, relayURLParam("POST", body, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("start relay: %d %s", w.Code, w.Body.String())
	}
	var out relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode start relay: %v", err)
	}
	return out
}

// linkRelayBlocker makes dependent wait on blocker.
func linkRelayBlocker(t *testing.T, dependent, blocker string) {
	t.Helper()
	dbfx.Exec(t, `INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
		VALUES ($1, $2, $3, 'member', $4) ON CONFLICT DO NOTHING`,
		testWorkspaceID, dependent, blocker, testUserID)
	dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE issue_id = $1 AND blocker_issue_id = $2`, dependent, blocker)
}

// relayBlockerIdentifier renders the identifier the blocked reason carries.
func relayBlockerIdentifier(t *testing.T, issueID string) string {
	t.Helper()
	var number int32
	dbfx.QueryRow(t, `SELECT number FROM issue WHERE id = $1`, issueID).Scan(&number)
	return service.IssueIdentifier(testHandler.getIssuePrefix(context.Background(), parseUUID(testWorkspaceID)), number)
}

// A relay started with wait_for_blockers stays queued with no task, then the
// server releases it when the prerequisite issue is closed.
func TestIssueRelayWaitForBlockersQueuesUntilTheBlockerCloses(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "relay dependency blocker")
	linkRelayBlocker(t, f.issueID, blocker)

	out := startRelayWaiting(t, f, true)
	if out.Run.Stage != issuerelay.StageQueuedDependency || out.Run.Round != 1 {
		t.Fatalf("started relay = stage %q round %d, want queued_dependency round 1", out.Run.Stage, out.Run.Round)
	}
	if out.Run.ActiveTaskID != nil {
		t.Fatalf("queued run has an active task: %v", *out.Run.ActiveTaskID)
	}
	if out.Run.BlockedReason == nil || *out.Run.BlockedReason != "Waiting for 1 prerequisite" {
		t.Fatalf("blocked_reason = %v, want the identity-free wait summary", out.Run.BlockedReason)
	}
	if strings.Contains(*out.Run.BlockedReason, relayBlockerIdentifier(t, blocker)) {
		t.Fatalf("blocked_reason named the prerequisite: %q", *out.Run.BlockedReason)
	}
	if out.Run.PendingHandoff != nil && strings.Contains(*out.Run.PendingHandoff, relayBlockerIdentifier(t, blocker)) {
		t.Fatalf("persisted pending note named the prerequisite: %q", *out.Run.PendingHandoff)
	}
	if len(out.Run.WaitingOnBlockers) != 1 || out.Run.WaitingOnBlockers[0].IssueID != blocker {
		t.Fatalf("waiting_on_blockers = %+v, want the prerequisite", out.Run.WaitingOnBlockers)
	}
	if n := len(f.tasks(t)); n != 0 {
		t.Fatalf("queued start dispatched %d tasks", n)
	}

	// updateIssueForTest drives the real handler, whose status write closes the
	// prerequisite and releases the dependent relay.
	updateIssueForTest(t, blocker, map[string]any{"status": "done"}).Want(http.StatusOK)

	released := f.run(t)
	if released.Stage != issuerelay.StageCoding || released.Round != 1 {
		t.Fatalf("released relay = stage %q round %d, want coding round 1", released.Stage, released.Round)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, relayBlockerIdentifier(t, blocker)) || !strings.Contains(note, "prerequisites") {
		t.Fatalf("released handoff does not carry the prerequisite context: %q", note)
	}
	if strings.Contains(textToPtrValue(released.PendingHandoffNote), relayBlockerIdentifier(t, blocker)) {
		t.Fatalf("released pending note named the prerequisite: %q", released.PendingHandoffNote.String)
	}
	if released.BlockedReason.Valid {
		t.Fatalf("released run still records a blocked reason: %q", released.BlockedReason.String)
	}
}

// Without wait_for_blockers the start keeps the historical path: the run is
// created at coding, and the ordinary blocker admission still refuses to
// dispatch the coder while a prerequisite issue is open. Because the relay now
// owns the issue even before its first task ID is written, closing the
// prerequisite later must not bypass the relay with an ordinary wakeup run.
func TestIssueRelayStartWithoutWaitKeepsRelayOwnershipOnBlockerClose(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "ignored relay dependency blocker")
	linkRelayBlocker(t, f.issueID, blocker)

	body := map[string]any{
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"focused_test_cmd":  "go test ./internal/issuerelay/...",
	}
	w := httptest.NewRecorder()
	testHandler.StartIssueRelay(w, relayURLParam("POST", body, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "failed to dispatch") {
		t.Fatalf("start without wait_for_blockers: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageCoding {
		t.Fatalf("start without wait_for_blockers left stage %q, want coding", run.Stage)
	}
	if n := f.taskCountFor(t, f.coderID); n != 0 {
		t.Fatalf("start dispatched %d coder tasks past the blocker admission", n)
	}

	updateIssueForTest(t, blocker, map[string]any{"status": "done"}).Want(http.StatusOK)
	svc := service.IssueWakeupService{Tasks: testHandler.TaskService}
	if err := svc.TickWorkspaces(context.Background(), parseUUID(testWorkspaceID)); err != nil {
		t.Fatalf("tick wakeups: %v", err)
	}
	if n := f.taskCountFor(t, f.coderID); n != 0 {
		t.Fatalf("closing the prerequisite created %d ordinary coder tasks, want 0 while relay owns the issue", n)
	}
	if run := f.run(t); run.Stage != issuerelay.StageCoding {
		t.Fatalf("wakeup moved relay stage to %q, want coding", run.Stage)
	}
}

// A start whose prerequisites are already ready goes straight to coding and
// carries the approved prerequisite's delivery into the handoff.
func TestIssueRelayStartWithReadyBlockersStartsCoding(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	upstream := newRelayFixture(t)
	linkRelayBlocker(t, f.issueID, upstream.issueID)
	upstream.start(t, false, "make check")
	completeRelayTask(t, uuidToString(upstream.latestTaskFor(t, upstream.coderID).ID), "implemented")
	completeRelayTask(t, uuidToString(upstream.latestTaskFor(t, upstream.reviewerID).ID), "VERDICT: APPROVE")
	completeRelayTask(t, uuidToString(upstream.run(t).ActiveTaskID), "FULL_TEST: PASS\nall green")
	if run := upstream.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("upstream relay = %q, want approved", run.Stage)
	}

	out := startRelayWaiting(t, f, true)
	if out.Run.Stage != issuerelay.StageCoding {
		t.Fatalf("started relay = stage %q, want coding", out.Run.Stage)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, relayBlockerIdentifier(t, upstream.issueID)) {
		t.Fatalf("handoff lacks the approved prerequisite: %q", note)
	}
}

// An upstream relay reaching approval releases the queued dependent relay.
func TestIssueRelayApprovalReleasesDependentRelay(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	upstream := newRelayFixture(t)
	downstream := newRelayFixture(t)
	linkRelayBlocker(t, downstream.issueID, upstream.issueID)

	started := startRelayWaiting(t, downstream, true)
	if started.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("downstream relay = %q, want queued_dependency", started.Run.Stage)
	}

	upstream.start(t, false, "make check")
	completeRelayTask(t, uuidToString(upstream.latestTaskFor(t, upstream.coderID).ID), "implemented")
	completeRelayTask(t, uuidToString(upstream.latestTaskFor(t, upstream.reviewerID).ID), "VERDICT: APPROVE")
	completeRelayTask(t, uuidToString(upstream.run(t).ActiveTaskID), "FULL_TEST: PASS\nall green")

	if run := upstream.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("upstream relay = %q, want approved", run.Stage)
	}
	released := downstream.run(t)
	if released.Stage != issuerelay.StageCoding {
		t.Fatalf("downstream relay = %q, want coding", released.Stage)
	}
	if n := downstream.taskCountFor(t, downstream.coderID); n != 1 {
		t.Fatalf("downstream dispatched %d coder tasks, want 1", n)
	}
}

// Removing the blocked_by edge through the issue handler rechecks the issue's
// own queue and releases it.
func TestIssueRelayRemovingABlockerReleasesTheQueuedRelay(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "removed relay dependency blocker")
	linkRelayBlocker(t, f.issueID, blocker)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}

	updateIssueForTest(t, f.issueID, map[string]any{"remove_blocked_by": []string{blocker}}).Want(http.StatusOK)

	released := f.run(t)
	if released.Stage != issuerelay.StageCoding {
		t.Fatalf("released relay = %q, want coding", released.Stage)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
	}
}

// Resume rechecks a queued run: it stays queued while a prerequisite is open
// and releases once the prerequisite relay is approved.
func TestIssueRelayResumeRechecksQueuedDependencies(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	upstream := newRelayFixture(t)
	linkRelayBlocker(t, f.issueID, upstream.issueID)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}

	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume queued relay: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("resume with an open prerequisite moved the run to %q", run.Stage)
	}
	if n := f.taskCountFor(t, f.coderID); n != 0 {
		t.Fatalf("resume with an open prerequisite dispatched %d tasks", n)
	}

	// Mark the prerequisite relay approved without going through the approval
	// hook, so only the resume recheck can release this run.
	upstream.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', revision = revision + 1 WHERE issue_id = $1`, upstream.issueID)

	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume released relay: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageCoding {
		t.Fatalf("resume with an approved prerequisite left the run at %q", run.Stage)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("resume dispatched %d coder tasks, want 1", n)
	}
}

// A queued run can be paused, keeps its commands, and resumes back into the
// queue; closing the prerequisite then releases it with the updated command.
func TestIssueRelayPauseResumeAndCommandsWhileQueued(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "paused relay dependency blocker")
	linkRelayBlocker(t, f.issueID, blocker)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}

	if w := patchRelayCommands(f.issueID, map[string]any{"focused_test_cmd": "go test ./internal/relayfix/..."}); w.Code != http.StatusOK {
		t.Fatalf("update queued commands: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.FocusedTestCmd.String != "go test ./internal/relayfix/..." {
		t.Fatalf("queued command update stored %q", run.FocusedTestCmd.String)
	}

	w := httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause queued relay: %d %s", w.Code, w.Body.String())
	}
	paused := f.run(t)
	if paused.Stage != issuerelay.StagePaused || paused.PausedFromStage.String != issuerelay.StageQueuedDependency {
		t.Fatalf("paused run = stage %q from %q", paused.Stage, paused.PausedFromStage.String)
	}

	if resp := resumeRelay(t, f.issueID); resp.Code != http.StatusOK {
		t.Fatalf("resume paused queued relay: %d %s", resp.Code, resp.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("resumed queued relay = %q, want queued_dependency", run.Stage)
	}

	updateIssueForTest(t, blocker, map[string]any{"status": "done"}).Want(http.StatusOK)
	released := f.run(t)
	if released.Stage != issuerelay.StageCoding {
		t.Fatalf("released relay = %q, want coding", released.Stage)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, "go test ./internal/relayfix/...") {
		t.Fatalf("release kept the old focused command: %q", note)
	}
}

// Two releases racing on the same queued run must dispatch exactly once; the
// revision CAS decides the winner.
func TestIssueRelayQueuedReleaseDispatchesOnceUnderRaces(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "raced relay dependency blocker")
	linkRelayBlocker(t, f.issueID, blocker)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}
	// Close the prerequisite without the handler hook, so only these releases
	// can move the run.
	dbfx.Exec(t, `UPDATE issue SET status = 'done' WHERE id = $1`, blocker)

	stale := f.run(t)
	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := testHandler.releaseQueuedRelay(context.Background(), issue, stale, issue.CreatorID)
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("release queued relay: %v", err)
		}
	}

	if run := f.run(t); run.Stage != issuerelay.StageCoding {
		t.Fatalf("raced release left the run at %q", run.Stage)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("raced release dispatched %d coder tasks, want 1", n)
	}
}

// The management surface can create dependency edges and queue a downstream
// relay in one orchestration pass, and rejects arguments that do not match the
// tool schema.
func TestManagementToolsCreateDependenciesAndQueueRelay(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Dependency management agent", nil)
	tokenIssue := dbfx.Issue(t, "Dependency management token issue")
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))
	parent := dbfx.Issue(t, "Dependency management parent")
	prereq := dbfx.Issue(t, "Dependency management prerequisite")

	var created struct{ ID string }
	if err := json.Unmarshal([]byte(tools.success("issue_create", map[string]string{
		"title":           "Dependency management child",
		"parent_issue_id": parent,
	})), &created); err != nil || created.ID == "" {
		t.Fatalf("issue_create returned %q", created.ID)
	}
	dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE issue_id = $1`, created.ID)
	dbfx.Cleanup(t, `DELETE FROM issue WHERE id = $1`, created.ID)

	var storedParent string
	dbfx.QueryRow(t, `SELECT COALESCE(parent_issue_id::text, '') FROM issue WHERE id = $1`, created.ID).Scan(&storedParent)
	if storedParent != parent {
		t.Fatalf("parent_issue_id = %q, want %q", storedParent, parent)
	}

	tools.success("issue_update", map[string]string{
		"issue_id":   created.ID,
		"blocked_by": `["` + prereq + `"]`,
	})
	var storedBlocker string
	dbfx.QueryRow(t, `SELECT blocker_issue_id::text FROM issue_blocker WHERE issue_id = $1`, created.ID).Scan(&storedBlocker)
	if storedBlocker != prereq {
		t.Fatalf("blocked_by = %q, want %q", storedBlocker, prereq)
	}

	f := newRelayFixture(t)
	linkRelayBlocker(t, f.issueID, prereq)
	var started relayCallResponse
	if err := json.Unmarshal([]byte(tools.success("relay_start", map[string]any{
		"issue_id":          f.issueID,
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"wait_for_blockers": true,
	})), &started); err != nil {
		t.Fatalf("decode relay_start: %v", err)
	}
	if started.Run.Stage != issuerelay.StageQueuedDependency || len(started.Run.WaitingOnBlockers) != 1 {
		t.Fatalf("relay_start = stage %q waiting %+v, want queued_dependency", started.Run.Stage, started.Run.WaitingOnBlockers)
	}
	if n := f.taskCountFor(t, f.coderID); n != 0 {
		t.Fatalf("queued relay_start dispatched %d tasks", n)
	}

	tools.rejected("relay_start", map[string]any{
		"issue_id":          f.issueID,
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"wait_for_blockers": "yes",
	})
	tools.refusedWith("issue_create", map[string]string{
		"title": "Dependency management malformed", "blocked_by": "not-json",
	}, "blocked_by must be a JSON array")
}

// The workspace board renders a queued relay with the prerequisites it waits
// on, and leaves every other run's list empty.
func TestListWorkspaceRelaysShowsQueuedWaitingBlockers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	queuedIssue := dbfx.Issue(t, "relay board queued", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	blockerIssue := dbfx.Issue(t, "relay board queued blocker", testutil.Cols{"workspace_id": f.workspaceID})
	dbfx.Exec(t, `INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
		VALUES ($1, $2, $3, 'member', $4) ON CONFLICT DO NOTHING`, f.workspaceID, queuedIssue, blockerIssue, testUserID)
	dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE issue_id = $1 AND blocker_issue_id = $2`, queuedIssue, blockerIssue)
	queuedRun := insertWorkspaceRelayRun(t, f, queuedIssue, issuerelay.StageQueuedDependency, time.Now().UTC())
	codingIssue := dbfx.Issue(t, "relay board coding plain", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	codingRun := insertWorkspaceRelayRun(t, f, codingIssue, issuerelay.StageCoding, time.Now().UTC())

	relays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, ""))
	queued := relaySummaryByRunID(t, relays, queuedRun)
	if len(queued.WaitingOnBlockers) != 1 || queued.WaitingOnBlockers[0].IssueID != blockerIssue {
		t.Fatalf("queued board row waiting_on_blockers = %+v", queued.WaitingOnBlockers)
	}
	if queued.WaitingOnBlockers[0].Identifier == "" || queued.WaitingOnBlockers[0].Status == "" {
		t.Fatalf("queued board row lacks identifier or status: %+v", queued.WaitingOnBlockers[0])
	}
	if coding := relaySummaryByRunID(t, relays, codingRun); len(coding.WaitingOnBlockers) != 0 {
		t.Fatalf("coding board row carries waiting blockers: %+v", coding.WaitingOnBlockers)
	}
}

// A person can restart a queued relay to override the wait. The upsert's
// conflict guard must admit the queued stage for that to work.
func TestIssueRelayRestartQueuedRunOverridesTheWait(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "restart queued blocker")
	linkRelayBlocker(t, f.issueID, blocker)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}
	// Ready the prerequisite without the handler hook, so the run stays queued
	// and only the restart can move it.
	dbfx.Exec(t, `UPDATE issue SET status = 'done' WHERE id = $1`, blocker)

	out := startRelayWaiting(t, f, false)
	if out.Run.Stage != issuerelay.StageCoding || out.Run.Round != 1 {
		t.Fatalf("restarted relay = stage %q round %d, want coding round 1", out.Run.Stage, out.Run.Round)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("restart dispatched %d coder tasks, want 1", n)
	}
}

// A prerequisite in a private project the starter cannot see blocks the run but
// is never named in the stored reason or the waiting list.
func TestIssueRelayQueuedReasonHidesPrivatePrerequisites(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	privateProject := dbfx.Project(t, "relay hidden project", testutil.Cols{"visibility": "private"})
	blocker := dbfx.Issue(t, "relay hidden blocker", testutil.Cols{"project_id": privateProject})
	linkRelayBlocker(t, f.issueID, blocker)

	out := startRelayWaiting(t, f, true)
	if out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}
	if len(out.Run.WaitingOnBlockers) != 0 {
		t.Fatalf("waiting list exposed a private prerequisite: %+v", out.Run.WaitingOnBlockers)
	}
	reason := ""
	if out.Run.BlockedReason != nil {
		reason = *out.Run.BlockedReason
	}
	if !strings.Contains(reason, "Waiting for 1 prerequisite") {
		t.Fatalf("blocked reason is not the identity-free wait summary: %q", reason)
	}
	if strings.Contains(reason, relayBlockerIdentifier(t, blocker)) || strings.Contains(reason, "relay hidden blocker") {
		t.Fatalf("blocked reason named a private prerequisite: %q", reason)
	}

	// The issue detail read applies the same rule.
	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, relayURLParam("GET", nil, map[string]string{"id": f.issueID}))
	var detail relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &detail); err != nil {
		t.Fatalf("decode relay detail: %v", err)
	}
	if len(detail.Run.WaitingOnBlockers) != 0 {
		t.Fatalf("relay detail exposed a private prerequisite: %+v", detail.Run.WaitingOnBlockers)
	}
}

// The board hides private prerequisites and every waiting list stays a JSON
// array: a null one would fail the client schema and blank the whole board.
func TestListWorkspaceRelaysHidesPrivatePrerequisitesAndKeepsArrays(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	privateProject := dbfx.Insert(t, "project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"title":        "board hidden project",
		"status":       "planned",
		"priority":     "none",
		"visibility":   "private",
	})
	blocker := dbfx.Issue(t, "board hidden blocker", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})
	queuedIssue := dbfx.Issue(t, "board queued visible", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	dbfx.Exec(t, `INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
		VALUES ($1, $2, $3, 'member', $4) ON CONFLICT DO NOTHING`, f.workspaceID, queuedIssue, blocker, testUserID)
	dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE issue_id = $1 AND blocker_issue_id = $2`, queuedIssue, blocker)
	queuedRun := insertWorkspaceRelayRun(t, f, queuedIssue, issuerelay.StageQueuedDependency, time.Now().UTC())

	// A pause taken from the queue with no unmet prerequisite must still render
	// an empty array instead of null.
	pausedIssue := dbfx.Issue(t, "board paused queued", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	pausedRun := insertWorkspaceRelayRun(t, f, pausedIssue, issuerelay.StagePaused, time.Now().UTC())
	dbfx.Exec(t, `UPDATE issue_relay_run SET paused_from_stage = $2 WHERE id = $1`, pausedRun, issuerelay.StageQueuedDependency)

	w := listWorkspaceRelays(t, testUserID, f.workspaceID, "")
	if strings.Contains(w.Body.String(), `"waiting_on_blockers":null`) {
		t.Fatalf("board serialized a null waiting list: %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), `"blocked_by_issue_ids":null`) {
		t.Fatalf("board serialized a null blocked_by_issue_ids list: %s", w.Body.String())
	}
	relays := decodeWorkspaceRelays(t, w)
	if queued := relaySummaryByRunID(t, relays, queuedRun); len(queued.WaitingOnBlockers) != 0 {
		t.Fatalf("board exposed a private prerequisite: %+v", queued.WaitingOnBlockers)
	} else if len(queued.BlockedByIssueIDs) != 0 {
		t.Fatalf("board exposed a private prerequisite in blocked_by_issue_ids: %+v", queued.BlockedByIssueIDs)
	}
	if paused := relaySummaryByRunID(t, relays, pausedRun); paused.WaitingOnBlockers == nil {
		t.Fatalf("paused-from-queue row has a nil waiting list")
	} else if paused.BlockedByIssueIDs == nil {
		t.Fatalf("paused-from-queue row has a nil blocked_by_issue_ids list")
	}
}

// The board includes direct prerequisite issue IDs for every relay, keeping
// done and relay-approved prerequisites so the pipeline graph can draw full
// upstream-to-downstream edges, while excluding hidden private projects and
// serializing empty arrays for standalone relays.
func TestListWorkspaceRelaysIncludesBlockedByIssueIDs(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	donePrereq := dbfx.Issue(t, "board dag done prereq", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	approvedPrereq := dbfx.Issue(t, "board dag approved prereq", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	insertWorkspaceRelayRun(t, f, approvedPrereq, issuerelay.StageApproved, time.Now().UTC())
	openPrereq := dbfx.Issue(t, "board dag open prereq", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	privateProject := dbfx.Insert(t, "project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"title":        "board dag private project",
		"status":       "planned",
		"priority":     "none",
		"visibility":   "private",
	})
	privatePrereq := dbfx.Issue(t, "board dag private prereq", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privateProject})
	downstream := dbfx.Issue(t, "board dag downstream", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	standalone := dbfx.Issue(t, "board dag standalone", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})

	for _, blocker := range []string{donePrereq, approvedPrereq, openPrereq, privatePrereq} {
		dbfx.Exec(t, `INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
			VALUES ($1, $2, $3, 'member', $4) ON CONFLICT DO NOTHING`, f.workspaceID, downstream, blocker, testUserID)
		dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE issue_id = $1 AND blocker_issue_id = $2`, downstream, blocker)
	}
	downstreamRun := insertWorkspaceRelayRun(t, f, downstream, issuerelay.StageCoding, time.Now().UTC())
	standaloneRun := insertWorkspaceRelayRun(t, f, standalone, issuerelay.StageCoding, time.Now().UTC())

	relays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, ""))
	gotDownstream := relaySummaryByRunID(t, relays, downstreamRun)
	gotSet := make(map[string]bool, len(gotDownstream.BlockedByIssueIDs))
	for _, id := range gotDownstream.BlockedByIssueIDs {
		gotSet[id] = true
	}
	for _, want := range []string{donePrereq, approvedPrereq, openPrereq} {
		if !gotSet[want] {
			t.Fatalf("blocked_by_issue_ids missing %s: got %v", want, gotDownstream.BlockedByIssueIDs)
		}
	}
	if gotSet[privatePrereq] {
		t.Fatalf("blocked_by_issue_ids leaked private prerequisite %s: got %v", privatePrereq, gotDownstream.BlockedByIssueIDs)
	}
	if gotStandalone := relaySummaryByRunID(t, relays, standaloneRun); gotStandalone.BlockedByIssueIDs == nil || len(gotStandalone.BlockedByIssueIDs) != 0 {
		t.Fatalf("standalone blocked_by_issue_ids = %#v, want empty non-nil slice", gotStandalone.BlockedByIssueIDs)
	}
}

// Releasing a relay answers the blockers_done wait it started from. Closing the
// prerequisite issue later must not dispatch a second ordinary run.
func TestIssueRelayReleaseConsumesTheBlockerWakeup(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	upstream := newRelayFixture(t)
	linkRelayBlocker(t, f.issueID, upstream.issueID)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}
	upstream.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', revision = revision + 1 WHERE issue_id = $1`, upstream.issueID)

	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume released relay: %d %s", w.Code, w.Body.String())
	}
	released := f.run(t)
	if released.Stage != issuerelay.StageCoding || !released.ActiveTaskID.Valid {
		t.Fatalf("released relay = stage %q active %v", released.Stage, released.ActiveTaskID)
	}

	var state string
	var lastTask, nextFire *string
	dbfx.QueryRow(t, `SELECT condition_state, last_task_id::text, next_fire_at::text
		FROM issue_wakeup WHERE issue_id = $1 AND system_rule = 'blockers_done'`, f.issueID).Scan(&state, &lastTask, &nextFire)
	if state != "ready" || lastTask == nil || *lastTask != uuidToString(released.ActiveTaskID) || nextFire != nil {
		t.Fatalf("release did not consume the blocker rule: state=%q task=%v next=%v", state, lastTask, nextFire)
	}

	// A status write on the still-open prerequisite re-arms the rule and wipes
	// the consumed state; the relay ownership guard must still suppress the
	// later close.
	updateIssueForTest(t, upstream.issueID, map[string]any{"status": "in_review"}).Want(http.StatusOK)

	// The prerequisite issue closes later. The released coding round finishes
	// before the scheduler tick, so no live run of the coder can mask the
	// wakeup path.
	updateIssueForTest(t, upstream.issueID, map[string]any{"status": "done"}).Want(http.StatusOK)
	completeRelayTask(t, uuidToString(released.ActiveTaskID), "implemented")
	reviewing := f.run(t)
	if reviewing.Stage != issuerelay.StageReviewing || !reviewing.ActiveTaskID.Valid {
		t.Fatalf("relay after the coding round = stage %q active %v, want reviewing", reviewing.Stage, reviewing.ActiveTaskID)
	}

	svc := service.IssueWakeupService{Tasks: testHandler.TaskService}
	if err := svc.TickWorkspaces(context.Background(), parseUUID(testWorkspaceID)); err != nil {
		t.Fatalf("tick wakeups: %v", err)
	}
	if n := f.taskCountFor(t, f.coderID); n != 1 {
		t.Fatalf("closing the prerequisite dispatched %d coder tasks, want 1", n)
	}
	if run := f.run(t); run.Stage != issuerelay.StageReviewing || !sameUUID(run.ActiveTaskID, reviewing.ActiveTaskID) {
		t.Fatalf("wakeup moved the relay: stage %q active %v, want reviewing %v",
			run.Stage, run.ActiveTaskID, reviewing.ActiveTaskID)
	}
}

// Releasing a relay whose prerequisite sits in a private project keeps the
// detailed context on the dispatched task, but the persisted relay notes and
// the board/detail responses never name it.
func TestIssueRelayReleaseDoesNotPersistPrivatePrerequisiteIdentity(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	upstream := newRelayFixture(t)
	linkRelayBlocker(t, f.issueID, upstream.issueID)
	if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
		t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
	}
	// The relay starts before the prerequisite moves into a private project the
	// fixture's user is not a member of; only the later reads matter here.
	upstream.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', revision = revision + 1 WHERE issue_id = $1`, upstream.issueID)
	privateProject := dbfx.Project(t, "release hidden project", testutil.Cols{"visibility": "private"})
	dbfx.Exec(t, `UPDATE issue SET project_id = $2 WHERE id = $1`, upstream.issueID, privateProject)
	prerequisiteIdentifier := relayBlockerIdentifier(t, upstream.issueID)

	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume released relay: %d %s", w.Code, w.Body.String())
	}
	// The dispatched coder keeps the full prerequisite context.
	taskNote := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(taskNote, prerequisiteIdentifier) {
		t.Fatalf("dispatched handoff lost the prerequisite context: %q", taskNote)
	}
	// The persisted note returned on every relay read is identity-free.
	released := f.run(t)
	if strings.Contains(textToPtrValue(released.PendingHandoffNote), prerequisiteIdentifier) ||
		strings.Contains(textToPtrValue(released.PendingHandoffNote), "release hidden project") {
		t.Fatalf("persisted handoff note named the private prerequisite: %q", released.PendingHandoffNote.String)
	}

	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, relayURLParam("GET", nil, map[string]string{"id": f.issueID}))
	if body := w.Body.String(); strings.Contains(body, prerequisiteIdentifier) || strings.Contains(body, "release hidden project") {
		t.Fatalf("relay detail leaked the private prerequisite: %s", body)
	}
	board := listWorkspaceRelays(t, testUserID, testWorkspaceID, "")
	if body := board.Body.String(); strings.Contains(body, prerequisiteIdentifier) || strings.Contains(body, "release hidden project") {
		t.Fatalf("relay board leaked the private prerequisite: %s", body)
	}
}

// A prerequisite relay can be approved while its issue stays open (its own
// full test accepted as-is, say). Releasing a dependent from that state is
// already exemption territory, but the run must also be able to finish its own
// rounds: its later stages are dispatched as ordinary relay stages, and the
// plain issue-status blocker gate would otherwise refuse reviewing(r1) and
// leave the run stuck at a stage with no task.
func TestIssueRelayDependencyReleasesAndFinishesLaterStages(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	upstream := newRelayFixture(t)
	downstream := newRelayFixture(t)
	linkRelayBlocker(t, downstream.issueID, upstream.issueID)

	// The prerequisite's relay is approved while its issue is still open.
	upstream.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', revision = revision + 1 WHERE issue_id = $1`, upstream.issueID)
	dbfx.Exec(t, `UPDATE issue SET status = 'in_progress' WHERE id = $1`, upstream.issueID)

	started := startRelayWaiting(t, downstream, true)
	if started.Run.Stage != issuerelay.StageCoding {
		t.Fatalf("downstream relay = %q, want coding", started.Run.Stage)
	}

	// coding(r1) -> reviewing(r1)
	completeRelayTask(t, uuidToString(downstream.run(t).ActiveTaskID), "implemented")
	run := downstream.run(t)
	if run.Stage != issuerelay.StageReviewing {
		t.Fatalf("after coding the run is %q, want reviewing", run.Stage)
	}
	if !run.ActiveTaskID.Valid {
		t.Fatalf("reviewing was not dispatched: %+v", run)
	}

	// reviewing(r1) -> full_testing(r1)
	completeRelayTask(t, uuidToString(downstream.latestTaskFor(t, downstream.reviewerID).ID), "VERDICT: APPROVE")
	run = downstream.run(t)
	if run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("after review the run is %q, want full_testing (blocked: %q)", run.Stage, run.BlockedReason.String)
	}
	if !run.ActiveTaskID.Valid {
		t.Fatalf("full testing was not dispatched: %+v", run)
	}

	// full_testing(r1) -> approved
	completeRelayTask(t, uuidToString(downstream.latestTaskFor(t, downstream.coderID).ID), "FULL_TEST: PASS\nall green")
	if run := downstream.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("after full test the run is %q, want approved", run.Stage)
	}
}

// An unready direct prerequisite still stops the relay's own later stage: the
// exemption covers approved-but-open prerequisites, not "whatever the gate
// said before".
func TestIssueRelayDependencyStillStopsOnAnUnreadyBlocker(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	blocker := dbfx.Issue(t, "unready relay dependency blocker")
	f.start(t, false, "")

	// Adding the edge after the release is how a prerequisite regresses: the
	// run is already working a stage when the new blocker appears.
	linkRelayBlocker(t, f.issueID, blocker)

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	run := f.run(t)
	if run.Stage != issuerelay.StageFailed {
		t.Fatalf("run = %q, want failed after a dispatch refused for an unready blocker", run.Stage)
	}
	if !strings.Contains(run.BlockedReason.String, "blockers") {
		t.Fatalf("blocked_reason = %q, want the dispatch failure", run.BlockedReason.String)
	}
	if n := f.taskCountFor(t, f.reviewerID); n != 0 {
		t.Fatalf("dispatch past an unready blocker created %d reviewer tasks", n)
	}
}

// A dispatch that fails after its stage transition commits must not leave the
// run sitting at the new stage with no task: nothing would ever move it, and
// the panel would show progress that no agent is making. It becomes failed
// with the reason recorded, and Resume reopens the stage.
func TestRelayDispatchFailureLandsTheRunInFailed(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")

	// Moving the issue into Triage between rounds is a real dispatch refusal
	// that the stage transition cannot foresee.
	dbfx.Exec(t, `UPDATE issue SET triage_state = 'pending' WHERE id = $1`, f.issueID)
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

	run := f.run(t)
	if run.Stage != issuerelay.StageFailed {
		t.Fatalf("run = %q, want failed", run.Stage)
	}
	if run.ActiveTaskID.Valid {
		t.Fatalf("failed run kept an active task: %s", uuidToString(run.ActiveTaskID))
	}
	if !strings.Contains(run.BlockedReason.String, "Dispatch failed") || !strings.Contains(run.LastSummary.String, "Dispatch failed") {
		t.Fatalf("failed run reason = %q / summary = %q", run.BlockedReason.String, run.LastSummary.String)
	}

	// Once the cause is gone, Resume reopens the stage it was working.
	dbfx.Exec(t, `UPDATE issue SET triage_state = NULL WHERE id = $1`, f.issueID)
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume failed relay: %d %s", w.Code, w.Body.String())
	}
	reopened := f.run(t)
	if reopened.Stage != issuerelay.StageReviewing || !reopened.ActiveTaskID.Valid {
		t.Fatalf("reopened run = %q active=%s, want reviewing with a task", reopened.Stage, uuidToString(reopened.ActiveTaskID))
	}
	if reopened.BlockedReason.Valid {
		t.Fatalf("reopened run kept the block: %q", reopened.BlockedReason.String)
	}
}

// Every path that closes an issue (or removes a blocked_by edge in batch)
// releases queued dependent relays so they do not stall after their
// prerequisites finish.
func TestIssueRelayDependencyBatchAndClosePathsRelease(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("batch update status closes prerequisite", func(t *testing.T) {
		f := newRelayFixture(t)
		blocker := dbfx.Issue(t, "batch close prerequisite")
		linkRelayBlocker(t, f.issueID, blocker)
		if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
		}

		req := newRequest(http.MethodPost, "/api/issues/batch-update", map[string]any{
			"issue_ids": []string{blocker},
			"updates":   map[string]any{"status": "done"},
		})
		testutil.Call(t, testHandler.BatchUpdateIssues, req).Want(http.StatusOK)

		if run := f.run(t); run.Stage != issuerelay.StageCoding {
			t.Fatalf("released relay = %q, want coding", run.Stage)
		}
		if n := f.taskCountFor(t, f.coderID); n != 1 {
			t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
		}
	})

	t.Run("batch update remove_blocked_by releases queued relay", func(t *testing.T) {
		f := newRelayFixture(t)
		blocker := dbfx.Issue(t, "batch remove blocker prerequisite")
		linkRelayBlocker(t, f.issueID, blocker)
		if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
		}

		req := newRequest(http.MethodPost, "/api/issues/batch-update", map[string]any{
			"issue_ids": []string{f.issueID},
			"updates":   map[string]any{"remove_blocked_by": []string{blocker}},
		})
		testutil.Call(t, testHandler.BatchUpdateIssues, req).Want(http.StatusOK)

		if run := f.run(t); run.Stage != issuerelay.StageCoding {
			t.Fatalf("released relay = %q, want coding", run.Stage)
		}
		if n := f.taskCountFor(t, f.coderID); n != 1 {
			t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
		}
	})

	t.Run("merged pull request auto-complete releases dependent relay", func(t *testing.T) {
		f := newRelayFixture(t)
		blocker := dbfx.Issue(t, "pr auto-complete prerequisite")
		linkRelayBlocker(t, f.issueID, blocker)
		if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
		}

		linkMergedGitHubPRForTest(t, blocker, "relay-dep-release")
		testHandler.maybeAutoCompleteIssue(ctx, parseUUID(testWorkspaceID), parseUUID(blocker), nil)

		if run := f.run(t); run.Stage != issuerelay.StageCoding {
			t.Fatalf("released relay = %q, want coding", run.Stage)
		}
		if n := f.taskCountFor(t, f.coderID); n != 1 {
			t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
		}
	})

	t.Run("SetProjectWorkflow remap to done releases dependent relay", func(t *testing.T) {
		f := newRelayFixture(t)
		projectID := createWorkflowTestProject(t, "relay remap project "+workflowTestSuffix())
		wfA := createTestWorkflow(t, "relay-remap-a-"+workflowTestSuffix(), "in_review")
		wfB := createTestWorkflow(t, "relay-remap-b-"+workflowTestSuffix(), "todo")
		setProjectWorkflow(t, projectID, map[string]any{"workflow_id": wfA.ID}).Want(http.StatusOK)

		blocker := dbfx.Issue(t, "workflow remap prerequisite", testutil.Cols{"project_id": projectID, "status": "in_review"})
		linkRelayBlocker(t, f.issueID, blocker)
		if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
		}

		setProjectWorkflow(t, projectID, map[string]any{
			"workflow_id":    wfB.ID,
			"status_mapping": map[string]string{"in_review": "done"},
		}).Want(http.StatusOK)

		if run := f.run(t); run.Stage != issuerelay.StageCoding {
			t.Fatalf("released relay = %q, want coding", run.Stage)
		}
		if n := f.taskCountFor(t, f.coderID); n != 1 {
			t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
		}
	})

	t.Run("UpdateIssueWorkflow remap to done releases dependent relay", func(t *testing.T) {
		f := newRelayFixture(t)
		projectID := createWorkflowTestProject(t, "relay wf update project "+workflowTestSuffix())
		wf := createTestWorkflow(t, "relay-wf-update-"+workflowTestSuffix(), "in_review")
		setProjectWorkflow(t, projectID, map[string]any{"workflow_id": wf.ID}).Want(http.StatusOK)

		blocker := dbfx.Issue(t, "workflow update remap prerequisite", testutil.Cols{"project_id": projectID, "status": "in_review"})
		linkRelayBlocker(t, f.issueID, blocker)
		if out := startRelayWaiting(t, f, true); out.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("started relay = %q, want queued_dependency", out.Run.Stage)
		}

		req := withURLParam(workflowRequest(http.MethodPut, "/api/issue-workflows/"+wf.ID, map[string]any{
			"name":           wf.Name,
			"steps":          statusSteps("backlog", "todo", "blocked"),
			"status_mapping": map[string]string{"in_review": "done"},
		}), "id", wf.ID)
		testutil.Call(t, testHandler.UpdateIssueWorkflow, req).Want(http.StatusOK)

		if run := f.run(t); run.Stage != issuerelay.StageCoding {
			t.Fatalf("released relay = %q, want coding", run.Stage)
		}
		if n := f.taskCountFor(t, f.coderID); n != 1 {
			t.Fatalf("released relay dispatched %d coder tasks, want 1", n)
		}
	})
}

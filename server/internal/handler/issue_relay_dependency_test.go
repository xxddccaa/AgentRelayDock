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
	if out.Run.BlockedReason == nil || !strings.Contains(*out.Run.BlockedReason, relayBlockerIdentifier(t, blocker)) {
		t.Fatalf("blocked_reason = %v, want the waiting identifier", out.Run.BlockedReason)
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
	if released.BlockedReason.Valid {
		t.Fatalf("released run still records a blocked reason: %q", released.BlockedReason.String)
	}
}

// Without wait_for_blockers the start keeps the historical path: the run is
// created at coding, and the ordinary blocker admission still refuses to
// dispatch the coder while a prerequisite issue is open.
func TestIssueRelayStartWithoutWaitKeepsTheOrdinaryBlockerAdmission(t *testing.T) {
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

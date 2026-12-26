package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func getRelayQueueForTest(t *testing.T, wsID, query string) WorkspaceRelayQueueResponse {
	t.Helper()
	path := "/api/workspaces/" + wsID + "/relays/queue"
	if query != "" {
		path += "?" + query
	}
	req := testutil.WithURLParams(newRequest(http.MethodGet, path, nil), "id", wsID)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayQueue(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get relay queue: %d %s", w.Code, w.Body.String())
	}
	var out WorkspaceRelayQueueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode relay queue: %v", err)
	}
	return out
}

func reorderRelayQueueReq(wsID string, issueIDs []string) *http.Request {
	return testutil.WithURLParams(
		newRequest(http.MethodPost, "/api/workspaces/"+wsID+"/relays/queue/reorder", map[string]any{"issue_ids": issueIDs}),
		"id", wsID,
	)
}

func skipRelayQueueReq(wsID, issueID string) *http.Request {
	return testutil.WithURLParams(
		newRequest(http.MethodPost, "/api/workspaces/"+wsID+"/relays/queue/skip", map[string]any{"issue_id": issueID}),
		"id", wsID,
	)
}

func queueIssueIDs(items []RelayQueueItem) []string {
	ids := make([]string, len(items))
	for i, item := range items {
		ids[i] = item.IssueID
	}
	return ids
}

func TestIssueRelayQueueOrderAndProjectFilter(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	projA := dbfx.Project(t, "Queue proj A")
	projB := dbfx.Project(t, "Queue proj B")
	privateProj := dbfx.Project(t, "Queue private proj", testutil.Cols{"visibility": "private"})

	head := newRelayFixture(t)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projA, head.issueID)
	startRelayWaiting(t, head, false)

	itemA := newRelayFixture(t)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projA, itemA.issueID)
	linkRelayBlocker(t, itemA.issueID, head.issueID)
	startRelayWaiting(t, itemA, true)

	itemB := newRelayFixture(t)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projA, itemB.issueID)
	linkRelayBlocker(t, itemB.issueID, itemA.issueID)
	startRelayWaiting(t, itemB, true)

	otherProj := newRelayFixture(t)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projB, otherProj.issueID)
	startRelayWaiting(t, otherProj, false)

	approved := newRelayFixture(t)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projA, approved.issueID)
	startedApproved := startRelayWaiting(t, approved, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved' WHERE id = $1`, startedApproved.Run.ID)

	hiddenRun := newRelayFixture(t)
	startRelayWaiting(t, hiddenRun, false)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, privateProj, hiddenRun.issueID)

	outsider := dbfx.User(t, "Queue viewer", "queue-viewer@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")

	// Filter to projA: approved excluded, projB excluded, topological order head -> A -> B.
	got := getRelayQueueForTest(t, testWorkspaceID, "project_id="+projA)
	want := []string{head.issueID, itemA.issueID, itemB.issueID}
	if !reflect.DeepEqual(queueIssueIDs(got.Items), want) {
		t.Fatalf("queue order = %v, want %v", queueIssueIDs(got.Items), want)
	}
	if got.Items[0].Position != 1 || got.Items[0].CanReorder || got.Items[0].CanSkip {
		t.Fatalf("head flags unexpected: %+v", got.Items[0])
	}
	if got.Items[1].Position != 2 || !got.Items[1].CanReorder || !got.Items[1].CanSkip {
		t.Fatalf("itemA flags unexpected: %+v", got.Items[1])
	}
	if !reflect.DeepEqual(got.Items[1].BlockedByIssueIDs, []string{head.issueID}) {
		t.Fatalf("itemA blocked_by = %v, want [%s]", got.Items[1].BlockedByIssueIDs, head.issueID)
	}

	// Non-member of private project cannot see hiddenRun.
	req := testutil.WithURLParams(
		newRequestAsUser(outsider, http.MethodGet, "/api/workspaces/"+testWorkspaceID+"/relays/queue", nil),
		"id", testWorkspaceID,
	)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayQueue(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("outsider get queue: %d %s", w.Code, w.Body.String())
	}
	var outsiderOut WorkspaceRelayQueueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &outsiderOut); err != nil {
		t.Fatalf("decode outsider queue: %v", err)
	}
	for _, item := range outsiderOut.Items {
		if item.IssueID == hiddenRun.issueID {
			t.Fatalf("private project relay leaked to outsider: %+v", item)
		}
	}

	// Invalid project_id returns 400.
	badReq := testutil.WithURLParams(
		newRequest(http.MethodGet, "/api/workspaces/"+testWorkspaceID+"/relays/queue?project_id=not-a-uuid", nil),
		"id", testWorkspaceID,
	)
	badW := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayQueue(badW, badReq)
	if badW.Code != http.StatusBadRequest {
		t.Fatalf("invalid project_id status = %d, want 400", badW.Code)
	}
}

func TestIssueRelayQueueReorderRewritesChainAndAnchorsHead(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	proj := dbfx.Project(t, "Queue reorder proj")
	head := newRelayFixture(t)
	a := newRelayFixture(t)
	b := newRelayFixture(t)
	c := newRelayFixture(t)
	for _, f := range []relayFixture{head, a, b, c} {
		dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, proj, f.issueID)
	}

	startRelayWaiting(t, head, false)
	linkRelayBlocker(t, a.issueID, head.issueID)
	startRelayWaiting(t, a, true)
	linkRelayBlocker(t, b.issueID, a.issueID)
	startRelayWaiting(t, b, true)
	linkRelayBlocker(t, c.issueID, b.issueID)
	startRelayWaiting(t, c, true)
	dbfx.Cleanup(t, `DELETE FROM issue_blocker WHERE workspace_id = $1 AND issue_id IN ($2, $3, $4)`, testWorkspaceID, a.issueID, b.issueID, c.issueID)

	var mu sync.Mutex
	targetSet := map[string]bool{a.issueID: true, b.issueID: true, c.issueID: true}
	updatedEvents := make([]string, 0, 3)
	testHandler.Bus.Subscribe(protocol.EventIssueRelayUpdated, func(e events.Event) {
		if payload, ok := e.Payload.(map[string]any); ok {
			if id, ok := payload["issue_id"].(string); ok && targetSet[id] {
				mu.Lock()
				updatedEvents = append(updatedEvents, id)
				mu.Unlock()
			}
		}
	})

	// Reorder [c, a, b] while head stays coding.
	w := httptest.NewRecorder()
	testHandler.ReorderWorkspaceRelayQueue(w, reorderRelayQueueReq(testWorkspaceID, []string{c.issueID, a.issueID, b.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("reorder queue: %d %s", w.Code, w.Body.String())
	}

	got := getRelayQueueForTest(t, testWorkspaceID, "project_id="+proj)
	want := []string{head.issueID, c.issueID, a.issueID, b.issueID}
	if !reflect.DeepEqual(queueIssueIDs(got.Items), want) {
		t.Fatalf("after reorder order = %v, want %v", queueIssueIDs(got.Items), want)
	}

	// Verify exact blocked_by edges: head <- c <- a <- b.
	if !reflect.DeepEqual(got.Items[1].BlockedByIssueIDs, []string{head.issueID}) {
		t.Fatalf("c blocked_by = %v, want [%s]", got.Items[1].BlockedByIssueIDs, head.issueID)
	}
	if !reflect.DeepEqual(got.Items[2].BlockedByIssueIDs, []string{c.issueID}) {
		t.Fatalf("a blocked_by = %v, want [%s]", got.Items[2].BlockedByIssueIDs, c.issueID)
	}
	if !reflect.DeepEqual(got.Items[3].BlockedByIssueIDs, []string{a.issueID}) {
		t.Fatalf("b blocked_by = %v, want [%s]", got.Items[3].BlockedByIssueIDs, a.issueID)
	}

	mu.Lock()
	gotEvents := len(updatedEvents)
	mu.Unlock()
	if gotEvents < 3 {
		t.Fatalf("expected issue_relay:updated events for reordered issues, got %d", gotEvents)
	}
}

func TestIssueRelayQueueReorderRejectsInvalidInputs(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	head := newRelayFixture(t)
	startRelayWaiting(t, head, false)

	a := newRelayFixture(t)
	b := newRelayFixture(t)
	linkRelayBlocker(t, a.issueID, head.issueID)
	startRelayWaiting(t, a, true)
	linkRelayBlocker(t, b.issueID, a.issueID)
	startRelayWaiting(t, b, true)

	b2 := newRelayFixture(t)
	b2Start := startRelayWaiting(t, b2, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked' WHERE id = $1`, b2Start.Run.ID)

	noRelay := dbfx.Issue(t, "Issue without relay")
	foreignWS := dbfx.Workspace(t, "Queue foreign ws", "queue-foreign-ws")
	foreignIssue := dbfx.Issue(t, "Foreign issue", testutil.Cols{"workspace_id": foreignWS})

	cases := []struct {
		name string
		ids  []string
		want int
	}{
		{"empty", []string{}, http.StatusBadRequest},
		{"duplicate", []string{a.issueID, a.issueID}, http.StatusBadRequest},
		{"active head", []string{head.issueID, a.issueID}, http.StatusConflict},
		{"b2_blocked", []string{b2.issueID, a.issueID}, http.StatusConflict},
		{"no relay", []string{noRelay, a.issueID}, http.StatusConflict},
		{"foreign workspace", []string{foreignIssue, a.issueID}, http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			testHandler.ReorderWorkspaceRelayQueue(w, reorderRelayQueueReq(testWorkspaceID, tc.ids))
			if w.Code != tc.want {
				t.Fatalf("%s: status = %d %s, want %d", tc.name, w.Code, w.Body.String(), tc.want)
			}
		})
	}

	// Cycle check with external issue: c -> ext -> d; reordering [d, c] would form d -> c -> ext -> d.
	c := newRelayFixture(t)
	d := newRelayFixture(t)
	ext := dbfx.Issue(t, "External blocker")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'paused' WHERE issue_id = $1`, c.issueID)
	startRelayWaiting(t, c, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'paused' WHERE issue_id = $1`, c.issueID)
	linkRelayBlocker(t, ext, c.issueID)
	linkRelayBlocker(t, d.issueID, ext)
	startRelayWaiting(t, d, true)

	w := httptest.NewRecorder()
	testHandler.ReorderWorkspaceRelayQueue(w, reorderRelayQueueReq(testWorkspaceID, []string{d.issueID, c.issueID}))
	if w.Code != http.StatusConflict {
		t.Fatalf("cycle reorder status = %d %s, want 409", w.Code, w.Body.String())
	}
}

func TestIssueRelayQueueSkipReconnectsAndReleasesNext(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	// Case 1: Skip a b2_blocked head with a pending B2 decision -> pauses it, keeps
	// B2 pending, detaches and releases downstream queued B into coding.
	a := newRelayFixture(t)
	aStart := startRelayWaiting(t, a, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked', active_task_id = NULL WHERE id = $1`, aStart.Run.ID)
	decisionID := dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":              uuid.NewString(),
		"relay_run_id":    aStart.Run.ID,
		"workspace_id":    testWorkspaceID,
		"issue_id":        a.issueID,
		"round":           1,
		"category":        "b2",
		"title":           "Keep this redline pending",
		"context_summary": "Needs human approval",
		"options_json":    `[{"id":"A","label":"Proceed","recommended":true}]`,
		"status":          "pending",
	})

	b := newRelayFixture(t)
	linkRelayBlocker(t, b.issueID, a.issueID)
	startRelayWaiting(t, b, true)

	c := newRelayFixture(t)
	linkRelayBlocker(t, c.issueID, b.issueID)
	startRelayWaiting(t, c, true)

	w := httptest.NewRecorder()
	testHandler.SkipWorkspaceRelayQueueItem(w, skipRelayQueueReq(testWorkspaceID, a.issueID))
	if w.Code != http.StatusOK {
		t.Fatalf("skip b2_blocked: %d %s", w.Code, w.Body.String())
	}
	var skipResp SkipWorkspaceRelayQueueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &skipResp); err != nil {
		t.Fatalf("decode skip response: %v", err)
	}
	if skipResp.SkippedIssueID != a.issueID || skipResp.SkippedStage != issuerelay.StagePaused {
		t.Fatalf("skip response target unexpected: %+v", skipResp)
	}
	if !reflect.DeepEqual(skipResp.ReconnectedIDs, []string{b.issueID}) {
		t.Fatalf("reconnected = %v, want [%s]", skipResp.ReconnectedIDs, b.issueID)
	}
	if !reflect.DeepEqual(skipResp.ReleasedIDs, []string{b.issueID}) {
		t.Fatalf("released = %v, want [%s]", skipResp.ReleasedIDs, b.issueID)
	}

	var aStage, aPausedFrom string
	dbfx.QueryRow(t, `SELECT stage, COALESCE(paused_from_stage, '') FROM issue_relay_run WHERE issue_id = $1`, a.issueID).Scan(&aStage, &aPausedFrom)
	if aStage != issuerelay.StagePaused || aPausedFrom != issuerelay.StageB2Blocked {
		t.Fatalf("a run = stage %q paused_from %q, want paused / b2_blocked", aStage, aPausedFrom)
	}
	var dStatus string
	dbfx.QueryRow(t, `SELECT status FROM issue_relay_decision WHERE id = $1`, decisionID).Scan(&dStatus)
	if dStatus != issuerelay.StatusPending {
		t.Fatalf("pending B2 decision was mutated to %q", dStatus)
	}

	var bStage string
	dbfx.QueryRow(t, `SELECT stage FROM issue_relay_run WHERE issue_id = $1`, b.issueID).Scan(&bStage)
	if bStage != issuerelay.StageCoding {
		t.Fatalf("b stage = %q, want coding", bStage)
	}
	var cStage string
	dbfx.QueryRow(t, `SELECT stage FROM issue_relay_run WHERE issue_id = $1`, c.issueID).Scan(&cStage)
	if cStage != issuerelay.StageQueuedDependency {
		t.Fatalf("c stage = %q, want queued_dependency", cStage)
	}

	// Case 2: Skip a failed middle item -> reconnects tail to head, tail stays queued.
	head := newRelayFixture(t)
	startRelayWaiting(t, head, false)

	mid := newRelayFixture(t)
	linkRelayBlocker(t, mid.issueID, head.issueID)
	midStart := startRelayWaiting(t, mid, true)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'failed' WHERE id = $1`, midStart.Run.ID)

	tail := newRelayFixture(t)
	linkRelayBlocker(t, tail.issueID, mid.issueID)
	startRelayWaiting(t, tail, true)

	w2 := httptest.NewRecorder()
	testHandler.SkipWorkspaceRelayQueueItem(w2, skipRelayQueueReq(testWorkspaceID, mid.issueID))
	if w2.Code != http.StatusOK {
		t.Fatalf("skip failed middle: %d %s", w2.Code, w2.Body.String())
	}
	var skipMid SkipWorkspaceRelayQueueResponse
	if err := json.Unmarshal(w2.Body.Bytes(), &skipMid); err != nil {
		t.Fatalf("decode skip mid: %v", err)
	}
	if len(skipMid.ReleasedIDs) != 0 {
		t.Fatalf("tail should remain queued behind head, got released = %v", skipMid.ReleasedIDs)
	}
	blockers, err := testHandler.loadRelayBlockers(context.Background(), parseUUID(testWorkspaceID), parseUUID(tail.issueID))
	if err != nil {
		t.Fatalf("load tail blockers: %v", err)
	}
	if len(blockers) != 1 || uuidToString(blockers[0].ID) != head.issueID {
		t.Fatalf("tail blockers = %+v, want [%s]", blockers, head.issueID)
	}

	// Case 3: Refuses skipping an actively running head.
	w3 := httptest.NewRecorder()
	testHandler.SkipWorkspaceRelayQueueItem(w3, skipRelayQueueReq(testWorkspaceID, head.issueID))
	if w3.Code != http.StatusConflict {
		t.Fatalf("skip coding head status = %d %s, want 409", w3.Code, w3.Body.String())
	}
}

func TestIssueRelayQueueSkipIgnoresHiddenPrivateDependents(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	privateProj := dbfx.Project(t, "Skip hidden dependent proj", testutil.Cols{"visibility": "private"})
	outsider := dbfx.User(t, "Skip outsider", "skip-outsider@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")

	// Visible target paused/queued; blocks both a visible dependent and a private-project dependent.
	target := newRelayFixture(t)
	targetStart := startRelayWaiting(t, target, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked', active_task_id = NULL WHERE id = $1`, targetStart.Run.ID)

	visibleDep := newRelayFixture(t)
	linkRelayBlocker(t, visibleDep.issueID, target.issueID)
	startRelayWaiting(t, visibleDep, true)

	hiddenDep := newRelayFixture(t)
	linkRelayBlocker(t, hiddenDep.issueID, target.issueID)
	startRelayWaiting(t, hiddenDep, true)
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, privateProj, hiddenDep.issueID)

	var hiddenRevBefore int32
	dbfx.QueryRow(t, `SELECT revision FROM issue WHERE id = $1`, hiddenDep.issueID).Scan(&hiddenRevBefore)

	// Non-member skips the visible target.
	req := testutil.WithURLParams(
		newRequestAsUser(outsider, http.MethodPost, "/api/workspaces/"+testWorkspaceID+"/relays/queue/skip", map[string]any{"issue_id": target.issueID}),
		"id", testWorkspaceID,
	)
	w := httptest.NewRecorder()
	testHandler.SkipWorkspaceRelayQueueItem(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("outsider skip visible target: %d %s", w.Code, w.Body.String())
	}
	var resp SkipWorkspaceRelayQueueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode skip response: %v", err)
	}

	if !reflect.DeepEqual(resp.ReconnectedIDs, []string{visibleDep.issueID}) {
		t.Fatalf("reconnected_issue_ids = %v, want [%s]", resp.ReconnectedIDs, visibleDep.issueID)
	}
	if !reflect.DeepEqual(resp.ReleasedIDs, []string{visibleDep.issueID}) {
		t.Fatalf("released_issue_ids = %v, want [%s]", resp.ReleasedIDs, visibleDep.issueID)
	}
	for _, item := range resp.Items {
		if item.IssueID == hiddenDep.issueID {
			t.Fatalf("private dependent leaked in queue items: %+v", item)
		}
	}

	// Hidden dependent must remain untouched: still queued_dependency, still blocked by target, same revision, no active task.
	var hiddenStage string
	var hiddenTaskID *string
	dbfx.QueryRow(t, `SELECT stage, active_task_id::text FROM issue_relay_run WHERE issue_id = $1`, hiddenDep.issueID).Scan(&hiddenStage, &hiddenTaskID)
	if hiddenStage != issuerelay.StageQueuedDependency || hiddenTaskID != nil {
		t.Fatalf("hidden dependent run mutated: stage=%q active_task_id=%v", hiddenStage, hiddenTaskID)
	}
	var hiddenRevAfter int32
	dbfx.QueryRow(t, `SELECT revision FROM issue WHERE id = $1`, hiddenDep.issueID).Scan(&hiddenRevAfter)
	if hiddenRevAfter != hiddenRevBefore {
		t.Fatalf("hidden dependent revision mutated: before=%d after=%d", hiddenRevBefore, hiddenRevAfter)
	}
	var blockerCount int
	dbfx.QueryRow(t, `SELECT count(*) FROM issue_blocker WHERE workspace_id = $1 AND issue_id = $2 AND blocker_issue_id = $3`,
		testWorkspaceID, hiddenDep.issueID, target.issueID).Scan(&blockerCount)
	if blockerCount != 1 {
		t.Fatalf("hidden dependent blocker edge removed: count=%d, want 1", blockerCount)
	}
}

func TestIssueRelayQueueExcludesClosedNonActiveRuns(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Add(-time.Hour)

	closedStages := []struct {
		issueStatus string
		runStage    string
	}{
		{"done", issuerelay.StagePaused},
		{"cancelled", issuerelay.StagePaused},
		{"done", issuerelay.StageFailed},
		{"cancelled", issuerelay.StageB2Blocked},
		{"done", issuerelay.StageQueuedDependency},
		{"cancelled", issuerelay.StageQueuedDependency},
	}
	excluded := make(map[string]struct{}, len(closedStages))
	for i, tc := range closedStages {
		issueID := dbfx.Issue(t, "queue closed "+tc.issueStatus+" "+tc.runStage, testutil.Cols{
			"workspace_id": f.workspaceID,
			"status":       tc.issueStatus,
		})
		runID := insertWorkspaceRelayRun(t, f, issueID, tc.runStage, now.Add(time.Duration(i)*time.Minute))
		if tc.runStage == issuerelay.StagePaused || tc.runStage == issuerelay.StageB2Blocked {
			insertWorkspaceRelayDecision(t, f, issueID, runID, issuerelay.DecisionB2, issuerelay.StatusPending, "closed redline", now)
		}
		excluded[issueID] = struct{}{}
	}

	doneCoding := dbfx.Issue(t, "queue done coding active head", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	cancelledReviewing := dbfx.Issue(t, "queue cancelled reviewing active head", testutil.Cols{"workspace_id": f.workspaceID, "status": "cancelled"})
	openPaused := dbfx.Issue(t, "queue open paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	openB2 := dbfx.Issue(t, "queue open b2", testutil.Cols{"workspace_id": f.workspaceID, "status": "todo"})
	openQueued := dbfx.Issue(t, "queue open queued", testutil.Cols{"workspace_id": f.workspaceID, "status": "todo"})

	insertWorkspaceRelayRun(t, f, doneCoding, issuerelay.StageCoding, now)
	insertWorkspaceRelayRun(t, f, cancelledReviewing, issuerelay.StageReviewing, now)
	insertWorkspaceRelayRun(t, f, openPaused, issuerelay.StagePaused, now)
	openB2Run := insertWorkspaceRelayRun(t, f, openB2, issuerelay.StageB2Blocked, now)
	insertWorkspaceRelayRun(t, f, openQueued, issuerelay.StageQueuedDependency, now)
	insertWorkspaceRelayDecision(t, f, openB2, openB2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "open redline", now)

	got := getRelayQueueForTest(t, f.workspaceID, "")
	wantPresent := map[string]bool{
		doneCoding:         true,
		cancelledReviewing: true,
		openPaused:         true,
		openB2:             true,
		openQueued:         true,
	}
	if len(got.Items) != len(wantPresent) {
		t.Fatalf("queue items = %d (%v), want %d active/open rows", len(got.Items), queueIssueIDs(got.Items), len(wantPresent))
	}
	for _, item := range got.Items {
		if _, skip := excluded[item.IssueID]; skip {
			t.Fatalf("closed non-active relay leaked into queue: %+v", item)
		}
		if !wantPresent[item.IssueID] {
			t.Fatalf("unexpected relay in queue: %+v", item)
		}
		switch item.IssueID {
		case doneCoding:
			if item.IssueStatus != "done" || item.Stage != issuerelay.StageCoding {
				t.Fatalf("closed active head = %+v, want done coding head retained", item)
			}
		case cancelledReviewing:
			if item.IssueStatus != "cancelled" || item.Stage != issuerelay.StageReviewing {
				t.Fatalf("closed active head = %+v, want cancelled reviewing head retained", item)
			}
		}
	}
}

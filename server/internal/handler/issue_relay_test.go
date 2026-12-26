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
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// relayFixture is one issue with a coder, a reviewer, a lead and the relay
// state the test drives through the real handlers.
type relayFixture struct {
	issueID             string
	coderID, reviewerID string
	leadID              string
	runtimeID           string
}

func newRelayFixture(t *testing.T) relayFixture {
	t.Helper()
	// Two fixtures in one test share the workspace, so every name carries a
	// suffix that keeps the workspace-unique rows distinct.
	suffix := uuid.NewString()[:8]
	runtimeID := dbfx.Runtime(t, "relay fixture runtime "+suffix, testutil.Cols{"workspace_id": testWorkspaceID})
	f := relayFixture{
		issueID:    dbfx.Issue(t, "relay fixture issue "+suffix, testutil.Cols{"status": "in_progress"}),
		runtimeID:  runtimeID,
		coderID:    dbfx.Agent(t, "relay fixture coder "+suffix, runtimeID),
		reviewerID: dbfx.Agent(t, "relay fixture reviewer "+suffix, runtimeID),
		leadID:     dbfx.Agent(t, "relay fixture lead "+suffix, runtimeID),
	}
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM inbox_item WHERE issue_id = $1`, f.issueID)
		dbfx.Exec(t, `DELETE FROM issue_relay_submission WHERE issue_id = $1`, f.issueID)
		dbfx.Exec(t, `DELETE FROM issue_relay_decision WHERE issue_id = $1`, f.issueID)
		dbfx.Exec(t, `DELETE FROM issue_relay_run WHERE issue_id = $1`, f.issueID)
		dbfx.Exec(t, `DELETE FROM agent_task_queue WHERE issue_id = $1`, f.issueID)
		dbfx.Exec(t, `DELETE FROM issue WHERE id = $1`, f.issueID)
	})
	return f
}

// relayURLParam builds a request whose chi params are set, as the router would.
func relayURLParam(method string, body any, params map[string]string) *http.Request {
	req := newRequest(method, "/api/issues/x/relay", body)
	rctx := chi.NewRouteContext()
	for k, v := range params {
		rctx.URLParams.Add(k, v)
	}
	return req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
}

type relayCallResponse struct {
	Run       RelayRunResponse        `json:"run"`
	Decisions []RelayDecisionResponse `json:"decisions"`
}

func (f relayFixture) start(t *testing.T, withLead bool, fullTestCmd string) relayCallResponse {
	t.Helper()
	body := map[string]any{
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"focused_test_cmd":  "go test ./internal/issuerelay/...",
		"full_test_cmd":     fullTestCmd,
	}
	if withLead {
		body["lead_agent_id"] = f.leadID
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

func (f relayFixture) run(t *testing.T) db.IssueRelayRun {
	t.Helper()
	run, err := testHandler.Queries.GetIssueRelayRunByIssue(context.Background(), parseUUID(f.issueID))
	if err != nil {
		t.Fatalf("load relay run: %v", err)
	}
	return run
}

func (f relayFixture) decisions(t *testing.T, runID string) []db.IssueRelayDecision {
	t.Helper()
	rows, err := testHandler.Queries.ListIssueRelayDecisionsByRun(context.Background(), parseUUID(runID))
	if err != nil {
		t.Fatalf("list decisions: %v", err)
	}
	return rows
}

func (f relayFixture) tasks(t *testing.T) []db.AgentTaskQueue {
	t.Helper()
	var ids []string
	rows, err := testPool.Query(context.Background(),
		`SELECT id::text FROM agent_task_queue WHERE issue_id = $1 ORDER BY created_at, id`, f.issueID)
	if err != nil {
		t.Fatalf("list task ids: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scan task id: %v", err)
		}
		ids = append(ids, id)
	}
	out := make([]db.AgentTaskQueue, 0, len(ids))
	for _, id := range ids {
		task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(id))
		if err != nil {
			t.Fatalf("load task %s: %v", id, err)
		}
		out = append(out, task)
	}
	return out
}

// latestTaskFor returns the newest task of one agent.
func (f relayFixture) latestTaskFor(t *testing.T, agentID string) db.AgentTaskQueue {
	t.Helper()
	var found db.AgentTaskQueue
	for _, task := range f.tasks(t) {
		if uuidToString(task.AgentID) == agentID {
			found = task
		}
	}
	if !found.ID.Valid {
		t.Fatalf("no task for agent %s", agentID)
	}
	return found
}

// taskCountFor counts every task ever queued for one agent on this issue.
func (f relayFixture) taskCountFor(t *testing.T, agentID string) int {
	t.Helper()
	n := 0
	for _, task := range f.tasks(t) {
		if uuidToString(task.AgentID) == agentID {
			n++
		}
	}
	return n
}

func (f relayFixture) liveTasks(t *testing.T) int {
	t.Helper()
	n := 0
	for _, task := range f.tasks(t) {
		switch task.Status {
		case "queued", "deferred", "dispatched", "running", "waiting_local_directory":
			n++
		}
	}
	return n
}

// complete marks taskID running and delivers its successful terminal callback.
func completeRelayTask(t *testing.T, taskID, output string) {
	t.Helper()
	markRelayTaskRunning(t, taskID)
	if w := completeTaskViaHandler(t, taskID, output); w.Code != http.StatusOK {
		t.Fatalf("complete task: %d %s", w.Code, w.Body.String())
	}
}

func failRelayTask(t *testing.T, taskID, errMsg string) {
	t.Helper()
	markRelayTaskRunning(t, taskID)
	if w := failTaskViaHandler(t, taskID); w.Code != http.StatusOK {
		t.Fatalf("fail task: %d %s", w.Code, w.Body.String())
	}
}

func markRelayTaskRunning(t *testing.T, taskID string) {
	t.Helper()
	// A task starts once: a second call must not move its start past comments
	// the running task already posted.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'running', started_at = COALESCE(started_at, now()) WHERE id = $1`, taskID)
}

// relayInboxCount counts the blocked-relay notices this issue produced.
func (f relayFixture) relayInboxCount(t *testing.T) int {
	t.Helper()
	var n int
	dbfx.QueryRow(t,
		`SELECT count(*) FROM inbox_item WHERE issue_id = $1 AND type = 'relay_b2_blocked'`, f.issueID).Scan(&n)
	return n
}

func (f relayFixture) resolve(t *testing.T, decisionID string, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", body,
		map[string]string{"id": f.issueID, "decisionId": decisionID}))
	return w
}

func TestIssueRelayStartDispatchesCodingAndRejectsASecondStart(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)

	out := f.start(t, false, "")
	if out.Run.Stage != issuerelay.StageCoding || out.Run.Round != 1 || out.Run.ActiveTaskID == nil {
		t.Fatalf("run after start = %+v", out.Run)
	}
	coderTask := f.latestTaskFor(t, f.coderID)
	if uuidToString(coderTask.ID) != *out.Run.ActiveTaskID {
		t.Fatalf("active task %q is not the coder's task %q", *out.Run.ActiveTaskID, uuidToString(coderTask.ID))
	}
	if coderTask.ForceFreshSession {
		t.Fatal("round 1 must resume the coder's session, not reset it")
	}
	if coderTask.HandoffNote.String == "" {
		t.Fatal("the first round must carry its start note")
	}

	// The issue now belongs to the coder, which is what binds its tasks.
	var assignee string
	dbfx.QueryRow(t, `SELECT assignee_id::text FROM issue WHERE id = $1`, f.issueID).Scan(&assignee)
	if assignee != f.coderID {
		t.Fatalf("issue assignee = %s, want the coder %s", assignee, f.coderID)
	}

	w := httptest.NewRecorder()
	testHandler.StartIssueRelay(w, relayURLParam("POST", map[string]any{
		"coder_agent_id": f.coderID, "reviewer_agent_id": f.reviewerID,
	}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusConflict {
		t.Fatalf("second start: %d %s, want 409", w.Code, w.Body.String())
	}

	// Completing the coding run hands the same round to the reviewer.
	completeRelayTask(t, uuidToString(coderTask.ID), "implemented")
	run := f.run(t)
	if run.Stage != issuerelay.StageReviewing || run.Round != 1 {
		t.Fatalf("after coding: stage=%s round=%d", run.Stage, run.Round)
	}
	if reviewerTask := f.latestTaskFor(t, f.reviewerID); reviewerTask.ForceFreshSession {
		t.Fatal("round 1 review must resume, not reset, the reviewer's session")
	}

	// A replayed callback is a 200 that changes nothing: same stage, one task.
	before := f.liveTasks(t)
	if w := completeTaskViaHandler(t, uuidToString(coderTask.ID), "implemented"); w.Code != http.StatusOK {
		t.Fatalf("replayed complete: %d %s", w.Code, w.Body.String())
	}
	if after := f.liveTasks(t); after != before {
		t.Fatalf("replayed callback changed the task set: %d -> %d", before, after)
	}
	if replayed := f.run(t); replayed.Stage != issuerelay.StageReviewing || replayed.Revision != run.Revision {
		t.Fatalf("replayed callback advanced the run: %+v", replayed)
	}
}

// round 9 of the 10-round budget is the clean-slate review: every earlier round
// reuses the reviewer's session, round 9 does not.
func TestIssueRelayReviewerSessionResetsOnlyAtRoundNine(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")

	for round := 1; round <= 9; round++ {
		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || int(run.Round) != round {
			t.Fatalf("expected coding round %d, got %s round %d", round, run.Stage, run.Round)
		}
		completeRelayTask(t, uuidToString(run.ActiveTaskID), "round done")
		review := f.latestTaskFor(t, f.reviewerID)
		if got, want := review.ForceFreshSession, round == 9; got != want {
			t.Fatalf("review of round %d: force_fresh_session=%v, want %v", round, got, want)
		}
		if round == 9 {
			break
		}
		completeRelayTask(t, uuidToString(review.ID), "VERDICT: REVISE\n[A] tighten the loop")
	}
}

func TestIssueRelayRoundLimitBlocksWithB2AndNotifies(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	// Jump to the last round with its review in flight rather than replaying
	// nine rounds; the transition under test depends only on this state. The
	// starter coding task is settled first so only the seeded review is live.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *started.Run.ActiveTaskID)
	review := dbfx.Task(t, f.reviewerID, testutil.Cols{
		"issue_id": f.issueID, "runtime_id": f.runtimeID, "status": "queued",
	})
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'reviewing', round = 10, active_task_id = $2 WHERE issue_id = $1`,
		f.issueID, review)

	completeRelayTask(t, review, "VERDICT: REVISE\n[A] still wrong")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	if run.BlockedReason.String != "Limit reached: 10 rounds completed" {
		t.Fatalf("blocked_reason = %q", run.BlockedReason.String)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v", decisions)
	}
	if decisions[0].Title != "Limit reached: 10 rounds completed" {
		t.Fatalf("decision title = %q", decisions[0].Title)
	}
	if n := f.relayInboxCount(t); n != 1 {
		t.Fatalf("relay_b2_blocked inbox items = %d, want 1", n)
	}
	if f.liveTasks(t) != 0 {
		t.Fatalf("a blocked run must not leave a live task: %+v", f.tasks(t))
	}
}

func TestIssueRelayB1LeadDecidesAndAHumanCanOverride(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "")

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")

	run := f.run(t)
	if run.Stage != issuerelay.StageB1Pending {
		t.Fatalf("stage = %s, want b1_pending", run.Stage)
	}
	b1 := f.decisions(t, uuidToString(run.ID))
	if len(b1) != 1 || b1[0].Category != issuerelay.DecisionB1 || b1[0].Status != issuerelay.StatusPending {
		t.Fatalf("B1 decision = %+v", b1)
	}
	if opts := decodeRelayOptions(b1[0].OptionsJson); len(opts) != 2 || opts[1].ID != "B" || !opts[1].Recommended {
		t.Fatalf("B1 options = %+v", opts)
	}

	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID),
		"LEAD_DECISION: B\nRATIONALE: simplest option that meets the spec")

	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("after the lead: stage=%s round=%d", run.Stage, run.Round)
	}
	settled := f.decisions(t, uuidToString(run.ID))
	if settled[0].Status != issuerelay.StatusResolved || settled[0].DecisionSource.String != issuerelay.SourceLeadAgent || settled[0].ChosenOption.String != "B" {
		t.Fatalf("lead decision row = %+v", settled[0])
	}

	// A person disagrees with the lead: the B1 is overridden and the coder
	// starts another round with the human's choice.
	w := f.resolve(t, uuidToString(settled[0].ID), map[string]any{
		"chosen_option": "A", "resolution_note": "the map is bounded", "override": true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("override: %d %s", w.Code, w.Body.String())
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 3 {
		t.Fatalf("after override: stage=%s round=%d", run.Stage, run.Round)
	}
	overridden := f.decisions(t, uuidToString(run.ID))[0]
	if overridden.Status != issuerelay.StatusOverridden || overridden.ChosenOption.String != "A" || overridden.DecisionSource.String != issuerelay.SourceHuman {
		t.Fatalf("overridden decision = %+v", overridden)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, "in-memory map") || !strings.Contains(note, "the map is bounded") {
		t.Fatalf("coder handoff does not carry the human decision: %q", note)
	}
}

// A B1 while no lead is configured escalates straight to a human, because
// nobody else can make the call.
func TestIssueRelayB1WithoutLeadBlocksOnAHuman(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: REVISE\n[B1] pick a cache")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || f.relayInboxCount(t) != 1 {
		t.Fatalf("run = %s inbox = %d", run.Stage, f.relayInboxCount(t))
	}
	if n := f.taskCountFor(t, f.leadID); n != 0 {
		t.Fatalf("a B1 with no lead queued %d lead tasks", n)
	}
}

func TestIssueRelayB2BlocksUntilAHumanDecides(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: BLOCKED\n[B2] add a column to issue\nOption A: new migration\nOption B: reuse metadata\nRecommended: A")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
		t.Fatalf("run = %+v", run)
	}
	if f.relayInboxCount(t) != 1 {
		t.Fatalf("inbox = %d, want one relay_b2_blocked item", f.relayInboxCount(t))
	}
	decision := f.decisions(t, uuidToString(run.ID))[0]
	if decision.Category != issuerelay.DecisionB2 || decision.Status != issuerelay.StatusPending {
		t.Fatalf("decision = %+v", decision)
	}

	w := f.resolve(t, uuidToString(decision.ID), map[string]any{
		"chosen_option": "A", "resolution_note": "migration is approved",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("resolve B2: %d %s", w.Code, w.Body.String())
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("after B2: stage=%s round=%d", run.Stage, run.Round)
	}
	if run.BlockedReason.Valid {
		t.Fatalf("blocked_reason must clear when the run moves on: %q", run.BlockedReason.String)
	}
	resolved := f.decisions(t, uuidToString(run.ID))[0]
	if resolved.Status != issuerelay.StatusResolved || resolved.ChosenOption.String != "A" || resolved.ResolvedByActorType.String != "member" {
		t.Fatalf("resolved decision = %+v", resolved)
	}
	if f.latestTaskFor(t, f.coderID).ID.Valid == false {
		t.Fatal("the coder must get the next round")
	}
}

// A B2 raised because the budget ran out must still let the run continue: the
// person's decision raises the budget by exactly the round it starts.
func TestIssueRelayResolvingAnExhaustedRunRaisesTheBudgetByOne(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	// The starter coding task is done; a stale pending task would be refused by
	// the issue+agent single-pending-task rule when the decision dispatches.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *started.Run.ActiveTaskID)
	review := dbfx.Task(t, f.reviewerID, testutil.Cols{
		"issue_id": f.issueID, "runtime_id": f.runtimeID, "status": "queued",
	})
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'reviewing', round = 10, active_task_id = $2 WHERE issue_id = $1`,
		f.issueID, review)
	completeRelayTask(t, review, "VERDICT: REVISE\n[A] nope")

	run := f.run(t)
	decision := f.decisions(t, uuidToString(run.ID))[0]
	if w := f.resolve(t, uuidToString(decision.ID), map[string]any{"chosen_option": "continue"}); w.Code != http.StatusOK {
		t.Fatalf("resolve: %d %s", w.Code, w.Body.String())
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 11 || run.MaxTotalRounds != 11 {
		t.Fatalf("after an exhausted-run decision: stage=%s round=%d budget=%d", run.Stage, run.Round, run.MaxTotalRounds)
	}
}

func TestIssueRelayApprovalRunsFullTestAndLoopsOnFailure(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	run := f.run(t)
	if run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %s, want full_testing", run.Stage)
	}
	fullTest := f.latestTaskFor(t, f.coderID)
	if !strings.Contains(fullTest.HandoffNote.String, "make check") {
		t.Fatalf("full-test handoff lacks the command: %q", fullTest.HandoffNote.String)
	}

	// A failure returns to the 8+2 loop with a fresh coding round.
	completeRelayTask(t, uuidToString(fullTest.ID), "FULL_TEST: FAIL\nTestX failed after the fix")
	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("after a failed full test: stage=%s round=%d", run.Stage, run.Round)
	}

	// The next approval passes and the run finishes.
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "fixed")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "FULL_TEST: PASS\nall green")
	run = f.run(t)
	if run.Stage != issuerelay.StageApproved || f.liveTasks(t) != 0 {
		t.Fatalf("after PASS: stage=%s live tasks=%d", run.Stage, f.liveTasks(t))
	}

	// An approved run can be restarted from round 1.
	out := f.start(t, false, "make check")
	if out.Run.Stage != issuerelay.StageCoding || out.Run.Round != 1 {
		t.Fatalf("restart: %+v", out.Run)
	}
}

func TestIssueRelayFailsClosedWithoutAVerdict(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "looks fine to me!")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("unparseable review reached %s; it must never count as approval", run.Stage)
	}
}

func TestIssueRelayPauseFreezesTheRunAndResumeRedispatches(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	codingTask := *started.Run.ActiveTaskID

	w := httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StagePaused || run.PausedFromStage.String != issuerelay.StageCoding {
		t.Fatalf("paused run = %+v", run)
	}

	// The task that was already running finishes; a paused run ignores it.
	completeRelayTask(t, codingTask, "implemented")
	if after := f.run(t); after.Stage != issuerelay.StagePaused || after.Round != 1 {
		t.Fatalf("a paused run must ignore a terminal task: %+v", after)
	}

	w = httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.PausedFromStage.Valid {
		t.Fatalf("resumed run = %+v", run)
	}
	if run.ActiveTaskID.Valid == false || uuidToString(run.ActiveTaskID) == codingTask {
		t.Fatalf("resume must dispatch a new task: active=%v old=%s", run.ActiveTaskID, codingTask)
	}
	if f.liveTasks(t) != 1 {
		t.Fatalf("resume left %d live tasks, want exactly the redispatched one", f.liveTasks(t))
	}

	// Pausing again on a non-working stage is refused rather than guessed at.
	w = httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause coding again: %d %s", w.Code, w.Body.String())
	}
}

func TestIssueRelayPauseCancelActiveTaskAndReason(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	// cancel_active_task: false (default) leaves the running task live.
	fKeep := newRelayFixture(t)
	startedKeep := fKeep.start(t, false, "")
	keepTaskID := *startedKeep.Run.ActiveTaskID

	w := httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", map[string]any{
		"cancel_active_task": false,
		"reason":             "waiting for review",
	}, map[string]string{"id": fKeep.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause keep task: %d %s", w.Code, w.Body.String())
	}
	var keepStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, keepTaskID).Scan(&keepStatus)
	if keepStatus == "cancelled" {
		t.Fatalf("cancel_active_task=false cancelled task %s", keepTaskID)
	}
	keepRun := fKeep.run(t)
	if keepRun.Stage != issuerelay.StagePaused || keepRun.PausedFromStage.String != issuerelay.StageCoding {
		t.Fatalf("unexpected paused run (keep): %+v", keepRun)
	}
	if !strings.Contains(keepRun.LastSummary.String, "waiting for review") {
		t.Fatalf("expected pause reason in last_summary, got %q", keepRun.LastSummary.String)
	}

	// cancel_active_task: true cancels the live task and still pauses cleanly.
	fCancel := newRelayFixture(t)
	startedCancel := fCancel.start(t, false, "")
	cancelTaskID := *startedCancel.Run.ActiveTaskID

	w = httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", map[string]any{
		"cancel_active_task": true,
		"reason":             "stop token burn",
	}, map[string]string{"id": fCancel.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause cancel task: %d %s", w.Code, w.Body.String())
	}
	var cancelStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, cancelTaskID).Scan(&cancelStatus)
	if cancelStatus != "cancelled" {
		t.Fatalf("cancel_active_task=true task status = %q, want cancelled", cancelStatus)
	}
	cancelRun := fCancel.run(t)
	if cancelRun.Stage != issuerelay.StagePaused || cancelRun.PausedFromStage.String != issuerelay.StageCoding {
		t.Fatalf("unexpected paused run (cancel): %+v", cancelRun)
	}
	if !strings.Contains(cancelRun.LastSummary.String, "stop token burn") {
		t.Fatalf("expected pause reason in last_summary, got %q", cancelRun.LastSummary.String)
	}

	// Terminal task with cancel_active_task: true is tolerated without blocking pause.
	fDone := newRelayFixture(t)
	startedDone := fDone.start(t, false, "")
	doneTaskID := *startedDone.Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, doneTaskID)

	w = httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", map[string]any{
		"cancel_active_task": true,
	}, map[string]string{"id": fDone.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause terminal task: %d %s", w.Code, w.Body.String())
	}
	if after := fDone.run(t); after.Stage != issuerelay.StagePaused {
		t.Fatalf("expected paused stage with terminal task, got %s", after.Stage)
	}
}

func TestIssueRelayBatchActionMixedResultsAndB2Protection(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	fWork := newRelayFixture(t)
	workStart := fWork.start(t, false, "")
	workTaskID := *workStart.Run.ActiveTaskID

	fPaused := newRelayFixture(t)
	fPaused.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET paused_from_stage = 'coding', stage = 'paused' WHERE issue_id = $1`, fPaused.issueID)

	fB2 := newRelayFixture(t)
	b2Start := fB2.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked', active_task_id = NULL WHERE id = $1`, b2Start.Run.ID)
	decisionID := dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":              uuid.NewString(),
		"relay_run_id":    b2Start.Run.ID,
		"workspace_id":    testWorkspaceID,
		"issue_id":        fB2.issueID,
		"round":           1,
		"category":        "b2",
		"title":           "Pending B2 in batch",
		"context_summary": "Must never be bypassed",
		"options_json":    `[{"id":"A","label":"Approve","recommended":true}]`,
		"status":          "pending",
	})

	noRelayIssue := dbfx.Issue(t, "No relay started")
	foreignWS := dbfx.Workspace(t, "Foreign batch ws", "foreign-batch-ws-"+uuid.NewString()[:8])
	foreignIssue := dbfx.Insert(t, "issue", testutil.Cols{
		"id":           uuid.NewString(),
		"workspace_id": foreignWS,
		"title":        "Foreign issue",
		"status":       "todo",
		"priority":     "none",
		"number":       1,
		"creator_type": "member",
		"creator_id":   testUserID,
	})

	// Batch pause with cancel_active_task: true.
	w := httptest.NewRecorder()
	testHandler.BatchActionWorkspaceRelays(w, relayURLParam("POST", map[string]any{
		"issue_ids":          []string{fWork.issueID, fPaused.issueID, fB2.issueID, noRelayIssue, foreignIssue, "not-a-uuid"},
		"action":             "pause",
		"cancel_active_task": true,
		"reason":             "batch stop",
	}, map[string]string{"id": testWorkspaceID}))
	if w.Code != http.StatusOK {
		t.Fatalf("batch pause: %d %s", w.Code, w.Body.String())
	}
	var pauseResp BatchActionWorkspaceRelaysResponse
	if err := json.Unmarshal(w.Body.Bytes(), &pauseResp); err != nil {
		t.Fatalf("decode batch pause: %v", err)
	}
	if len(pauseResp.Succeeded) != 1 || pauseResp.Succeeded[0].IssueID != fWork.issueID || pauseResp.Succeeded[0].Stage != issuerelay.StagePaused {
		t.Fatalf("unexpected batch pause succeeded: %+v", pauseResp.Succeeded)
	}
	failedCodes := make(map[string]string, len(pauseResp.Failed))
	for _, item := range pauseResp.Failed {
		failedCodes[item.IssueID] = item.Code
	}
	if failedCodes[fPaused.issueID] != "conflict" {
		t.Fatalf("expected conflict for already-paused issue, got %+v", failedCodes)
	}
	if failedCodes[fB2.issueID] != "b2_pending" {
		t.Fatalf("expected b2_pending for B2 issue, got %+v", failedCodes)
	}
	if failedCodes[noRelayIssue] != "relay_not_started" {
		t.Fatalf("expected relay_not_started, got %+v", failedCodes)
	}
	if failedCodes[foreignIssue] != "not_found" {
		t.Fatalf("expected not_found for foreign issue, got %+v", failedCodes)
	}
	if failedCodes["not-a-uuid"] != "invalid_issue_id" {
		t.Fatalf("expected invalid_issue_id, got %+v", failedCodes)
	}
	var workTaskStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, workTaskID).Scan(&workTaskStatus)
	if workTaskStatus != "cancelled" {
		t.Fatalf("batch pause with cancel_active_task=true left task %q", workTaskStatus)
	}

	// Batch resume: resumes fWork (and fPaused), refuses fB2 without touching the pending B2 decision.
	w = httptest.NewRecorder()
	testHandler.BatchActionWorkspaceRelays(w, relayURLParam("POST", map[string]any{
		"issue_ids": []string{fWork.issueID, fB2.issueID},
		"action":    "resume",
	}, map[string]string{"id": testWorkspaceID}))
	if w.Code != http.StatusOK {
		t.Fatalf("batch resume: %d %s", w.Code, w.Body.String())
	}
	var resumeResp BatchActionWorkspaceRelaysResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resumeResp); err != nil {
		t.Fatalf("decode batch resume: %v", err)
	}
	if len(resumeResp.Succeeded) != 1 || resumeResp.Succeeded[0].IssueID != fWork.issueID || resumeResp.Succeeded[0].Stage != issuerelay.StageCoding {
		t.Fatalf("unexpected batch resume succeeded: %+v", resumeResp.Succeeded)
	}
	if len(resumeResp.Failed) != 1 || resumeResp.Failed[0].IssueID != fB2.issueID || resumeResp.Failed[0].Code != "b2_pending" {
		t.Fatalf("unexpected batch resume failed: %+v", resumeResp.Failed)
	}
	var decisionStatus string
	dbfx.QueryRow(t, `SELECT status FROM issue_relay_decision WHERE id = $1`, decisionID).Scan(&decisionStatus)
	if decisionStatus != "pending" {
		t.Fatalf("batch resume mutated B2 decision status to %q", decisionStatus)
	}

	// Invalid action is rejected with 400.
	w = httptest.NewRecorder()
	testHandler.BatchActionWorkspaceRelays(w, relayURLParam("POST", map[string]any{
		"issue_ids": []string{fWork.issueID},
		"action":    "approve",
	}, map[string]string{"id": testWorkspaceID}))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid action, got %d", w.Code)
	}

	// Machine credential is refused at the router middleware boundary.
	req := relayURLParam("POST", map[string]any{
		"issue_ids": []string{fWork.issueID},
		"action":    "pause",
	}, map[string]string{"id": testWorkspaceID})
	req.Header.Set("X-Actor-Source", "task_token")
	w = httptest.NewRecorder()
	RequireHumanActor(http.HandlerFunc(testHandler.BatchActionWorkspaceRelays)).ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for machine actor on batch endpoint, got %d", w.Code)
	}
}

func TestIssueRelayAStalledTaskIsOpenedForRepair(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")

	// The run's task fails permanently: the relay surfaces it instead of
	// silently dropping the round.
	failRelayTask(t, *started.Run.ActiveTaskID, "agent crashed")
	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	if run.BlockedReason.String == "" || f.relayInboxCount(t) != 1 {
		t.Fatalf("blocked_reason=%q inbox=%d", run.BlockedReason.String, f.relayInboxCount(t))
	}
}

// Only a person may start, pause, resume or decide; an agent's machine
// credential is refused before the handler runs.
func TestIssueRelayControlRequiresAHumanActor(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)

	called := false
	guarded := RequireHumanActor(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true }))
	req := newRequest("POST", "/api/issues/x/relay", map[string]any{})
	req.Header.Set("X-Actor-Source", "task_token")
	w := httptest.NewRecorder()
	guarded.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden || called {
		t.Fatalf("machine credential: %d called=%v, want 403", w.Code, called)
	}

	req = newRequest("POST", "/api/issues/x/relay", map[string]any{})
	w = httptest.NewRecorder()
	guarded.ServeHTTP(w, req)
	if !called {
		t.Fatal("a member actor must reach the handler")
	}

	// The route itself refuses the same credential.
	started := f.start(t, false, "")
	startReq := relayURLParam("POST", nil, map[string]string{"id": f.issueID})
	startReq.Header.Set("X-Actor-Source", "task_token")
	w = httptest.NewRecorder()
	RequireHumanActor(http.HandlerFunc(testHandler.PauseIssueRelay)).ServeHTTP(w, startReq)
	if w.Code != http.StatusForbidden {
		t.Fatalf("pause as an agent: %d %s", w.Code, w.Body.String())
	}
	if f.run(t).Stage != issuerelay.StageCoding || !f.run(t).ActiveTaskID.Valid {
		t.Fatal("a refused pause must not touch the run")
	}
	_ = started
}

func TestIssueRelayStartRejectsTheSameCoderAndReviewer(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)

	cases := []struct {
		name     string
		coder    string
		reviewer string
		lead     string
		wantMsg  string
	}{
		{"identical", f.coderID, f.coderID, "", "coder and reviewer must be different agents"},
		{"case variation", f.coderID, strings.ToUpper(f.coderID), "", "coder and reviewer must be different agents"},
		{"whitespace variation", f.coderID, " " + f.coderID + " ", "", ""},
		{"lead is the coder", f.coderID, f.reviewerID, f.coderID, "lead_agent_id must differ from coder_agent_id"},
		{"lead is the reviewer", f.coderID, f.reviewerID, f.reviewerID, "lead_agent_id must differ from reviewer_agent_id"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := map[string]any{
				"coder_agent_id":    tc.coder,
				"reviewer_agent_id": tc.reviewer,
			}
			if tc.lead != "" {
				body["lead_agent_id"] = tc.lead
			}
			w := httptest.NewRecorder()
			testHandler.StartIssueRelay(w, relayURLParam("POST", body, map[string]string{"id": f.issueID}))
			if w.Code != http.StatusBadRequest {
				t.Fatalf("start: %d %s, want 400", w.Code, w.Body.String())
			}
			if tc.wantMsg != "" && !strings.Contains(w.Body.String(), tc.wantMsg) {
				t.Fatalf("body = %s, want %q", w.Body.String(), tc.wantMsg)
			}
		})
	}

	if run, found, _ := testHandler.loadIssueRelayRun(context.Background(), parseUUID(f.issueID)); found {
		t.Fatalf("a refused start created a run: %+v", run)
	}
}

// A human owner stays assigned: the relay dispatches to its own coder, but
// replacing the member would stop the blocked notice from reaching them. The
// assignee is deliberately not the member who starts the relay, so the notice
// can only come from the preserved assignment.
func TestIssueRelayStartPreservesAMemberAssigneeAndNotifiesThem(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	assigneeID := dbfx.User(t, "Relay Assignee", "relay-assignee-"+uuid.NewString()[:8]+"@example.test")
	dbfx.Member(t, testWorkspaceID, assigneeID, "member")
	dbfx.Exec(t, `UPDATE issue SET assignee_type = 'member', assignee_id = $2 WHERE id = $1`, f.issueID, assigneeID)

	started := f.start(t, false, "")
	var assigneeType, assignee string
	dbfx.QueryRow(t, `SELECT assignee_type, assignee_id::text FROM issue WHERE id = $1`, f.issueID).Scan(&assigneeType, &assignee)
	if assigneeType != "member" || assignee != assigneeID {
		t.Fatalf("assignee = %s/%s, want the member %s", assigneeType, assignee, assigneeID)
	}

	completeRelayTask(t, *started.Run.ActiveTaskID, "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: BLOCKED\n[B2] change the contract\nOption A: keep\nOption B: change\nRecommended: A")

	if run := f.run(t); run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	var notified int
	dbfx.QueryRow(t,
		`SELECT count(*) FROM inbox_item WHERE issue_id = $1 AND type = 'relay_b2_blocked' AND recipient_id = $2`,
		f.issueID, assigneeID).Scan(&notified)
	if notified != 1 {
		t.Fatalf("member assignee received %d relay_b2_blocked notices, want 1", notified)
	}
}

func TestIssueRelayResumeRefusesWhileAB2IsPending(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	failRelayTask(t, *started.Run.ActiveTaskID, "agent crashed")
	if run := f.run(t); run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}

	w := httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusConflict {
		t.Fatalf("resume with a pending B2: %d %s, want 409", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "resolve the pending B2 decision to resume") {
		t.Fatalf("body = %s", w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("a refused resume changed the stage to %s", run.Stage)
	}
}

func TestIssueRelayResumeOpensABlockedRunWithoutAPendingDecision(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	failRelayTask(t, *started.Run.ActiveTaskID, "agent crashed")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
	}
	// An external actor settled the red line without advancing the run; resume
	// is then the way to put the coder back to work.
	dbfx.Exec(t, `UPDATE issue_relay_decision SET status = 'resolved', resolved_at = now()
		WHERE relay_run_id = $1 AND status = 'pending'`, blocked.ID)

	w := httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageCoding {
		t.Fatalf("resumed stage = %s, want coding", run.Stage)
	}
	if run.BlockedReason.Valid {
		t.Fatalf("resume kept blocked_reason %q", run.BlockedReason.String)
	}
	if !run.ActiveTaskID.Valid || f.liveTasks(t) != 1 {
		t.Fatalf("resume did not dispatch exactly one live task: %+v", f.tasks(t))
	}
}

func TestIssueRelayResumeOpensAFailedRun(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *started.Run.ActiveTaskID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'failed', active_task_id = NULL, blocked_reason = 'agent crashed' WHERE issue_id = $1`, f.issueID)

	w := httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.BlockedReason.Valid {
		t.Fatalf("resumed run = %+v", run)
	}
	if !run.ActiveTaskID.Valid || f.liveTasks(t) != 1 {
		t.Fatalf("resume did not dispatch exactly one live task: %+v", f.tasks(t))
	}
}

// failRelayTask leaves the failed stage's pending decision for a person. The
// tests below settle it out of band so resume can reopen the work stage.
func settlePendingRelayDecisions(t *testing.T, runID any) {
	t.Helper()
	dbfx.Exec(t, `UPDATE issue_relay_decision SET status = 'resolved', resolved_at = now()
		WHERE relay_run_id = $1 AND status = 'pending'`, runID)
}

func resumeRelay(t *testing.T, issueID string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": issueID}))
	return w
}

// A full-test failure blocks the run, but reopening it must dispatch the
// full-test note again: dispatching a coding note would silently drop the
// acceptance run the reviewer asked for.
func TestIssueRelayResumeAfterFullTestFailureKeepsFullTestNote(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

	fullTest := f.latestTaskFor(t, f.coderID)
	if !strings.Contains(fullTest.HandoffNote.String, "FULL_TEST") {
		t.Fatalf("full-test handoff = %q", fullTest.HandoffNote.String)
	}
	failRelayTask(t, uuidToString(fullTest.ID), "full test crashed")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
	}
	settlePendingRelayDecisions(t, blocked.ID)

	w := resumeRelay(t, f.issueID)
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("resumed stage = %s, want full_testing", run.Stage)
	}
	resumed := f.latestTaskFor(t, f.coderID)
	if uuidToString(resumed.ID) == uuidToString(fullTest.ID) {
		t.Fatal("resume must dispatch a new task, not reuse the failed one")
	}
	note := resumed.HandoffNote.String
	if !strings.Contains(note, "Full test") || !strings.Contains(note, "make check") {
		t.Fatalf("resumed full-test handoff = %q", note)
	}
	if strings.Contains(note, "— Coding") {
		t.Fatalf("resumed full testing with a coding note: %q", note)
	}
}

// A lead failure blocks the run; reopening must ask the lead the same B1
// question, not hand the coder a coding round.
func TestIssueRelayResumeAfterLeadFailureKeepsLeadNote(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")

	leadTask := f.latestTaskFor(t, f.leadID)
	failRelayTask(t, uuidToString(leadTask.ID), "lead agent crashed")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
	}
	settlePendingRelayDecisions(t, blocked.ID)

	w := resumeRelay(t, f.issueID)
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageB1Pending {
		t.Fatalf("resumed stage = %s, want b1_pending", run.Stage)
	}
	if n := f.taskCountFor(t, f.leadID); n != 2 {
		t.Fatalf("lead tasks = %d, want the original and the resumed one", n)
	}
	note := f.latestTaskFor(t, f.leadID).HandoffNote.String
	if !strings.Contains(note, "B1 decision") || !strings.Contains(note, "LEAD_DECISION") {
		t.Fatalf("resumed lead handoff = %q", note)
	}
	if strings.Contains(note, "— Coding") {
		t.Fatalf("resumed b1_pending with a coding note: %q", note)
	}
}

// A transition can commit while binding its task fails, leaving a working
// stage with no active task. That run must offer Resume and redispatch its own
// stage instead of requiring Pause first.
func TestIssueRelayResumeRedispatchesAWorkingStageWithNoTask(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

	fullTest := f.latestTaskFor(t, f.coderID)
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, fullTest.ID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL WHERE issue_id = $1`, f.issueID)

	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, relayURLParam("GET", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("get relay: %d %s", w.Code, w.Body.String())
	}
	var view relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode relay: %v", err)
	}
	if !view.Run.CanResume {
		t.Fatalf("a working stage without a task must be resumable: %+v", view.Run)
	}

	w = resumeRelay(t, f.issueID)
	if w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != issuerelay.StageFullTesting || !run.ActiveTaskID.Valid {
		t.Fatalf("resumed run = %+v", run)
	}
	if note := f.latestTaskFor(t, f.coderID).HandoffNote.String; !strings.Contains(note, "Full test") {
		t.Fatalf("resumed full-test handoff = %q", note)
	}
}

func TestIssueRelayIsRemovedWithItsIssue(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	run := f.run(t)
	dbfx.Exec(t, `INSERT INTO issue_relay_decision (id, relay_run_id, workspace_id, issue_id, round, category, title) VALUES (gen_random_uuid(), $1, $2, $3, 1, 'b2', 'cleanup probe')`,
		run.ID, run.WorkspaceID, run.IssueID)
	dbfx.Exec(t, `INSERT INTO issue_relay_submission (id, workspace_id, issue_id, relay_run_id, task_id, stage, tool, payload_json) VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'reviewing', 'relay_submit_review', '{}'::jsonb)`,
		run.WorkspaceID, run.IssueID, run.ID)

	w := httptest.NewRecorder()
	testHandler.DeleteIssue(w, relayURLParam("DELETE", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK && w.Code != http.StatusNoContent {
		t.Fatalf("delete issue: %d %s", w.Code, w.Body.String())
	}
	for _, table := range []string{"issue_relay_run", "issue_relay_decision", "issue_relay_submission"} {
		var n int
		dbfx.QueryRow(t, `SELECT count(*) FROM `+table+` WHERE issue_id = $1`, f.issueID).Scan(&n)
		if n != 0 {
			t.Fatalf("%s still has %d rows after the issue was deleted", table, n)
		}
	}
}

// workspaceRelayFixture owns a workspace of its own: the board tests assert on
// ordering and emptiness, which relay runs left in the shared handler
// workspace by another test would break.
type workspaceRelayFixture struct {
	workspaceID string
	runtimeID   string
	coderID     string
	reviewerID  string
	leadID      string
}

func newWorkspaceRelayFixture(t *testing.T) workspaceRelayFixture {
	t.Helper()
	ws := dbfx.Workspace(t, "workspace relay board", "workspace-relay-board-"+uuid.NewString(),
		testutil.Cols{"issue_prefix": "WRB"})
	dbfx.Member(t, ws, testUserID, "owner")
	t.Cleanup(func() {
		ctx := context.Background()
		for _, stmt := range []string{
			`DELETE FROM issue_relay_submission WHERE workspace_id = $1`,
			`DELETE FROM issue_relay_decision WHERE workspace_id = $1`,
			`DELETE FROM issue_relay_run WHERE workspace_id = $1`,
			`DELETE FROM issue WHERE workspace_id = $1`,
			`DELETE FROM project_member WHERE workspace_id = $1`,
			`DELETE FROM project WHERE workspace_id = $1`,
			`DELETE FROM member WHERE workspace_id = $1`,
		} {
			testPool.Exec(ctx, stmt, ws)
		}
	})
	runtimeID := dbfx.Runtime(t, "workspace relay runtime "+uuid.NewString()[:8], testutil.Cols{"workspace_id": ws})
	return workspaceRelayFixture{
		workspaceID: ws,
		runtimeID:   runtimeID,
		coderID:     dbfx.Agent(t, "workspace relay coder "+uuid.NewString()[:8], runtimeID, testutil.Cols{"workspace_id": ws}),
		reviewerID:  dbfx.Agent(t, "workspace relay reviewer "+uuid.NewString()[:8], runtimeID, testutil.Cols{"workspace_id": ws}),
		leadID:      dbfx.Agent(t, "workspace relay lead "+uuid.NewString()[:8], runtimeID, testutil.Cols{"workspace_id": ws}),
	}
}

func insertWorkspaceRelayRun(t *testing.T, f workspaceRelayFixture, issueID, stage string, updatedAt time.Time) string {
	t.Helper()
	return dbfx.Insert(t, "issue_relay_run", testutil.Cols{
		"id":                 uuid.NewString(),
		"workspace_id":       f.workspaceID,
		"issue_id":           issueID,
		"coder_agent_id":     f.coderID,
		"reviewer_agent_id":  f.reviewerID,
		"lead_agent_id":      f.leadID,
		"stage":              stage,
		"round":              2,
		"created_by_user_id": testUserID,
		"updated_at":         updatedAt,
	})
}

func insertWorkspaceRelayDecision(t *testing.T, f workspaceRelayFixture, issueID, runID, category, status, title string, createdAt time.Time) string {
	t.Helper()
	return dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":           uuid.NewString(),
		"relay_run_id": runID,
		"workspace_id": f.workspaceID,
		"issue_id":     issueID,
		"round":        2,
		"category":     category,
		"title":        title,
		"status":       status,
		"created_at":   createdAt,
	})
}

func listWorkspaceRelays(t *testing.T, userID, workspaceID, query string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+workspaceID+"/relays"+query, nil), userID)
	req = withURLParam(req, "id", workspaceID)
	w := httptest.NewRecorder()
	testHandler.ListWorkspaceRelays(w, req)
	return w
}

func decodeWorkspaceRelays(t *testing.T, w *httptest.ResponseRecorder) []WorkspaceRelaySummary {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("list workspace relays: %d %s", w.Code, w.Body.String())
	}
	var resp struct {
		Relays []WorkspaceRelaySummary `json:"relays"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode workspace relays: %v", err)
	}
	return resp.Relays
}

func relaySummaryIndex(t *testing.T, relays []WorkspaceRelaySummary, runID string) int {
	t.Helper()
	for i, relay := range relays {
		if relay.ID == runID {
			return i
		}
	}
	t.Fatalf("relay run %s missing from %+v", runID, relays)
	return -1
}

func relaySummaryByRunID(t *testing.T, relays []WorkspaceRelaySummary, runID string) WorkspaceRelaySummary {
	t.Helper()
	return relays[relaySummaryIndex(t, relays, runID)]
}

func TestListWorkspaceRelays_OrdersB2FirstAndIncludesDecisions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	base := time.Now().UTC().Add(-time.Hour)

	// An empty board is a JSON array, never null.
	empty := listWorkspaceRelays(t, testUserID, f.workspaceID, "")
	if empty.Code != http.StatusOK || !strings.Contains(empty.Body.String(), `"relays":[]`) {
		t.Fatalf("empty relay board: %d %s", empty.Code, empty.Body.String())
	}

	codingIssue := dbfx.Issue(t, "relay board coding", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	b1Issue := dbfx.Issue(t, "relay board b1", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	b2Issue := dbfx.Issue(t, "relay board b2", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	codingRun := insertWorkspaceRelayRun(t, f, codingIssue, issuerelay.StageCoding, base.Add(time.Minute))
	b1Run := insertWorkspaceRelayRun(t, f, b1Issue, issuerelay.StageB1Pending, base.Add(2*time.Minute))
	b2Run := insertWorkspaceRelayRun(t, f, b2Issue, issuerelay.StageB2Blocked, base.Add(3*time.Minute))

	// The B2 run also carries a lead call, so the overview can audit it; two
	// pending red lines prove the count and that the newest one is surfaced.
	insertWorkspaceRelayDecision(t, f, b2Issue, b2Run, issuerelay.DecisionB1, issuerelay.StatusResolved, "B2 run lead call", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, b2Issue, b2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "B2 older pending", base.Add(2*time.Minute))
	insertWorkspaceRelayDecision(t, f, b2Issue, b2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "B2 newer pending", base.Add(4*time.Minute))
	insertWorkspaceRelayDecision(t, f, b1Issue, b1Run, issuerelay.DecisionB1, issuerelay.StatusResolved, "B1 older call", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, b1Issue, b1Run, issuerelay.DecisionB1, issuerelay.StatusPending, "B1 newer call", base.Add(3*time.Minute))

	w := listWorkspaceRelays(t, testUserID, f.workspaceID, "")
	relays := decodeWorkspaceRelays(t, w)
	if len(relays) != 3 {
		t.Fatalf("board = %+v, want the three fixture runs", relays)
	}
	if !(relaySummaryIndex(t, relays, b2Run) < relaySummaryIndex(t, relays, b1Run) &&
		relaySummaryIndex(t, relays, b1Run) < relaySummaryIndex(t, relays, codingRun)) {
		t.Fatalf("board order = %v, want b2_blocked, b1_pending, coding", []string{relays[0].ID, relays[1].ID, relays[2].ID})
	}

	var b2Identifier string
	dbfx.QueryRow(t,
		`SELECT w.issue_prefix || '-' || i.number::text FROM issue i JOIN workspace w ON w.id = i.workspace_id WHERE i.id = $1`,
		b2Issue).Scan(&b2Identifier)
	b2 := relaySummaryByRunID(t, relays, b2Run)
	if b2.IssueIdentifier != b2Identifier || b2.IssueTitle != "relay board b2" || b2.IssueStatus != "in_progress" {
		t.Fatalf("b2 issue fields = %+v", b2)
	}
	if b2.Stage != issuerelay.StageB2Blocked || b2.Round != 2 {
		t.Fatalf("b2 run fields = stage %s round %d", b2.Stage, b2.Round)
	}
	if b2.PendingB2Count != 2 || b2.PendingB2Decision == nil || b2.PendingB2Decision.Title != "B2 newer pending" {
		t.Fatalf("b2 pending decisions = count %d decision %+v", b2.PendingB2Count, b2.PendingB2Decision)
	}
	if len(b2.B1Decisions) != 1 || b2.B1Decisions[0].Title != "B2 run lead call" {
		t.Fatalf("b2 lead decisions = %+v", b2.B1Decisions)
	}

	b1 := relaySummaryByRunID(t, relays, b1Run)
	if b1.PendingB2Count != 0 || b1.PendingB2Decision != nil {
		t.Fatalf("b1 run carries a pending B2: %+v", b1)
	}
	if len(b1.B1Decisions) != 2 || b1.B1Decisions[0].Title != "B1 newer call" || b1.B1Decisions[1].Title != "B1 older call" {
		t.Fatalf("b1 decisions = %+v, want newest first", b1.B1Decisions)
	}

	coding := relaySummaryByRunID(t, relays, codingRun)
	if coding.B1Decisions == nil || len(coding.B1Decisions) != 0 {
		t.Fatalf("a run without decisions must carry an empty array, not null: %+v", coding.B1Decisions)
	}
	if !strings.Contains(w.Body.String(), `"b1_decisions":[]`) {
		t.Fatalf("empty b1_decisions serialized as null: %s", w.Body.String())
	}

	filtered := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, "?stage=b2_blocked"))
	if len(filtered) != 1 || filtered[0].ID != b2Run {
		t.Fatalf("?stage=b2_blocked = %+v, want only %s", filtered, b2Run)
	}

	invalid := listWorkspaceRelays(t, testUserID, f.workspaceID, "?stage=not_a_stage")
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("unknown stage = %d %s, want 400", invalid.Code, invalid.Body.String())
	}
}

func TestListWorkspaceRelays_IncludesProjectMetadata(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	project := dbfx.Project(t, "Cross Project Relay", testutil.Cols{"workspace_id": f.workspaceID})
	withProjIssue := dbfx.Issue(t, "issue in project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
	})
	noProjIssue := dbfx.Issue(t, "issue without project", testutil.Cols{
		"workspace_id": f.workspaceID,
	})
	withProjRun := insertWorkspaceRelayRun(t, f, withProjIssue, issuerelay.StageCoding, time.Now().UTC())
	noProjRun := insertWorkspaceRelayRun(t, f, noProjIssue, issuerelay.StageCoding, time.Now().UTC())

	w := listWorkspaceRelays(t, testUserID, f.workspaceID, "")
	relays := decodeWorkspaceRelays(t, w)

	withProj := relaySummaryByRunID(t, relays, withProjRun)
	if withProj.ProjectID == nil || *withProj.ProjectID != project {
		t.Fatalf("withProj.ProjectID = %v, want %s", withProj.ProjectID, project)
	}
	if withProj.ProjectTitle == nil || *withProj.ProjectTitle != "Cross Project Relay" {
		t.Fatalf("withProj.ProjectTitle = %v, want Cross Project Relay", withProj.ProjectTitle)
	}

	noProj := relaySummaryByRunID(t, relays, noProjRun)
	if noProj.ProjectID != nil || noProj.ProjectTitle != nil {
		t.Fatalf("noProj project fields = (%v, %v), want (nil, nil)", noProj.ProjectID, noProj.ProjectTitle)
	}

	var raw struct {
		Relays []map[string]any `json:"relays"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode raw relays: %v", err)
	}
	for _, item := range raw.Relays {
		if item["id"] == noProjRun {
			if _, ok := item["project_id"]; ok {
				t.Fatalf("no-project relay leaked project_id key: %+v", item)
			}
			if _, ok := item["project_title"]; ok {
				t.Fatalf("no-project relay leaked project_title key: %+v", item)
			}
		}
	}
}

func TestListWorkspaceRelays_HidesPrivateProjectIssuesFromNonMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	project := dbfx.Project(t, "secret relay project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	// The owner is a project member; the outsider is only a workspace member.
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", project, testUserID)

	secretIssue := dbfx.Issue(t, "secret relay issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": project})
	publicIssue := dbfx.Issue(t, "public relay issue", testutil.Cols{"workspace_id": f.workspaceID})
	secretRun := insertWorkspaceRelayRun(t, f, secretIssue, issuerelay.StageB2Blocked, time.Now().UTC())
	publicRun := insertWorkspaceRelayRun(t, f, publicIssue, issuerelay.StageCoding, time.Now().UTC())
	insertWorkspaceRelayDecision(t, f, secretIssue, secretRun, issuerelay.DecisionB2, issuerelay.StatusPending, "secret red line", time.Now().UTC())

	outsiderRelays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, outsider, f.workspaceID, ""))
	if relayRunVisible(outsiderRelays, secretRun) {
		t.Fatalf("a workspace member outside the private project sees its relay: %+v", outsiderRelays)
	}
	if !relayRunVisible(outsiderRelays, publicRun) {
		t.Fatalf("the outsider lost the public relay: %+v", outsiderRelays)
	}
	if len(outsiderRelays) != 1 {
		t.Fatalf("outsider board = %+v, want only the public run", outsiderRelays)
	}

	memberRelays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, ""))
	if !relayRunVisible(memberRelays, secretRun) || !relayRunVisible(memberRelays, publicRun) {
		t.Fatalf("the project member misses the private relay: %+v", memberRelays)
	}
}

func relayRunVisible(relays []WorkspaceRelaySummary, runID string) bool {
	for _, relay := range relays {
		if relay.ID == runID {
			return true
		}
	}
	return false
}

func TestListWorkspaceRelays_BlocksNonWorkspaceMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "ws-relay-nonmember-"+uuid.NewString()+"@example.test")

	if w := listWorkspaceRelays(t, outsider, f.workspaceID, ""); w.Code != http.StatusNotFound && w.Code != http.StatusForbidden {
		t.Fatalf("non-member relay access = %d %s, want 403 or 404", w.Code, w.Body.String())
	}
	if w := listWorkspaceRelays(t, testUserID, uuid.NewString(), ""); w.Code != http.StatusNotFound {
		t.Fatalf("missing workspace relay access = %d %s, want 404", w.Code, w.Body.String())
	}
}

func TestRedactPrivateDeliveryDiffPreviews_ExplicitPointers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	privProject := dbfx.Project(t, "explicit ptr private project", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	pubIssue := dbfx.Issue(t, "explicit ptr public issue", testutil.Cols{"workspace_id": f.workspaceID})
	privIssue := dbfx.Issue(t, "explicit ptr private issue", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privProject})

	pubResp := &RelayRunResponse{
		IssueID:  pubIssue,
		Delivery: &RelayDeliveryResponse{DiffPreview: "diff --git a/pub.go b/pub.go\n+ok"},
	}
	privResp := &RelayRunResponse{
		IssueID:  privIssue,
		Delivery: &RelayDeliveryResponse{DiffPreview: "diff --git a/sec.go b/sec.go\n+secret"},
	}
	noDelivery := &RelayRunResponse{IssueID: privIssue}

	testHandler.redactPrivateDeliveryDiffPreviews(context.Background(), parseUUID(f.workspaceID), []*RelayRunResponse{nil, pubResp, privResp, noDelivery})

	if pubResp.Delivery.DiffPreview == "" {
		t.Fatalf("public diff_preview was unexpectedly redacted")
	}
	if privResp.Delivery.DiffPreview != "" {
		t.Fatalf("private diff_preview was not redacted: %q", privResp.Delivery.DiffPreview)
	}
}

func TestListWorkspaceRelays_OmitsDiffPreviewByDefaultAndRedactsWhenIncluded(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	privProject := dbfx.Project(t, "ws relay diff private", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   privProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privProject, testUserID)

	pubIssue := dbfx.Issue(t, "ws relay diff public", testutil.Cols{"workspace_id": f.workspaceID})
	privIssue := dbfx.Issue(t, "ws relay diff secret", testutil.Cols{"workspace_id": f.workspaceID, "project_id": privProject})
	pubRun := insertWorkspaceRelayRun(t, f, pubIssue, issuerelay.StageApproved, time.Now().UTC())
	privRun := insertWorkspaceRelayRun(t, f, privIssue, issuerelay.StageApproved, time.Now().UTC())
	dbfx.Exec(t, `UPDATE issue_relay_run SET delivery_status = 'delivered', delivery_json = $2::jsonb WHERE id = $1`,
		pubRun, `{"commit_sha":"abc1111","diff_stat":"1 file changed","diff_preview":"diff --git a/pub.go b/pub.go\n+public_marker"}`)
	dbfx.Exec(t, `UPDATE issue_relay_run SET delivery_status = 'delivered', delivery_json = $2::jsonb WHERE id = $1`,
		privRun, `{"commit_sha":"def2222","diff_stat":"1 file changed","diff_preview":"diff --git a/sec.go b/sec.go\n+private_marker"}`)

	defaultResp := listWorkspaceRelays(t, testUserID, f.workspaceID, "")
	if strings.Contains(defaultResp.Body.String(), "diff_preview") ||
		strings.Contains(defaultResp.Body.String(), "public_marker") ||
		strings.Contains(defaultResp.Body.String(), "private_marker") {
		t.Fatalf("default ListWorkspaceRelays leaked diff_preview: %s", defaultResp.Body.String())
	}
	defaultRelays := decodeWorkspaceRelays(t, defaultResp)
	if got := relaySummaryByRunID(t, defaultRelays, pubRun); got.Delivery == nil || got.Delivery.DiffStat != "1 file changed" {
		t.Fatalf("default list lost non-diff delivery metadata: %+v", got.Delivery)
	}

	includedResp := listWorkspaceRelays(t, testUserID, f.workspaceID, "?include_diff_preview=true")
	includedRelays := decodeWorkspaceRelays(t, includedResp)
	pubIncluded := relaySummaryByRunID(t, includedRelays, pubRun)
	privIncluded := relaySummaryByRunID(t, includedRelays, privRun)
	if pubIncluded.Delivery == nil || !strings.Contains(pubIncluded.Delivery.DiffPreview, "public_marker") {
		t.Fatalf("include_diff_preview=true omitted public diff_preview: %+v", pubIncluded.Delivery)
	}
	if privIncluded.Delivery == nil || privIncluded.Delivery.DiffPreview != "" || strings.Contains(includedResp.Body.String(), "private_marker") {
		t.Fatalf("include_diff_preview=true leaked private diff_preview: %s", includedResp.Body.String())
	}
}

// patchRelayCommands calls the command update the way the router does.
func patchRelayCommands(issueID string, body any) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	testHandler.UpdateIssueRelayCommands(w, relayURLParam("PATCH", body, map[string]string{"id": issueID}))
	return w
}

// A full suite the environment cannot run is a question for a person when the
// relay has no lead, not a coding round the coder cannot act on. A person who
// accepts the work as-is approves the run where it stands and nothing is
// dispatched.
func TestIssueRelayEnvBlockedFullTestAcceptsAsIs(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %s, want full_testing", run.Stage)
	}
	fullTest := f.latestTaskFor(t, f.coderID)
	coderTasks := f.taskCountFor(t, f.coderID)

	completeRelayTask(t, uuidToString(fullTest.ID), "FULL_TEST: ENV_BLOCKED\nprotoc is not installed")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.Round != 1 || run.ActiveTaskID.Valid {
		t.Fatalf("run after ENV_BLOCKED = %+v", run)
	}
	if run.BlockedReason.String != "Full test blocked by environment" || run.LastSummary.String != "protoc is not installed" {
		t.Fatalf("blocked_reason = %q last_summary = %q", run.BlockedReason.String, run.LastSummary.String)
	}
	if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 || f.taskCountFor(t, f.coderID) != coderTasks {
		t.Fatalf("inbox = %d live tasks = %d coder tasks = %d", f.relayInboxCount(t), f.liveTasks(t), f.taskCountFor(t, f.coderID))
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v", decisions)
	}
	decision := decisions[0]
	if decision.Title != "Full test blocked by environment" || !strings.Contains(decision.ContextSummary, "protoc is not installed") {
		t.Fatalf("decision = %+v", decision)
	}

	w := f.resolve(t, uuidToString(decision.ID), map[string]any{
		"accept_approved": true, "resolution_note": "the environment lacks protoc",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("accept as-is: %d %s", w.Code, w.Body.String())
	}
	var out relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode accept as-is: %v", err)
	}
	if out.Run.Stage != issuerelay.StageApproved || out.Run.Round != 1 || len(out.Decisions) != 1 {
		t.Fatalf("accepted run = %+v", out.Run)
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageApproved || run.Round != 1 || run.ActiveTaskID.Valid ||
		run.PendingHandoffNote.Valid || run.BlockedReason.Valid || run.PausedFromStage.Valid {
		t.Fatalf("approved run = %+v", run)
	}
	if run.LastSummary.String != "Accepted as-is by human the environment lacks protoc" {
		t.Fatalf("last_summary = %q", run.LastSummary.String)
	}
	resolved := f.decisions(t, uuidToString(run.ID))[0]
	if resolved.Status != issuerelay.StatusResolved || resolved.ChosenOption.String != "approve_as_is" ||
		resolved.DecisionSource.String != issuerelay.SourceHuman || resolved.ResolvedByActorType.String != "member" ||
		resolved.ResolutionNote.String != "the environment lacks protoc" {
		t.Fatalf("resolved decision = %+v", resolved)
	}
	if n := f.taskCountFor(t, f.coderID); n != coderTasks {
		t.Fatalf("accepting as-is dispatched %d coding tasks", n-coderTasks)
	}
	if f.liveTasks(t) != 0 {
		t.Fatalf("accepting as-is left %d live tasks", f.liveTasks(t))
	}
}

// Accepting as-is answers a pending B2 and nothing else: a B1 belongs to the
// lead, an override reverses a decision instead of approving a run, and a
// settled decision is final.
func TestIssueRelayAcceptApprovedRejectsB1OverrideAndSettled(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")

	run := f.run(t)
	if run.Stage != issuerelay.StageB1Pending {
		t.Fatalf("stage = %s, want b1_pending", run.Stage)
	}
	b1 := f.decisions(t, uuidToString(run.ID))[0]
	for _, body := range []map[string]any{
		{"accept_approved": true},
		{"accept_approved": true, "override": true},
	} {
		if w := f.resolve(t, uuidToString(b1.ID), body); w.Code == http.StatusOK {
			t.Fatalf("resolve %v was accepted", body)
		}
		if f.run(t).Stage != issuerelay.StageB1Pending || f.decisions(t, uuidToString(run.ID))[0].Status != issuerelay.StatusPending {
			t.Fatalf("resolve %v moved the run", body)
		}
	}

	// A B2 with an override is refused; the same B2 accepted with a named
	// option approves the run and records that option.
	if w := f.resolve(t, uuidToString(b1.ID), map[string]any{"chosen_option": "B"}); w.Code != http.StatusOK {
		t.Fatalf("resolve B1: %d %s", w.Code, w.Body.String())
	}
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "cached")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: BLOCKED\n[B2] add a column to issue\nOption A: new migration\nOption B: reuse metadata")
	run = f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	b2 := f.decisions(t, uuidToString(run.ID))[0]
	if w := f.resolve(t, uuidToString(b2.ID), map[string]any{"accept_approved": true, "override": true}); w.Code != http.StatusBadRequest {
		t.Fatalf("accept as-is with an override: %d %s, want 400", w.Code, w.Body.String())
	}
	if f.run(t).Stage != issuerelay.StageB2Blocked || f.decisions(t, uuidToString(run.ID))[0].Status != issuerelay.StatusPending {
		t.Fatal("a refused acceptance moved the run")
	}

	w := f.resolve(t, uuidToString(b2.ID), map[string]any{"accept_approved": true, "chosen_option": "ship_it"})
	if w.Code != http.StatusOK {
		t.Fatalf("accept as-is: %d %s", w.Code, w.Body.String())
	}
	run = f.run(t)
	if run.Stage != issuerelay.StageApproved || run.Round != 2 {
		t.Fatalf("approved run = stage %s round %d", run.Stage, run.Round)
	}
	accepted := f.decisions(t, uuidToString(run.ID))[0]
	if accepted.Status != issuerelay.StatusResolved || accepted.ChosenOption.String != "ship_it" {
		t.Fatalf("accepted decision = %+v", accepted)
	}
	if w := f.resolve(t, uuidToString(b2.ID), map[string]any{"accept_approved": true}); w.Code != http.StatusConflict {
		t.Fatalf("accepting a settled decision: %d %s, want 409", w.Code, w.Body.String())
	}
}

// A broken test command is fixed where the run stands: its round, stage and
// live task survive the update, a blank command clears, and an approved run is
// final.
func TestIssueRelayUpdateCommandsKeepsRoundAndStage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "just test")

	for _, body := range []any{nil, map[string]any{}} {
		if w := patchRelayCommands(f.issueID, body); w.Code != http.StatusBadRequest {
			t.Fatalf("update with %v: %d %s, want 400", body, w.Code, w.Body.String())
		}
	}

	w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"})
	if w.Code != http.StatusOK {
		t.Fatalf("update commands: %d %s", w.Code, w.Body.String())
	}
	var out relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode update commands: %v", err)
	}
	if out.Run.Stage != issuerelay.StageCoding || out.Run.Round != 1 || out.Run.Revision != started.Run.Revision+1 {
		t.Fatalf("updated run = stage %q round %d revision %d", out.Run.Stage, out.Run.Round, out.Run.Revision)
	}
	if out.Run.ActiveTaskID == nil || *out.Run.ActiveTaskID != *started.Run.ActiveTaskID {
		t.Fatalf("updating the commands changed the active task: %v", out.Run.ActiveTaskID)
	}
	if out.Run.FullTestCmd == nil || *out.Run.FullTestCmd != "cargo test -p relay" {
		t.Fatalf("full_test_cmd = %v", out.Run.FullTestCmd)
	}
	if out.Run.FocusedTestCmd == nil || *out.Run.FocusedTestCmd != "go test ./internal/issuerelay/..." {
		t.Fatalf("an omitted focused_test_cmd was not preserved: %v", out.Run.FocusedTestCmd)
	}
	if stored := f.run(t); stored.FullTestCmd.String != "cargo test -p relay" || stored.Stage != issuerelay.StageCoding || stored.Round != 1 {
		t.Fatalf("stored run = %+v", stored)
	}

	w = patchRelayCommands(f.issueID, map[string]any{"focused_test_cmd": "   "})
	if w.Code != http.StatusOK {
		t.Fatalf("clear focused command: %d %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode cleared commands: %v", err)
	}
	if out.Run.FocusedTestCmd != nil || out.Run.FullTestCmd == nil || *out.Run.FullTestCmd != "cargo test -p relay" {
		t.Fatalf("cleared run = focused %v full %v", out.Run.FocusedTestCmd, out.Run.FullTestCmd)
	}

	// Only a person changes the relay over HTTP; the management agent reaches
	// the same handler through its own endpoint.
	req := relayURLParam("PATCH", map[string]any{"full_test_cmd": "true"}, map[string]string{"id": f.issueID})
	req.Header.Set("X-Actor-Source", "task_token")
	w = httptest.NewRecorder()
	RequireHumanActor(http.HandlerFunc(testHandler.UpdateIssueRelayCommands)).ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("machine credential: %d %s, want 403", w.Code, w.Body.String())
	}
	if f.run(t).FullTestCmd.String != "cargo test -p relay" {
		t.Fatal("a refused update changed the stored command")
	}

	other := dbfx.Issue(t, "relay commands issue without a relay")
	if w := patchRelayCommands(other, map[string]any{"full_test_cmd": "make check"}); w.Code != http.StatusNotFound {
		t.Fatalf("update without a relay: %d %s, want 404", w.Code, w.Body.String())
	}

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "FULL_TEST: PASS\nall green")
	if run := f.run(t); run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %s, want approved", run.Stage)
	}
	if w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "make check"}); w.Code != http.StatusConflict {
		t.Fatalf("update an approved relay: %d %s, want 409", w.Code, w.Body.String())
	}
	if f.run(t).FullTestCmd.String != "cargo test -p relay" {
		t.Fatal("a refused update changed the stored command")
	}
}

// The fixed command is the one the next full test runs: a note built before
// the fix would send the agent back to the command that does not work.
func TestIssueRelayResumeAfterCommandFixRunsTheNewFullTestCommand(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "just test")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	failRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "just: command not found")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
	}
	settlePendingRelayDecisions(t, blocked.ID)

	if w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"}); w.Code != http.StatusOK {
		t.Fatalf("update commands: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageB2Blocked || run.Round != 1 || run.FullTestCmd.String != "cargo test -p relay" {
		t.Fatalf("blocked run after the fix = %+v", run)
	}
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting || run.Round != 1 {
		t.Fatalf("resumed run = stage %s round %d", run.Stage, run.Round)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, "cargo test -p relay") || strings.Contains(note, "just test") {
		t.Fatalf("resumed full-test handoff = %q", note)
	}

	// The same holds for a run paused in full testing whose task is gone.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, uuidToString(f.run(t).ActiveTaskID))
	w := httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK || f.run(t).Stage != issuerelay.StagePaused {
		t.Fatalf("pause: %d %s", w.Code, w.Body.String())
	}
	if w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "make check"}); w.Code != http.StatusOK {
		t.Fatalf("update commands while paused: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StagePaused || run.PausedFromStage.String != issuerelay.StageFullTesting || run.Round != 1 {
		t.Fatalf("paused run after the fix = %+v", run)
	}
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("resumed stage = %s, want full_testing", run.Stage)
	}
	note = f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, "make check") || strings.Contains(note, "cargo test -p relay") {
		t.Fatalf("resumed full-test handoff = %q", note)
	}
}

// A blocked host and a lead that keeps proposing commands must reach the
// budget: every re-test spends a round, and the round after the last one ends
// on a person with the lead's answer recorded and no task dispatched.
func TestIssueRelayEnvBlockedFullTestLeadReTestsEndAtTheBudget(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	reachEnvBlockedLead(t, f)
	// Start from the last two rounds: the bound is what is under test, not the
	// eight re-tests before it.
	dbfx.Exec(t, `UPDATE issue_relay_run SET round = 8 WHERE issue_id = $1`, f.issueID)
	const answer = "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg"

	for _, round := range []int32{9, 10} {
		if run := f.run(t); run.Stage != issuerelay.StageB1Pending || run.Round != round-1 {
			t.Fatalf("run before the lead's answer = stage %s round %d, want b1_pending round %d", run.Stage, run.Round, round-1)
		}
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID), answer)
		run := f.run(t)
		if run.Stage != issuerelay.StageFullTesting || run.Round != round || run.FullTestCmd.String != "go test ./internal/issuerelay" {
			t.Fatalf("re-test = stage %s round %d command %q", run.Stage, run.Round, run.FullTestCmd.String)
		}
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "FULL_TEST: ENV_BLOCKED\nprotoc is not installed")
	}

	if run := f.run(t); run.Stage != issuerelay.StageB1Pending || run.Round != 10 {
		t.Fatalf("run after the second block = stage %s round %d", run.Stage, run.Round)
	}
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID), answer)

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.Round != 10 || run.ActiveTaskID.Valid ||
		run.BlockedReason.String != "Limit reached: 10 rounds completed" || run.FullTestCmd.String != "go test ./internal/issuerelay" {
		t.Fatalf("run at the budget = %+v", run)
	}
	resolved, pending := 0, 0
	for _, d := range f.decisions(t, uuidToString(run.ID)) {
		switch {
		case d.Category == issuerelay.DecisionB1 && d.Status == issuerelay.StatusResolved &&
			d.ChosenOption.String == "UPDATE_FULL_TEST" && d.DecisionSource.String == issuerelay.SourceLeadAgent:
			resolved++
		case d.Category == issuerelay.DecisionB2 && d.Status == issuerelay.StatusPending && d.Title == "Limit reached: 10 rounds completed":
			pending++
		default:
			t.Fatalf("unexpected decision = %+v", d)
		}
	}
	if resolved != 3 || pending != 1 {
		t.Fatalf("decisions = %d settled B1 and %d pending B2, want 3 and 1", resolved, pending)
	}
	if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
		t.Fatalf("inbox = %d live tasks = %d", f.relayInboxCount(t), f.liveTasks(t))
	}
}

// The two test-command answers settle a full test the host could not run. On a
// reviewer's B1 they would approve or re-test code the reviewer asked to
// revise, so the run blocks on a person with the reviewer's options instead.
func TestIssueRelayReviewerB1RejectsLeadTestCommandAnswers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	for _, tc := range []struct{ name, answer, chosen string }{
		{"approve as is", "LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: not worth a round", "APPROVE_AS_IS"},
		{"update full test", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: not worth a round", "UPDATE_FULL_TEST"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRelayFixture(t)
			f.start(t, true, "make check")
			completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
			completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
				"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")
			if run := f.run(t); run.Stage != issuerelay.StageB1Pending {
				t.Fatalf("stage = %s, want b1_pending", run.Stage)
			}
			coderTasks := f.taskCountFor(t, f.coderID)

			completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID), tc.answer)

			run := f.run(t)
			if run.Stage != issuerelay.StageB2Blocked || run.Round != 1 || run.ActiveTaskID.Valid || run.FullTestCmd.String != "make check" {
				t.Fatalf("run after %s = %+v", tc.chosen, run)
			}
			if !strings.Contains(run.BlockedReason.String, tc.chosen) || !strings.Contains(run.BlockedReason.String, "reviewer's B1") {
				t.Fatalf("blocked_reason = %q", run.BlockedReason.String)
			}
			if n := f.taskCountFor(t, f.coderID); n != coderTasks {
				t.Fatalf("%s dispatched %d coding tasks", tc.chosen, n-coderTasks)
			}
			byCategory := map[string]db.IssueRelayDecision{}
			for _, d := range f.decisions(t, uuidToString(run.ID)) {
				byCategory[d.Category] = d
			}
			b1, b2 := byCategory[issuerelay.DecisionB1], byCategory[issuerelay.DecisionB2]
			if b1.Status != issuerelay.StatusResolved || b1.ChosenOption.String != tc.chosen || b1.DecisionSource.String != issuerelay.SourceLeadAgent {
				t.Fatalf("settled B1 = %+v", b1)
			}
			if b2.Status != issuerelay.StatusPending || b2.Title != "cache the lookup?" || len(decodeRelayOptions(b2.OptionsJson)) != 2 {
				t.Fatalf("pending B2 = %+v", b2)
			}
			if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
				t.Fatalf("inbox = %d live tasks = %d", f.relayInboxCount(t), f.liveTasks(t))
			}
		})
	}
}

// A full-test task still running was started with the stored command, so
// replacing it now would count that task's verdict for a command that never
// ran. The focused command is none of its business, and once the task is
// terminal the stored command can change again — for a person even while the
// B2 a failed test raised is pending.
func TestIssueRelayCommandUpdateRefusesALiveFullTest(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	fullTest := f.latestTaskFor(t, f.coderID)
	before := f.run(t)
	if before.Stage != issuerelay.StageFullTesting || uuidToString(before.ActiveTaskID) != uuidToString(fullTest.ID) {
		t.Fatalf("run before the update = %+v", fullTest)
	}

	w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"})
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "full test is running") {
		t.Fatalf("replacing the command of a live full test: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.FullTestCmd.String != "make check" || run.Revision != before.Revision || f.liveTasks(t) != 1 {
		t.Fatalf("a refused update changed the run: %+v", run)
	}

	w = patchRelayCommands(f.issueID, map[string]any{"focused_test_cmd": "go test ./internal/handler"})
	if w.Code != http.StatusOK {
		t.Fatalf("updating the focused command: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.FocusedTestCmd.String != "go test ./internal/handler" || run.FullTestCmd.String != "make check" {
		t.Fatalf("run after the focused update = %+v", run)
	}

	failRelayTask(t, uuidToString(fullTest.ID), "make: command not found")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage after the failed full test = %s, want b2_blocked", blocked.Stage)
	}
	w = patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"})
	if w.Code != http.StatusOK {
		t.Fatalf("replacing the command after the task ended: %d %s", w.Code, w.Body.String())
	}
	if run := f.run(t); run.FullTestCmd.String != "cargo test -p relay" || run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("run after the command fix = %+v", run)
	}
}

// Pausing does not stop the full-test task and a resume keeps it, so a paused
// run is refused for as long as that task is live. Once it has ended, nothing
// will report for the old command and the stored one can change.
func TestIssueRelayCommandUpdateRefusesAPausedLiveFullTest(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	for _, ended := range []string{"cancelled", "completed"} {
		t.Run(ended, func(t *testing.T) {
			f := newRelayFixture(t)
			f.start(t, false, "make check")
			completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
			completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
			fullTest := f.latestTaskFor(t, f.coderID)

			w := httptest.NewRecorder()
			testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
			paused := f.run(t)
			if w.Code != http.StatusOK || paused.Stage != issuerelay.StagePaused || paused.PausedFromStage.String != issuerelay.StageFullTesting {
				t.Fatalf("pause during full testing: %d %s, run %+v", w.Code, w.Body.String(), paused)
			}

			w = patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"})
			if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "full test is running") {
				t.Fatalf("replacing the command of a paused live full test: %d %s", w.Code, w.Body.String())
			}
			if run := f.run(t); run.FullTestCmd.String != "make check" || run.Revision != paused.Revision || f.liveTasks(t) != 1 {
				t.Fatalf("a refused update changed the run: %+v", run)
			}

			dbfx.Exec(t, `UPDATE agent_task_queue SET status = $2, completed_at = now() WHERE id = $1`, fullTest.ID, ended)
			w = patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "cargo test -p relay"})
			if w.Code != http.StatusOK {
				t.Fatalf("replacing the command after the task %s: %d %s", ended, w.Code, w.Body.String())
			}
			if run := f.run(t); run.FullTestCmd.String != "cargo test -p relay" || run.Stage != issuerelay.StagePaused {
				t.Fatalf("run after the command fix = %+v", run)
			}
			// Resuming dispatches a new full test, and it is the fixed command
			// that runs: the ended task never reported for the old one.
			if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
				t.Fatalf("resume: %d %s", w.Code, w.Body.String())
			}
			if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
				t.Fatalf("resumed stage = %s, want full_testing", run.Stage)
			}
			note := f.latestTaskFor(t, f.coderID).HandoffNote.String
			if !strings.Contains(note, "cargo test -p relay") || strings.Contains(note, "make check") {
				t.Fatalf("resumed full-test handoff = %q", note)
			}
		})
	}
}

// A command update that lands after the callback read the run bumps the
// revision. The transition must not be dropped for that: it is recomputed
// against the reloaded run, which here is what turns the approval into a
// finished run — the person cleared the full test command, so none is due.
func TestIssueRelayCommandUpdateBetweenReadAndAdvanceIsNotDropped(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	review := uuidToString(f.latestTaskFor(t, f.reviewerID).ID)
	markRelayTaskRunning(t, review)
	stale := f.run(t)
	// The task's terminal transaction commits, then a person clears the full
	// test command before the relay's half of the callback runs.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, review)
	if w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": ""}); w.Code != http.StatusOK {
		t.Fatalf("clear the full test command: %d %s", w.Code, w.Body.String())
	}
	if f.run(t).Revision == stale.Revision {
		t.Fatal("the command update did not bump the revision the callback read")
	}
	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(review))
	if err != nil {
		t.Fatalf("load the review task: %v", err)
	}

	testHandler.advanceRelayFrom(context.Background(), task, stale, true, "VERDICT: APPROVE", "")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved || uuidToString(run.LastProcessedTaskID) != review || run.ActiveTaskID.Valid {
		t.Fatalf("run after the interleaved update = %+v", run)
	}
	if f.liveTasks(t) != 0 {
		t.Fatalf("the dropped transition left %d live tasks", f.liveTasks(t))
	}
}

// The same interleaving must not advance a run that stopped waiting on the
// task: a pause wins, and the callback's stale transition is dropped for good.
func TestIssueRelayCommandUpdateThenPauseDropsTheStaleTransition(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	review := uuidToString(f.latestTaskFor(t, f.reviewerID).ID)
	markRelayTaskRunning(t, review)
	stale := f.run(t)
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, review)
	if w := patchRelayCommands(f.issueID, map[string]any{"focused_test_cmd": "go test ./internal/handler"}); w.Code != http.StatusOK {
		t.Fatalf("update the focused command: %d %s", w.Code, w.Body.String())
	}
	w := httptest.NewRecorder()
	testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("pause: %d %s", w.Code, w.Body.String())
	}
	task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(review))
	if err != nil {
		t.Fatalf("load the review task: %v", err)
	}

	testHandler.advanceRelayFrom(context.Background(), task, stale, true, "VERDICT: APPROVE", "")

	run := f.run(t)
	if run.Stage != issuerelay.StagePaused || run.PausedFromStage.String != issuerelay.StageReviewing || f.liveTasks(t) != 0 {
		t.Fatalf("a paused run was advanced by a stale callback: %+v", run)
	}
}

// reachEnvBlockedLead drives a lead-backed relay from start to the B1 the lead
// answers: the review approved, and the full suite could not run on the host.
func reachEnvBlockedLead(t *testing.T, f relayFixture) {
	t.Helper()
	f.start(t, true, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %s, want full_testing", run.Stage)
	}
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "FULL_TEST: ENV_BLOCKED\nprotoc is not installed")
}

// A full suite the host cannot run is the lead's call when the relay has one:
// the review already approved, so what is left is the test command. The lead
// replaces it, the run tests again with the new command, and nothing reaches a
// person.
func TestIssueRelayEnvBlockedFullTestLeadUpdatesTheCommand(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	reachEnvBlockedLead(t, f)

	run := f.run(t)
	if run.Stage != issuerelay.StageB1Pending || run.Round != 1 || run.FullTestCmd.String != "make check" {
		t.Fatalf("run after ENV_BLOCKED = %+v", run)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB1 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v", decisions)
	}
	if decisions[0].Title != "Full test blocked by environment" || !strings.Contains(decisions[0].ContextSummary, "protoc is not installed") {
		t.Fatalf("B1 decision = %+v", decisions[0])
	}
	leadTask := f.latestTaskFor(t, f.leadID)
	if uuidToString(leadTask.ID) != uuidToString(run.ActiveTaskID) {
		t.Fatalf("active task %s is not the lead's task %s", uuidToString(run.ActiveTaskID), uuidToString(leadTask.ID))
	}
	note := leadTask.HandoffNote.String
	if !strings.Contains(note, "Current full_test_cmd: make check") || !strings.Contains(note, "UPDATE_FULL_TEST") {
		t.Fatalf("lead handoff = %q", note)
	}
	if f.relayInboxCount(t) != 0 {
		t.Fatalf("a lead-settled block must not notify a person: inbox = %d", f.relayInboxCount(t))
	}

	completeRelayTask(t, uuidToString(leadTask.ID),
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg")

	// The re-test spends a round, so repeated blocks cannot loop at one round.
	run = f.run(t)
	if run.Stage != issuerelay.StageFullTesting || run.Round != 2 || run.FullTestCmd.String != "go test ./internal/issuerelay" {
		t.Fatalf("run after the lead = %+v", run)
	}
	settled := f.decisions(t, uuidToString(run.ID))[0]
	if settled.Status != issuerelay.StatusResolved || settled.DecisionSource.String != issuerelay.SourceLeadAgent ||
		settled.ChosenOption.String != "UPDATE_FULL_TEST" || settled.ResolutionNote.String != "narrow to affected pkg" ||
		settled.ResolvedByActorType.String != "agent" || uuidToString(settled.ResolvedByActorID) != f.leadID {
		t.Fatalf("settled B1 = %+v", settled)
	}
	retest := f.latestTaskFor(t, f.coderID)
	if uuidToString(retest.ID) != uuidToString(run.ActiveTaskID) {
		t.Fatalf("active task %s is not the coder's re-test %s", uuidToString(run.ActiveTaskID), uuidToString(retest.ID))
	}
	note = retest.HandoffNote.String
	if !strings.Contains(note, "Relay round 2/10 — Full test") || !strings.Contains(note, "go test ./internal/issuerelay") || strings.Contains(note, "make check") {
		t.Fatalf("re-test handoff = %q", note)
	}
	if f.relayInboxCount(t) != 0 || f.liveTasks(t) != 1 {
		t.Fatalf("inbox = %d live tasks = %d", f.relayInboxCount(t), f.liveTasks(t))
	}

	completeRelayTask(t, uuidToString(retest.ID), "FULL_TEST: PASS\nall green")
	if run := f.run(t); run.Stage != issuerelay.StageApproved || run.Round != 2 || f.liveTasks(t) != 0 {
		t.Fatalf("run after PASS = stage %s round %d live tasks %d", run.Stage, run.Round, f.liveTasks(t))
	}
}

// The same block settles without another test run when the lead accepts the
// reviewed work as it stands.
func TestIssueRelayEnvBlockedFullTestLeadApprovesAsIs(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	reachEnvBlockedLead(t, f)
	coderTasks := f.taskCountFor(t, f.coderID)

	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID),
		"LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: review approved; the host lacks protoc")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved || run.Round != 1 || run.ActiveTaskID.Valid ||
		run.PendingHandoffNote.Valid || run.BlockedReason.Valid {
		t.Fatalf("approved run = %+v", run)
	}
	if run.FullTestCmd.String != "make check" || run.LastSummary.String != "review approved; the host lacks protoc" {
		t.Fatalf("approved run commands/summary = %q / %q", run.FullTestCmd.String, run.LastSummary.String)
	}
	settled := f.decisions(t, uuidToString(run.ID))[0]
	if settled.Category != issuerelay.DecisionB1 || settled.Status != issuerelay.StatusResolved ||
		settled.DecisionSource.String != issuerelay.SourceLeadAgent || settled.ChosenOption.String != "APPROVE_AS_IS" ||
		settled.ResolutionNote.String != "review approved; the host lacks protoc" || settled.ResolvedByActorType.String != "agent" {
		t.Fatalf("settled B1 = %+v", settled)
	}
	if n := f.taskCountFor(t, f.coderID); n != coderTasks {
		t.Fatalf("approving as-is dispatched %d coding tasks", n-coderTasks)
	}
	if f.liveTasks(t) != 0 || f.relayInboxCount(t) != 0 {
		t.Fatalf("live tasks = %d inbox = %d", f.liveTasks(t), f.relayInboxCount(t))
	}
}

// A lead that replaces the command without naming one must not send the run
// back to the command that does not work; the block lands on a person with the
// stored command untouched.
func TestIssueRelayEnvBlockedFullTestLeadWithoutACommandBlocks(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	reachEnvBlockedLead(t, f)
	coderTasks := f.taskCountFor(t, f.coderID)

	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID),
		"LEAD_DECISION: UPDATE_FULL_TEST\nRATIONALE: narrow to affected pkg")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid || run.FullTestCmd.String != "make check" {
		t.Fatalf("run after a commandless lead answer = %+v", run)
	}
	if n := f.taskCountFor(t, f.coderID); n != coderTasks {
		t.Fatalf("a commandless lead answer dispatched %d coding tasks", n-coderTasks)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 2 {
		t.Fatalf("decisions = %+v, want the escalated B1 and a pending B2", decisions)
	}
	byCategory := map[string]db.IssueRelayDecision{}
	for _, d := range decisions {
		byCategory[d.Category] = d
	}
	if b1 := byCategory[issuerelay.DecisionB1]; b1.Status != issuerelay.StatusResolved || b1.ChosenOption.String != "ESCALATE_B2" ||
		b1.DecisionSource.String != issuerelay.SourceLeadAgent {
		t.Fatalf("escalated B1 = %+v", b1)
	}
	if b2 := byCategory[issuerelay.DecisionB2]; b2.Status != issuerelay.StatusPending || b2.Title != "Full test blocked by environment" {
		t.Fatalf("pending B2 = %+v", b2)
	}
	if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
		t.Fatalf("inbox = %d live tasks = %d", f.relayInboxCount(t), f.liveTasks(t))
	}
}

func TestIssueRelayBudgetCostThresholdBlocksAndResumesOrPauses(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0.50")
	t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "0")

	t.Run("continue option A lets relay proceed", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		// 0.75 USD = 7_500_000_000 ticks > 0.50 USD limit
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(coderTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 7_500_000_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
			t.Fatalf("expected b2_blocked after exceeding cost budget, got %+v", run)
		}
		if !strings.Contains(run.BlockedReason.String, "Relay budget threshold exceeded") {
			t.Fatalf("blocked_reason = %q", run.BlockedReason.String)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Title != "Relay budget threshold exceeded" {
			t.Fatalf("decisions = %+v", decisions)
		}
		var opts []issuerelay.Option
		if err := json.Unmarshal(decisions[0].OptionsJson, &opts); err != nil || len(opts) != 2 || opts[0].ID != "A" || opts[1].ID != "B" {
			t.Fatalf("options = %s (%v)", string(decisions[0].OptionsJson), err)
		}
		if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
			t.Fatalf("inbox = %d live = %d", f.relayInboxCount(t), f.liveTasks(t))
		}

		// Resolve with Option A (Continue) -> replays deferred coding -> reviewing transition without an extra coding round
		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option": "A", "resolution_note": "approved extra spend",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option A: %d %s", w.Code, w.Body.String())
		}
		run = f.run(t)
		if run.Stage != issuerelay.StageReviewing || run.Round != 1 || !run.ActiveTaskID.Valid {
			t.Fatalf("expected reviewing round 1 with active task after Option A, got %+v", run)
		}
		if strings.Contains(run.PendingHandoffNote.String, relayDeferredPlanPrefix) {
			t.Fatalf("pending_handoff_note leaked deferred envelope: %q", run.PendingHandoffNote.String)
		}
		if f.taskCountFor(t, f.coderID) != 1 || f.taskCountFor(t, f.reviewerID) != 1 {
			t.Fatalf("expected 1 coder and 1 reviewer task after Option A replay, got coder=%d reviewer=%d",
				f.taskCountFor(t, f.coderID), f.taskCountFor(t, f.reviewerID))
		}
		activeTask := f.latestTaskFor(t, f.reviewerID)
		if !sameUUID(run.ActiveTaskID, activeTask.ID) {
			t.Fatalf("active task %v does not match reviewer task %v", run.ActiveTaskID, activeTask.ID)
		}
		// Reviewer finishes still over budget -> override lets it advance to approved
		completeRelayTask(t, uuidToString(run.ActiveTaskID), "VERDICT: APPROVE")
		run = f.run(t)
		if run.Stage != issuerelay.StageApproved {
			t.Fatalf("expected approved after Option A budget override, got %+v", run)
		}
	})

	t.Run("pause option B pauses relay without dispatching", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(coderTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 6_000_000_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("expected b2_blocked, got %+v", run)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		coderCount := f.taskCountFor(t, f.coderID)

		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option": "B", "resolution_note": "pause for review",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option B: %d %s", w.Code, w.Body.String())
		}
		run = f.run(t)
		if run.Stage != issuerelay.StagePaused || run.ActiveTaskID.Valid {
			t.Fatalf("expected paused after Option B, got %+v", run)
		}
		if strings.Contains(run.PendingHandoffNote.String, relayDeferredPlanPrefix) {
			t.Fatalf("paused pending_handoff_note leaked deferred envelope: %q", run.PendingHandoffNote.String)
		}
		if f.taskCountFor(t, f.coderID) != coderCount {
			t.Fatalf("Option B should not dispatch another coding task")
		}
	})
}

func TestIssueRelayBudgetContinueReplaysDeferredStages(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0.50")
	t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "0")

	t.Run("reviewing to full_testing replays full test without extra coding round", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		coderTask := f.latestTaskFor(t, f.coderID)
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		reviewerTask := f.latestTaskFor(t, f.reviewerID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(reviewerTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 7_500_000_000,
		})
		completeRelayTask(t, uuidToString(reviewerTask.ID), "VERDICT: APPROVE")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.Round != 1 {
			t.Fatalf("expected b2_blocked at round 1, got %+v", run)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option": "A", "resolution_note": "finish full test",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option A: %d %s", w.Code, w.Body.String())
		}

		run = f.run(t)
		if run.Stage != issuerelay.StageFullTesting || run.Round != 1 || run.FullTestCmd.String != "go test ./..." || !run.ActiveTaskID.Valid {
			t.Fatalf("expected full_testing round 1 with full_test_cmd preserved, got %+v", run)
		}
		if strings.Contains(run.PendingHandoffNote.String, relayDeferredPlanPrefix) || !relayNoteMentionsFullTest(run.PendingHandoffNote.String) {
			t.Fatalf("unexpected pending_handoff_note: %q", run.PendingHandoffNote.String)
		}
		if f.taskCountFor(t, f.coderID) != 2 {
			t.Fatalf("expected 2 coder tasks (coding + full_test), got %d", f.taskCountFor(t, f.coderID))
		}
	})

	t.Run("reviewing to b1_pending replays lead escalation and creates B1 decision", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, true, "go test ./...")
		coderTask := f.latestTaskFor(t, f.coderID)
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		reviewerTask := f.latestTaskFor(t, f.reviewerID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(reviewerTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 7_500_000_000,
		})
		completeRelayTask(t, uuidToString(reviewerTask.ID),
			"VERDICT: REVISE\n[B1] Choose cache strategy\nOption A: In-memory\nOption B: Redis\nRecommended: A")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.Round != 1 {
			t.Fatalf("expected b2_blocked at round 1, got %+v", run)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 {
			t.Fatalf("expected only pending B2 while blocked, got %+v", decisions)
		}

		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option": "A", "resolution_note": "let lead decide",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option A: %d %s", w.Code, w.Body.String())
		}

		run = f.run(t)
		if run.Stage != issuerelay.StageB1Pending || run.Round != 1 || !run.ActiveTaskID.Valid {
			t.Fatalf("expected b1_pending round 1 with lead task, got %+v", run)
		}
		if f.taskCountFor(t, f.coderID) != 1 || f.taskCountFor(t, f.leadID) != 1 {
			t.Fatalf("expected 1 coder and 1 lead task, got coder=%d lead=%d",
				f.taskCountFor(t, f.coderID), f.taskCountFor(t, f.leadID))
		}
		leadTask := f.latestTaskFor(t, f.leadID)
		if !sameUUID(run.ActiveTaskID, leadTask.ID) {
			t.Fatalf("active task %v does not match lead task %v", run.ActiveTaskID, leadTask.ID)
		}
		var pendingB1 *db.IssueRelayDecision
		for _, d := range f.decisions(t, uuidToString(run.ID)) {
			if d.Category == issuerelay.DecisionB1 && d.Status == issuerelay.StatusPending {
				copyD := d
				pendingB1 = &copyD
			}
		}
		if pendingB1 == nil || !strings.Contains(pendingB1.Title, "Choose cache strategy") {
			t.Fatalf("expected replayed pending B1 decision, got %+v", f.decisions(t, uuidToString(run.ID)))
		}
		completeRelayTask(t, uuidToString(leadTask.ID), "LEAD_DECISION: A\nRATIONALE: simpler for now")
		run = f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 2 {
			t.Fatalf("expected coding round 2 after lead answered replayed B1, got %+v", run)
		}
	})

	t.Run("round 9 force_fresh_session survives budget block", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		run := f.run(t)
		dbfx.Exec(t, `UPDATE issue_relay_run SET round = 9 WHERE id = $1`, uuidToString(run.ID))
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(coderTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 7_500_000_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Round 9 changes.")

		run = f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.Round != 9 {
			t.Fatalf("expected b2_blocked at round 9, got %+v", run)
		}
		deferred, ok := decodeDeferredRelayPlan(run.PendingHandoffNote.String)
		if !ok || deferred.Stage != issuerelay.StageReviewing || deferred.Round != 9 || !deferred.ForceFresh {
			t.Fatalf("expected deferred reviewing round 9 with force_fresh=true, got ok=%v %+v", ok, deferred)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option": "A",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option A: %d %s", w.Code, w.Body.String())
		}
		var out relayCallResponse
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if out.Run.Stage != issuerelay.StageReviewing || out.Run.Round != 9 || !out.Run.ForceFreshSession {
			t.Fatalf("expected reviewing round 9 force_fresh_session=true, got %+v", out.Run)
		}
	})
}

func TestIssueRelayBudgetDurationThresholdAndZeroDisabled(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Run("zero disables guardrail", func(t *testing.T) {
		t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0")
		t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "0")
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(coderTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 50_000_000_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")
		if run := f.run(t); run.Stage != issuerelay.StageReviewing {
			t.Fatalf("expected reviewing with budget disabled, got %+v", run)
		}
	})

	t.Run("duration threshold blocks relay", func(t *testing.T) {
		t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0")
		t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "10")
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		started := time.Now().Add(-15 * time.Minute)
		completed := time.Now()
		dbfx.Exec(t, `UPDATE agent_task_queue SET started_at = $2, completed_at = $3 WHERE id = $1`, uuidToString(coderTask.ID), started, completed)
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
			t.Fatalf("expected b2_blocked after exceeding duration budget, got %+v", run)
		}
		if !strings.Contains(run.BlockedReason.String, "duration") {
			t.Fatalf("blocked_reason = %q", run.BlockedReason.String)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Title != "Relay budget threshold exceeded" {
			t.Fatalf("decisions = %+v", decisions)
		}
	})

	t.Run("approved relay is not blocked by budget", func(t *testing.T) {
		t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0.10")
		t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "0")
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")
		reviewerTask := f.latestTaskFor(t, f.reviewerID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id": uuidToString(reviewerTask.ID), "provider": "antigravity", "model": "gemini-helium-high",
			"input_tokens": 500000, "cost_usd_ticks": 5_000_000_000,
		})
		completeRelayTask(t, uuidToString(reviewerTask.ID), "VERDICT: APPROVE")
		if run := f.run(t); run.Stage != issuerelay.StageApproved {
			t.Fatalf("expected approved relay not to be blocked by budget, got %+v", run)
		}
	})
}

func failRelayTaskWithError(t *testing.T, taskID, errMsg, failureReason string) {
	t.Helper()
	markRelayTaskRunning(t, taskID)
	w := httptest.NewRecorder()
	req := newOwnerDaemonRequest("POST", "/api/daemon/tasks/"+taskID+"/fail",
		map[string]any{"error": errMsg, "failure_reason": failureReason},
	)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("taskId", taskID)
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	testHandler.FailTask(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("fail task %s: %d %s", taskID, w.Code, w.Body.String())
	}
}

func (f relayFixture) relaySystemComments(t *testing.T) []string {
	t.Helper()
	rows, err := testPool.Query(context.Background(),
		`SELECT content FROM comment WHERE issue_id = $1 AND author_type = 'system' ORDER BY created_at ASC, id ASC`, f.issueID)
	if err != nil {
		t.Fatalf("list system comments: %v", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var content string
		if err := rows.Scan(&content); err != nil {
			t.Fatalf("scan system comment: %v", err)
		}
		out = append(out, content)
	}
	return out
}

func TestIssueRelayTransientErrorRetriesUpToThreeTimesThenBlocks(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	started := f.start(t, false, "")
	firstTaskID := *started.Run.ActiveTaskID
	firstTask, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(firstTaskID))
	if err != nil {
		t.Fatalf("load first task: %v", err)
	}
	staleRun := f.run(t)

	transientErrors := []string{
		"HTTP 429 Too Many Requests",
		"read tcp 10.0.0.1:443: connection reset by peer",
		"Post \"https://api.example.com\": unexpected EOF",
	}
	prevTaskID := firstTaskID
	for i, errMsg := range transientErrors {
		failRelayTaskWithError(t, prevTaskID, errMsg, "agent_error")
		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 1 || !run.ActiveTaskID.Valid {
			t.Fatalf("attempt %d: expected coding round 1 with active task, got %+v", i+1, run)
		}
		nextTaskID := uuidToString(run.ActiveTaskID)
		if nextTaskID == prevTaskID {
			t.Fatalf("attempt %d: active_task_id was not replaced", i+1)
		}
		if got := f.taskCountFor(t, f.coderID); got != i+2 {
			t.Fatalf("attempt %d: coder task count = %d, want %d", i+1, got, i+2)
		}
		if f.liveTasks(t) != 1 || f.relayInboxCount(t) != 0 {
			t.Fatalf("attempt %d: live = %d inbox = %d", i+1, f.liveTasks(t), f.relayInboxCount(t))
		}
		comments := f.relaySystemComments(t)
		if len(comments) != i+1 {
			t.Fatalf("attempt %d: system comments = %d, want %d (%v)", i+1, len(comments), i+1, comments)
		}
		wantMsg := "检测到瞬时网络/限流抖动，已自动重试第 " + string(rune('1'+i)) + "/3 次，未消耗评审轮次"
		if !strings.Contains(comments[i], wantMsg) {
			t.Fatalf("attempt %d: comment = %q, want substring %q", i+1, comments[i], wantMsg)
		}
		if i == 0 {
			// Replaying a stale terminal callback must be a no-op under revision CAS and last_processed_task_id.
			testHandler.advanceRelayFrom(context.Background(), firstTask, staleRun, false, transientErrors[0], "agent_error")
			if got := f.taskCountFor(t, f.coderID); got != 2 {
				t.Fatalf("replayed transient callback dispatched extra task: count=%d", got)
			}
			if got := len(f.relaySystemComments(t)); got != 1 {
				t.Fatalf("replayed transient callback posted extra comment: count=%d", got)
			}
		}
		prevTaskID = nextTaskID
	}

	// Fourth consecutive transient failure exceeds the 3-retry cap and escalates normally.
	failRelayTaskWithError(t, prevTaskID, "503 Service Unavailable", "agent_error")
	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked || blocked.Round != 1 || blocked.ActiveTaskID.Valid {
		t.Fatalf("4th failure: expected b2_blocked at round 1, got %+v", blocked)
	}
	if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
		t.Fatalf("4th failure: inbox = %d live = %d", f.relayInboxCount(t), f.liveTasks(t))
	}
	if got := len(f.relaySystemComments(t)); got != 3 {
		t.Fatalf("4th failure must not add a 4th retry comment, got %d", got)
	}
}

func TestIssueRelayTransientNonTransientErrorBlocksImmediately(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	started := f.start(t, false, "")
	failRelayTaskWithError(t, *started.Run.ActiveTaskID, "bash: syntax error: unexpected EOF", "agent_error")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
		t.Fatalf("expected immediate b2_blocked, got %+v", run)
	}
	if f.taskCountFor(t, f.coderID) != 1 || f.relayInboxCount(t) != 1 {
		t.Fatalf("tasks = %d inbox = %d, want 1 / 1", f.taskCountFor(t, f.coderID), f.relayInboxCount(t))
	}
	if got := len(f.relaySystemComments(t)); got != 0 {
		t.Fatalf("expected 0 retry comments, got %d", got)
	}
}

func TestIssueRelayTransientRetryIgnoredForNonWorkingStages(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Run("paused", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })
		started := f.start(t, false, "")
		w := httptest.NewRecorder()
		testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
		if w.Code != http.StatusOK {
			t.Fatalf("pause relay: %d %s", w.Code, w.Body.String())
		}
		failRelayTaskWithError(t, *started.Run.ActiveTaskID, "HTTP 429 Too Many Requests", "agent_error")
		run := f.run(t)
		if run.Stage != issuerelay.StagePaused {
			t.Fatalf("stage = %s, want paused", run.Stage)
		}
		if f.taskCountFor(t, f.coderID) != 1 || len(f.relaySystemComments(t)) != 0 {
			t.Fatalf("paused relay must not retry: tasks=%d comments=%d", f.taskCountFor(t, f.coderID), len(f.relaySystemComments(t)))
		}
	})

	t.Run("b2_blocked", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })
		started := f.start(t, false, "")
		failRelayTaskWithError(t, *started.Run.ActiveTaskID, "agent crashed", "agent_error")
		blocked := f.run(t)
		if blocked.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
		}
		task, _ := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(*started.Run.ActiveTaskID))
		testHandler.advanceRelayFrom(context.Background(), task, blocked, false, "HTTP 429 Too Many Requests", "agent_error")
		if f.run(t).Stage != issuerelay.StageB2Blocked || f.taskCountFor(t, f.coderID) != 1 || len(f.relaySystemComments(t)) != 0 {
			t.Fatalf("b2_blocked relay must not retry")
		}
	})

	t.Run("approved", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })
		f.start(t, false, "")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		reviewTask := f.latestTaskFor(t, f.reviewerID)
		completeRelayTask(t, uuidToString(reviewTask.ID), "VERDICT: APPROVE")
		approved := f.run(t)
		if approved.Stage != issuerelay.StageApproved {
			t.Fatalf("stage = %s, want approved", approved.Stage)
		}
		testHandler.advanceRelayFrom(context.Background(), reviewTask, approved, false, "502 Bad Gateway", "agent_error")
		if f.run(t).Stage != issuerelay.StageApproved || f.taskCountFor(t, f.reviewerID) != 1 || len(f.relaySystemComments(t)) != 0 {
			t.Fatalf("approved relay must not retry")
		}
	})
}

func TestIssueRelayTransientRetryPreservesReviewStageAndFreshSession(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	f.start(t, false, "")
	run := f.run(t)
	dbfx.Exec(t, `UPDATE issue_relay_run SET round = 9 WHERE id = $1`, uuidToString(run.ID))
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "round 9 changes")

	reviewTask := f.latestTaskFor(t, f.reviewerID)
	if !reviewTask.HandoffNote.Valid || !strings.Contains(reviewTask.HandoffNote.String, "Relay round 9/10 — Review") {
		t.Fatalf("round 9 review task missing its relay handoff note: %q", reviewTask.HandoffNote.String)
	}
	failRelayTaskWithError(t, uuidToString(reviewTask.ID), "The stream was interrupted. Please continue the task you were working on.", "agent_error")

	retriedRun := f.run(t)
	if retriedRun.Stage != issuerelay.StageReviewing || retriedRun.Round != 9 || !retriedRun.ActiveTaskID.Valid {
		t.Fatalf("expected reviewing round 9 with active task, got %+v", retriedRun)
	}
	retriedTask := f.latestTaskFor(t, f.reviewerID)
	if sameUUID(retriedTask.ID, reviewTask.ID) {
		t.Fatalf("expected new reviewer task after transient retry")
	}
	if !retriedTask.ForceFreshSession {
		t.Fatalf("round 9 review retry must preserve force_fresh_session=true")
	}
	if !retriedTask.HandoffNote.Valid || retriedTask.HandoffNote.String != reviewTask.HandoffNote.String {
		t.Fatalf("round 9 review retry lost handoff_note: got %q, want %q", retriedTask.HandoffNote.String, reviewTask.HandoffNote.String)
	}
	comments := f.relaySystemComments(t)
	if len(comments) != 1 || !strings.Contains(comments[0], "第 1/3 次") {
		t.Fatalf("unexpected retry comments: %v", comments)
	}
	completeRelayTask(t, uuidToString(retriedTask.ID), "VERDICT: APPROVE")
	if final := f.run(t); final.Stage != issuerelay.StageApproved || final.Round != 9 {
		t.Fatalf("expected approved round 9 after retry succeeded, got %+v", final)
	}
}

// Automatic retries of relay tasks must keep both the handoff note (the
// full-test command or review protocol) and the round-9 fresh-session reset;
// ordinary issue tasks keep the previous retry semantics.
func TestIssueRelayCreateRetryTaskPreservesRelayContext(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("relay round 9 review keeps handoff and fresh flag", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		parent := f.latestTaskFor(t, f.coderID)
		note := issuerelay.ReviewNote(9, 10, 8, "coder summary")
		dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now(), handoff_note = $2, force_fresh_session = TRUE WHERE id = $1`, uuidToString(parent.ID), note)
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parent.ID})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if !child.HandoffNote.Valid || child.HandoffNote.String != note {
			t.Fatalf("relay retry handoff_note = %q, want preserved note", child.HandoffNote.String)
		}
		if !child.ForceFreshSession {
			t.Fatal("relay retry lost force_fresh_session=true")
		}
	})

	t.Run("relay full test keeps handoff via last processed task", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		parent := f.latestTaskFor(t, f.coderID)
		note := issuerelay.FullTestNote(4, 10, "go test ./...")
		// Simulate a task enqueued before relay_task context existed: only the
		// relay run's last_processed_task_id proves provenance.
		dbfx.Exec(t, `UPDATE agent_task_queue SET context = NULL WHERE id = $1`, uuidToString(parent.ID))
		dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, last_processed_task_id = $2 WHERE issue_id = $1`, f.issueID, uuidToString(parent.ID))
		dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now(), handoff_note = $2, force_fresh_session = FALSE WHERE id = $1`, uuidToString(parent.ID), note)
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parent.ID})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if !child.HandoffNote.Valid || child.HandoffNote.String != note {
			t.Fatalf("full-test retry handoff_note = %q, want preserved note", child.HandoffNote.String)
		}
		if child.ForceFreshSession {
			t.Fatal("non-round-9 relay retry must not invent force_fresh_session=true")
		}
	})

	t.Run("ordinary issue keeps prior retry semantics", func(t *testing.T) {
		agentID := createHandlerTestAgent(t, "retry semantics "+uuid.NewString()[:8], nil)
		runtimeID := handlerTestRuntimeID(t)
		issueID := dbfx.Issue(t, "retry semantics issue "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":          runtimeID,
			"issue_id":            issueID,
			"status":              "failed",
			"completed_at":        testutil.Raw("now()"),
			"handoff_note":        "ordinary handoff",
			"force_fresh_session": true,
		})
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parseUUID(parentID)})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if child.HandoffNote.Valid {
			t.Fatalf("ordinary retry revived handoff_note %q", child.HandoffNote.String)
		}
		if child.ForceFreshSession {
			t.Fatal("ordinary retry must keep the prior force_fresh_session semantics")
		}

		inactiveIssueID := dbfx.Issue(t, "retry semantics inactive "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
		inactiveID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       inactiveIssueID,
			"status":         "failed",
			"completed_at":   testutil.Raw("now()"),
			"failure_reason": "codex_semantic_inactivity",
			"handoff_note":   "ordinary handoff",
		})
		inactiveChild, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parseUUID(inactiveID)})
		if err != nil {
			t.Fatalf("CreateRetryTask (semantic inactivity): %v", err)
		}
		if !inactiveChild.ForceFreshSession {
			t.Fatal("codex_semantic_inactivity must still force a fresh retry")
		}
		if inactiveChild.HandoffNote.Valid {
			t.Fatalf("ordinary semantic-inactivity retry revived handoff_note %q", inactiveChild.HandoffNote.String)
		}
	})

	t.Run("relay-prefixed handoff on ordinary issue keeps prior retry semantics", func(t *testing.T) {
		agentID := createHandlerTestAgent(t, "retry prefix semantics "+uuid.NewString()[:8], nil)
		runtimeID := handlerTestRuntimeID(t)
		issueID := dbfx.Issue(t, "retry prefix issue "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":          runtimeID,
			"issue_id":            issueID,
			"status":              "failed",
			"completed_at":        testutil.Raw("now()"),
			"handoff_note":        issuerelay.ReviewNote(9, 10, 8, "ordinary legacy client"),
			"force_fresh_session": true,
		})
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parseUUID(parentID)})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if child.HandoffNote.Valid {
			t.Fatalf("relay-prefixed ordinary retry revived handoff_note %q", child.HandoffNote.String)
		}
		if child.ForceFreshSession {
			t.Fatal("relay-prefixed ordinary retry must keep the prior force_fresh_session semantics")
		}
	})

	t.Run("unrelated relay run does not mark ordinary task as relay", func(t *testing.T) {
		f := newRelayFixture(t)
		relayTaskID := dbfx.Task(t, f.reviewerID, testutil.Cols{
			"runtime_id": f.runtimeID,
			"issue_id":   f.issueID,
			"status":     "queued",
		})
		dbfx.Insert(t, "issue_relay_run", testutil.Cols{
			"id":                 uuid.NewString(),
			"workspace_id":       testWorkspaceID,
			"issue_id":           f.issueID,
			"coder_agent_id":     f.coderID,
			"reviewer_agent_id":  f.reviewerID,
			"stage":              "reviewing",
			"round":              9,
			"created_by_user_id": testUserID,
			"active_task_id":     relayTaskID,
		})
		parentID := dbfx.Task(t, f.coderID, testutil.Cols{
			"runtime_id":          f.runtimeID,
			"issue_id":            f.issueID,
			"status":              "failed",
			"completed_at":        testutil.Raw("now()"),
			"handoff_note":        issuerelay.ReviewNote(9, 10, 8, "ordinary legacy client"),
			"force_fresh_session": true,
		})
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parseUUID(parentID)})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if child.HandoffNote.Valid {
			t.Fatalf("unrelated relay run revived ordinary handoff_note %q", child.HandoffNote.String)
		}
		if child.ForceFreshSession {
			t.Fatal("unrelated relay run must not mark an ordinary retry as relay")
		}
	})

	t.Run("relay submission provenance keeps handoff", func(t *testing.T) {
		f := newRelayFixture(t)
		note := issuerelay.ReviewNote(9, 10, 8, "submitted relay task")
		parentID := dbfx.Task(t, f.coderID, testutil.Cols{
			"runtime_id":          f.runtimeID,
			"issue_id":            f.issueID,
			"status":              "failed",
			"completed_at":        testutil.Raw("now()"),
			"handoff_note":        note,
			"force_fresh_session": true,
		})
		dbfx.Insert(t, "issue_relay_submission", testutil.Cols{
			"id":           uuid.NewString(),
			"workspace_id": testWorkspaceID,
			"issue_id":     f.issueID,
			"relay_run_id": uuid.NewString(),
			"task_id":      parentID,
			"stage":        "coding",
			"tool":         "relay_submit",
			"payload_json": testutil.Raw(`'{}'::jsonb`),
		})
		child, err := testHandler.Queries.CreateRetryTask(ctx, db.CreateRetryTaskParams{ID: parseUUID(parentID)})
		if err != nil {
			t.Fatalf("CreateRetryTask: %v", err)
		}
		if !child.HandoffNote.Valid || child.HandoffNote.String != note {
			t.Fatalf("submitted relay retry handoff_note = %q, want %q", child.HandoffNote.String, note)
		}
		if !child.ForceFreshSession {
			t.Fatal("submitted relay retry lost force_fresh_session=true")
		}
	})

	t.Run("daemon recovery retry chain keeps provenance before repointing", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })
		f.start(t, false, "")
		run := f.run(t)
		dbfx.Exec(t, `UPDATE issue_relay_run SET round = 9 WHERE id = $1`, uuidToString(run.ID))
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "round 9 changes")

		reviewTask := f.latestTaskFor(t, f.reviewerID)
		if !reviewTask.ForceFreshSession || !reviewTask.HandoffNote.Valid {
			t.Fatalf("round 9 review must start fresh with a handoff: fresh=%v note=%q", reviewTask.ForceFreshSession, reviewTask.HandoffNote.String)
		}
		// Simulate a task enqueued before relay_task context existed: the relay
		// run's active_task_id is its only provenance for the first retry.
		dbfx.Exec(t, `UPDATE agent_task_queue SET context = NULL WHERE id = $1`, uuidToString(reviewTask.ID))
		markRelayTaskRunning(t, uuidToString(reviewTask.ID))

		recoverReq := withURLParam(newOwnerDaemonRequest("POST", "/api/daemon/runtimes/"+f.runtimeID+"/recover-orphans", nil), "runtimeId", f.runtimeID)
		testutil.Call(t, testHandler.RecoverOrphanedTasks, recoverReq).Want(http.StatusOK)

		var attempt2ID string
		dbfx.QueryRow(t, `SELECT id::text FROM agent_task_queue WHERE retry_of_task_id = $1`, uuidToString(reviewTask.ID)).Scan(&attempt2ID)
		attempt2, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(attempt2ID))
		if err != nil {
			t.Fatalf("load recovery retry: %v", err)
		}
		if !attempt2.ForceFreshSession || attempt2.HandoffNote.String != reviewTask.HandoffNote.String {
			t.Fatalf("recovery retry lost relay context: fresh=%v note=%q", attempt2.ForceFreshSession, attempt2.HandoffNote.String)
		}
		afterRecovery := f.run(t)
		if !sameUUID(afterRecovery.ActiveTaskID, reviewTask.ID) {
			t.Fatalf("recovery repointed active_task_id to %s; want %s", uuidToString(afterRecovery.ActiveTaskID), uuidToString(reviewTask.ID))
		}

		// Drop the marker from the intermediate attempt too, so attempt 3 can find
		// provenance only by following retry_of_task_id back to the active task.
		dbfx.Exec(t, `UPDATE agent_task_queue SET context = NULL WHERE id = $1`, attempt2ID)
		failRelayTaskWithError(t, attempt2ID, "stream closed mid-response", "agent_error.provider_network")

		var attempt3ID string
		dbfx.QueryRow(t, `SELECT id::text FROM agent_task_queue WHERE retry_of_task_id = $1`, attempt2ID).Scan(&attempt3ID)
		attempt3, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(attempt3ID))
		if err != nil {
			t.Fatalf("load second retry: %v", err)
		}
		if !attempt3.ForceFreshSession {
			t.Fatal("attempt 3 lost force_fresh_session before active_task_id repointed")
		}
		if attempt3.HandoffNote.String != reviewTask.HandoffNote.String {
			t.Fatalf("attempt 3 lost handoff_note: got %q, want %q", attempt3.HandoffNote.String, reviewTask.HandoffNote.String)
		}
		if after := f.run(t); !sameUUID(after.ActiveTaskID, reviewTask.ID) {
			t.Fatalf("failure repointed active_task_id to %s; want %s", uuidToString(after.ActiveTaskID), uuidToString(reviewTask.ID))
		}
	})
}

func TestIssueRelayTransientFailureReasonOnlyRetriesCapAtThree(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	started := f.start(t, false, "")
	prevTaskID := *started.Run.ActiveTaskID
	for i := 0; i < issuerelay.MaxTransientRelayRetries; i++ {
		// Force attempt=max_attempts so FailTask exercises the relay retry path directly
		// instead of creating a queue-level retry child first.
		dbfx.Exec(t, `UPDATE agent_task_queue SET attempt = 3, max_attempts = 3 WHERE id = $1`, prevTaskID)
		failRelayTaskWithError(t, prevTaskID, "exit status 1", "agent_error.provider_network")

		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 1 || !run.ActiveTaskID.Valid {
			t.Fatalf("attempt %d: expected coding round 1 with active task, got %+v", i+1, run)
		}
		comments := f.relaySystemComments(t)
		if len(comments) != i+1 {
			t.Fatalf("attempt %d: system comments = %d, want %d (%v)", i+1, len(comments), i+1, comments)
		}
		wantMsg := "检测到瞬时网络/限流抖动，已自动重试第 " + string(rune('1'+i)) + "/3 次，未消耗评审轮次"
		if !strings.Contains(comments[i], wantMsg) {
			t.Fatalf("attempt %d: comment = %q, want substring %q", i+1, comments[i], wantMsg)
		}
		prevTaskID = uuidToString(run.ActiveTaskID)
	}

	// Fourth consecutive failure_reason-only transient failure must hit the cap and escalate.
	dbfx.Exec(t, `UPDATE agent_task_queue SET attempt = 3, max_attempts = 3 WHERE id = $1`, prevTaskID)
	failRelayTaskWithError(t, prevTaskID, "exit status 1", "agent_error.provider_network")

	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked || blocked.Round != 1 || blocked.ActiveTaskID.Valid {
		t.Fatalf("4th failure_reason-only failure: expected b2_blocked at round 1, got %+v", blocked)
	}
	if f.relayInboxCount(t) != 1 || f.liveTasks(t) != 0 {
		t.Fatalf("4th failure: inbox = %d live = %d", f.relayInboxCount(t), f.liveTasks(t))
	}
	if got := len(f.relaySystemComments(t)); got != issuerelay.MaxTransientRelayRetries {
		t.Fatalf("4th failure must not add another retry comment, got %d", got)
	}
}

func TestIssueRelayTransientIgnoresUnrelatedTaskFromSameAgent(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	// Seed an earlier unrelated failed task (no "Relay round " header) by the same coder agent.
	dbfx.Insert(t, "agent_task_queue", testutil.Cols{
		"agent_id":     f.coderID,
		"runtime_id":   f.runtimeID,
		"issue_id":     f.issueID,
		"status":       "failed",
		"error":        "HTTP 429 Too Many Requests",
		"handoff_note": "Manual mention task unrelated to relay",
		"created_at":   time.Now().Add(-5 * time.Minute),
	})

	started := f.start(t, false, "")
	failRelayTaskWithError(t, *started.Run.ActiveTaskID, "HTTP 429 Too Many Requests", "agent_error")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 1 || !run.ActiveTaskID.Valid {
		t.Fatalf("expected coding round 1 with active task, got %+v", run)
	}
	comments := f.relaySystemComments(t)
	if len(comments) != 1 || !strings.Contains(comments[0], "第 1/3 次") {
		t.Fatalf("unrelated manual task must not count against relay retries; comments = %v", comments)
	}
}

func TestListWorkspaceRelays_ExcludesClosedPausedPendingB2FromBoard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	base := time.Now().UTC().Add(-time.Hour)

	donePaused := dbfx.Issue(t, "board done paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	cancelledPaused := dbfx.Issue(t, "board cancelled paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "cancelled"})
	doneApproved := dbfx.Issue(t, "board done approved", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	doneCoding := dbfx.Issue(t, "board done coding", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	openB2 := dbfx.Issue(t, "board open b2", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})

	donePausedRun := insertWorkspaceRelayRun(t, f, donePaused, issuerelay.StagePaused, base.Add(time.Minute))
	cancelledPausedRun := insertWorkspaceRelayRun(t, f, cancelledPaused, issuerelay.StagePaused, base.Add(2*time.Minute))
	doneApprovedRun := insertWorkspaceRelayRun(t, f, doneApproved, issuerelay.StageApproved, base.Add(3*time.Minute))
	doneCodingRun := insertWorkspaceRelayRun(t, f, doneCoding, issuerelay.StageCoding, base.Add(4*time.Minute))
	openB2Run := insertWorkspaceRelayRun(t, f, openB2, issuerelay.StageB2Blocked, base.Add(5*time.Minute))

	insertWorkspaceRelayDecision(t, f, donePaused, donePausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done paused historical redline", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, donePaused, donePausedRun, issuerelay.DecisionB1, issuerelay.StatusResolved, "done paused historical lead call", base.Add(2*time.Minute))
	insertWorkspaceRelayDecision(t, f, cancelledPaused, cancelledPausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "cancelled paused historical redline", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, doneApproved, doneApprovedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done approved historical redline", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, doneCoding, doneCodingRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done coding active redline", base.Add(time.Minute))
	insertWorkspaceRelayDecision(t, f, openB2, openB2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "open active redline", base.Add(time.Minute))

	relays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, f.workspaceID, ""))

	for _, tc := range []struct {
		name  string
		runID string
	}{
		{"done paused", donePausedRun},
		{"cancelled paused", cancelledPausedRun},
		{"done approved", doneApprovedRun},
	} {
		summary := relaySummaryByRunID(t, relays, tc.runID)
		if summary.PendingB2Count != 0 || summary.PendingB2Decision != nil {
			t.Fatalf("%s board summary keeps pending B2: count=%d decision=%+v", tc.name, summary.PendingB2Count, summary.PendingB2Decision)
		}
	}

	doneCodingSummary := relaySummaryByRunID(t, relays, doneCodingRun)
	if doneCodingSummary.PendingB2Count != 1 || doneCodingSummary.PendingB2Decision == nil || doneCodingSummary.PendingB2Decision.Title != "done coding active redline" {
		t.Fatalf("closed active head lost its pending B2: %+v", doneCodingSummary)
	}
	openB2Summary := relaySummaryByRunID(t, relays, openB2Run)
	if openB2Summary.PendingB2Count != 1 || openB2Summary.PendingB2Decision == nil || openB2Summary.PendingB2Decision.Title != "open active redline" {
		t.Fatalf("open issue active B2 = count %d decision %+v", openB2Summary.PendingB2Count, openB2Summary.PendingB2Decision)
	}

	donePausedSummary := relaySummaryByRunID(t, relays, donePausedRun)
	if len(donePausedSummary.B1Decisions) != 1 || donePausedSummary.B1Decisions[0].Title != "done paused historical lead call" {
		t.Fatalf("done paused B1 decisions = %+v, want history preserved", donePausedSummary.B1Decisions)
	}

	req := relayURLParam("GET", nil, map[string]string{"id": donePaused})
	req.Header.Set("X-Workspace-ID", f.workspaceID)
	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get done paused relay: %d %s", w.Code, w.Body.String())
	}
	var single relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &single); err != nil {
		t.Fatalf("decode done paused relay: %v", err)
	}
	var pendingTitle string
	for _, d := range single.Decisions {
		if d.Category == issuerelay.DecisionB2 && d.Status == issuerelay.StatusPending {
			pendingTitle = d.Title
		}
	}
	if pendingTitle != "done paused historical redline" {
		t.Fatalf("single issue relay decisions = %+v, want historical pending B2 kept", single.Decisions)
	}
}

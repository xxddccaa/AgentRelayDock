package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// cancelRelayTask stops a task through the issue's cancel route, the way the
// execution log's Stop action does.
func cancelRelayTask(t *testing.T, issueID, taskID string) {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.CancelTask(w, relayURLParam("POST", nil, map[string]string{"id": issueID, "taskId": taskID}))
	if w.Code != http.StatusOK {
		t.Fatalf("cancel task %s: %d %s", taskID, w.Code, w.Body.String())
	}
}

// relayView reads the run the way a client renders it.
func relayView(t *testing.T, issueID string) RelayRunResponse {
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
	return view.Run
}

// captureRelayUpdated records the announcements for one run from now on.
func captureRelayUpdated(t *testing.T, runID string) func() []events.Event {
	t.Helper()
	var mu sync.Mutex
	var got []events.Event
	testHandler.Bus.Subscribe(protocol.EventIssueRelayUpdated, func(e events.Event) {
		payload, ok := e.Payload.(map[string]any)
		if !ok || payload["relay_run_id"] != runID {
			return
		}
		mu.Lock()
		got = append(got, e)
		mu.Unlock()
	})
	return func() []events.Event {
		mu.Lock()
		defer mu.Unlock()
		return append([]events.Event(nil), got...)
	}
}

// assertRelayPaused checks the state a cancelled active task must leave behind:
// the stage it was working is remembered, the dead task is unbound, and a person
// can resume the run.
func assertRelayPaused(t *testing.T, f relayFixture, wantStage string) {
	t.Helper()
	run := f.run(t)
	if run.Stage != issuerelay.StagePaused || run.PausedFromStage.String != wantStage || run.ActiveTaskID.Valid {
		t.Fatalf("cancelled %s task left the run at %+v", wantStage, run)
	}
	if view := relayView(t, f.issueID); !view.CanResume {
		t.Fatalf("a paused run must be resumable: %+v", view)
	}
	if f.liveTasks(t) != 0 {
		t.Fatalf("a cancelled active task left %d live tasks", f.liveTasks(t))
	}
}

// assertRelayResumes checks that resuming re-dispatches the paused stage to
// agentID and returns the fresh task.
func assertRelayResumes(t *testing.T, f relayFixture, wantStage, agentID, cancelledTaskID string) db.AgentTaskQueue {
	t.Helper()
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusOK {
		t.Fatalf("resume: %d %s", w.Code, w.Body.String())
	}
	run := f.run(t)
	if run.Stage != wantStage || run.PausedFromStage.Valid || !run.ActiveTaskID.Valid {
		t.Fatalf("resumed run = %+v, want %s with a new task", run, wantStage)
	}
	task := f.latestTaskFor(t, agentID)
	if uuidToString(task.ID) == cancelledTaskID || uuidToString(task.ID) != uuidToString(run.ActiveTaskID) {
		t.Fatalf("resume must dispatch a new task: active=%s latest=%s cancelled=%s",
			uuidToString(run.ActiveTaskID), uuidToString(task.ID), cancelledTaskID)
	}
	if f.liveTasks(t) != 1 {
		t.Fatalf("resume left %d live tasks, want exactly the redispatched one", f.liveTasks(t))
	}
	return task
}

// A cancelled task never delivers the terminal callback that advances a relay,
// so cancelling the run's own task must pause the run instead of leaving it
// waiting on a dead task forever.
func TestIssueRelayCancellingTheActiveCodingTaskPausesAndResumes(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	codingTask := *started.Run.ActiveTaskID
	announcements := captureRelayUpdated(t, started.Run.ID)

	cancelRelayTask(t, f.issueID, codingTask)
	assertRelayPaused(t, f, issuerelay.StageCoding)

	published := announcements()
	if len(published) != 1 {
		t.Fatalf("cancel published %d relay updates, want 1", len(published))
	}
	event := published[0]
	if event.Type != protocol.EventIssueRelayUpdated || event.ActorType != "member" ||
		event.WorkspaceID != testWorkspaceID {
		t.Fatalf("relay update = %+v", event)
	}
	payload, ok := event.Payload.(map[string]any)
	if !ok {
		t.Fatalf("relay update payload = %T", event.Payload)
	}
	want := map[string]any{
		"workspace_id": testWorkspaceID,
		"issue_id":     f.issueID,
		"relay_run_id": started.Run.ID,
		"stage":        issuerelay.StagePaused,
		"round":        int32(1),
	}
	for key, value := range want {
		if payload[key] != value {
			t.Fatalf("relay update payload[%q] = %v, want %v", key, payload[key], value)
		}
	}

	redispatched := assertRelayResumes(t, f, issuerelay.StageCoding, f.coderID, codingTask)

	// The resumed run is a normal working run again: its task advances it.
	completeRelayTask(t, uuidToString(redispatched.ID), "implemented")
	if run := f.run(t); run.Stage != issuerelay.StageReviewing || run.Round != 1 {
		t.Fatalf("after the resumed coding task: stage=%s round=%d", run.Stage, run.Round)
	}
}

// Every working stage pauses the same way and resumes into its own role, not
// into a coding round.
func TestIssueRelayCancellingTheActiveTaskPausesEveryWorkingStage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Run("reviewing and full testing", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

		review := f.latestTaskFor(t, f.reviewerID)
		cancelRelayTask(t, f.issueID, uuidToString(review.ID))
		assertRelayPaused(t, f, issuerelay.StageReviewing)
		review = assertRelayResumes(t, f, issuerelay.StageReviewing, f.reviewerID, uuidToString(review.ID))

		completeRelayTask(t, uuidToString(review.ID), "VERDICT: APPROVE")
		if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
			t.Fatalf("stage = %s, want full_testing", run.Stage)
		}
		fullTest := f.latestTaskFor(t, f.coderID)
		cancelRelayTask(t, f.issueID, uuidToString(fullTest.ID))
		assertRelayPaused(t, f, issuerelay.StageFullTesting)
		fullTest = assertRelayResumes(t, f, issuerelay.StageFullTesting, f.coderID, uuidToString(fullTest.ID))
		if !relayNoteMentionsFullTest(fullTest.HandoffNote.String) {
			t.Fatalf("resumed full-test handoff = %q", fullTest.HandoffNote.String)
		}
	})

	t.Run("b1 pending", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, true, "")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
			"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")
		if run := f.run(t); run.Stage != issuerelay.StageB1Pending {
			t.Fatalf("stage = %s, want b1_pending", run.Stage)
		}

		lead := f.latestTaskFor(t, f.leadID)
		cancelRelayTask(t, f.issueID, uuidToString(lead.ID))
		assertRelayPaused(t, f, issuerelay.StageB1Pending)
		lead = assertRelayResumes(t, f, issuerelay.StageB1Pending, f.leadID, uuidToString(lead.ID))
		if !strings.Contains(lead.HandoffNote.String, "LEAD_DECISION") {
			t.Fatalf("resumed lead handoff = %q", lead.HandoffNote.String)
		}
	})
}

// A task the relay does not own is none of its business: cancelling an
// @mention run on the same issue must not pause or advance the relay.
func TestIssueRelayCancellingAnUnrelatedTaskLeavesTheRunAlone(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	before := f.run(t)
	bystanderID := dbfx.Agent(t, "relay fixture bystander", f.runtimeID)
	mention := dbfx.Task(t, bystanderID, testutil.Cols{
		"issue_id":   f.issueID,
		"runtime_id": f.runtimeID,
	})

	cancelRelayTask(t, f.issueID, mention)

	after := f.run(t)
	if after.Stage != before.Stage || after.Revision != before.Revision ||
		uuidToString(after.ActiveTaskID) != uuidToString(before.ActiveTaskID) ||
		after.PausedFromStage.Valid {
		t.Fatalf("cancelling an unrelated task changed the run: %+v -> %+v", before, after)
	}

	// The run still follows its own task.
	completeRelayTask(t, uuidToString(before.ActiveTaskID), "implemented")
	if run := f.run(t); run.Stage != issuerelay.StageReviewing {
		t.Fatalf("stage = %s, want reviewing", run.Stage)
	}
}

// The bulk and automatic cancellations stop a relay's task without a person
// clicking Stop; each must pause the run too.
func TestIssueRelayBulkAndAutomaticCancelsPauseTheRun(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	cases := []struct {
		name   string
		cancel func(t *testing.T, f relayFixture, taskID string)
	}{
		{"agent", func(t *testing.T, f relayFixture, _ string) {
			if _, err := testHandler.TaskService.CancelTasksForAgent(context.Background(), parseUUID(f.coderID)); err != nil {
				t.Fatalf("cancel tasks for agent: %v", err)
			}
		}},
		{"archived agent", func(t *testing.T, f relayFixture, _ string) {
			if _, err := testHandler.TaskService.CancelTasksForArchivedAgent(context.Background(), parseUUID(f.coderID)); err != nil {
				t.Fatalf("cancel tasks for archived agent: %v", err)
			}
		}},
		{"issue", func(t *testing.T, f relayFixture, _ string) {
			if err := testHandler.TaskService.CancelTasksForIssue(context.Background(), parseUUID(f.issueID)); err != nil {
				t.Fatalf("cancel tasks for issue: %v", err)
			}
		}},
		{"trigger comment", func(t *testing.T, f relayFixture, taskID string) {
			commentID := dbfx.Comment(t, f.issueID, "relay fixture trigger comment")
			dbfx.Exec(t, `UPDATE agent_task_queue SET trigger_comment_id = $2 WHERE id = $1`, taskID, commentID)
			if _, err := testHandler.TaskService.CancelTasksByTriggerComment(context.Background(), parseUUID(commentID)); err != nil {
				t.Fatalf("cancel tasks by trigger comment: %v", err)
			}
		}},
		{"automatic", func(t *testing.T, _ relayFixture, taskID string) {
			if _, err := testHandler.TaskService.CancelTask(context.Background(), parseUUID(taskID)); err != nil {
				t.Fatalf("cancel task: %v", err)
			}
		}},
		{"automatic with reason", func(t *testing.T, _ relayFixture, taskID string) {
			if _, err := testHandler.TaskService.CancelTaskWithReason(context.Background(), parseUUID(taskID),
				"runtime refused the task", "local_directory_error"); err != nil {
				t.Fatalf("cancel task with reason: %v", err)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRelayFixture(t)
			started := f.start(t, false, "")
			announcements := captureRelayUpdated(t, started.Run.ID)
			tc.cancel(t, f, *started.Run.ActiveTaskID)
			assertRelayPaused(t, f, issuerelay.StageCoding)
			published := announcements()
			if len(published) != 1 {
				t.Fatalf("cancel published %d relay updates, want 1", len(published))
			}
			if payload, ok := published[0].Payload.(map[string]any); !ok ||
				payload["relay_run_id"] != started.Run.ID || payload["stage"] != issuerelay.StagePaused {
				t.Fatalf("relay update payload = %v", published[0].Payload)
			}
			assertRelayResumes(t, f, issuerelay.StageCoding, f.coderID, *started.Run.ActiveTaskID)
		})
	}
}

// Rerun replaces the assignee's not-yet-started task without anyone pressing
// Stop. When that task is the relay's own active task, the run must pause the
// same way an explicit cancel pauses it, or it waits on a task that will never
// report back.
func TestIssueRelayRerunCancellingThePendingCodingTaskPausesAndResumes(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	for _, status := range []string{"queued", "dispatched"} {
		t.Run(status, func(t *testing.T) {
			f := newRelayFixture(t)
			started := f.start(t, false, "")
			codingTask := *started.Run.ActiveTaskID
			dbfx.Exec(t, `UPDATE agent_task_queue SET status = $2 WHERE id = $1`, codingTask, status)
			announcements := captureRelayUpdated(t, started.Run.ID)

			w := httptest.NewRecorder()
			testHandler.RerunIssue(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
			if w.Code != http.StatusAccepted {
				t.Fatalf("rerun: %d %s", w.Code, w.Body.String())
			}

			var cancelledStatus string
			dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, codingTask).Scan(&cancelledStatus)
			if cancelledStatus != "cancelled" {
				t.Fatalf("rerun left the relay's %s task %s", status, cancelledStatus)
			}
			run := f.run(t)
			if run.Stage != issuerelay.StagePaused || run.PausedFromStage.String != issuerelay.StageCoding || run.ActiveTaskID.Valid {
				t.Fatalf("rerun left the run at %+v", run)
			}
			if view := relayView(t, f.issueID); !view.CanResume {
				t.Fatalf("a rerun-paused run must be resumable: %+v", view)
			}
			published := announcements()
			if len(published) != 1 {
				t.Fatalf("rerun published %d relay updates, want 1", len(published))
			}
			if payload, ok := published[0].Payload.(map[string]any); !ok ||
				payload["relay_run_id"] != started.Run.ID || payload["stage"] != issuerelay.StagePaused {
				t.Fatalf("relay update payload = %v", published[0].Payload)
			}

			// The rerun's own task holds the agent's pending slot and is not the
			// relay's, so finishing it leaves the run paused; Resume can then
			// dispatch the stage again.
			rerun := f.latestTaskFor(t, f.coderID)
			if uuidToString(rerun.ID) == codingTask || f.liveTasks(t) != 1 {
				t.Fatalf("rerun must leave exactly its own live task: %+v", f.tasks(t))
			}
			completeRelayTask(t, uuidToString(rerun.ID), "implemented")
			if after := f.run(t); after.Stage != issuerelay.StagePaused || after.Revision != run.Revision {
				t.Fatalf("the rerun's task moved a paused run: %+v -> %+v", run, after)
			}

			redispatched := assertRelayResumes(t, f, issuerelay.StageCoding, f.coderID, codingTask)
			completeRelayTask(t, uuidToString(redispatched.ID), "implemented")
			if after := f.run(t); after.Stage != issuerelay.StageReviewing || after.Round != 1 {
				t.Fatalf("after the resumed coding task: stage=%s round=%d", after.Stage, after.Round)
			}
		})
	}
}

// Only a working stage can be paused. A run a person already paused, a blocked
// run and an approved run keep their state when a task on the issue is
// cancelled.
func TestIssueRelayCancelLeavesANonWorkingRunAlone(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Run("paused by hand", func(t *testing.T) {
		f := newRelayFixture(t)
		started := f.start(t, false, "")
		w := httptest.NewRecorder()
		testHandler.PauseIssueRelay(w, relayURLParam("POST", nil, map[string]string{"id": f.issueID}))
		if w.Code != http.StatusOK {
			t.Fatalf("pause: %d %s", w.Code, w.Body.String())
		}
		before := f.run(t)

		cancelRelayTask(t, f.issueID, *started.Run.ActiveTaskID)

		after := f.run(t)
		if after.Stage != issuerelay.StagePaused || after.PausedFromStage.String != issuerelay.StageCoding ||
			after.Revision != before.Revision || uuidToString(after.ActiveTaskID) != *started.Run.ActiveTaskID {
			t.Fatalf("cancelling a hand-paused run's task changed it: %+v -> %+v", before, after)
		}
		// Resuming finds the task dead and dispatches the stage again.
		assertRelayResumes(t, f, issuerelay.StageCoding, f.coderID, *started.Run.ActiveTaskID)
	})

	t.Run("blocked", func(t *testing.T) {
		f := newRelayFixture(t)
		started := f.start(t, false, "")
		failRelayTask(t, *started.Run.ActiveTaskID, "agent crashed")
		before := f.run(t)
		if before.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("stage = %s, want b2_blocked", before.Stage)
		}
		bystanderID := dbfx.Agent(t, "relay fixture bystander", f.runtimeID)
		mention := dbfx.Task(t, bystanderID, testutil.Cols{
			"issue_id":   f.issueID,
			"runtime_id": f.runtimeID,
		})

		cancelRelayTask(t, f.issueID, mention)

		after := f.run(t)
		if after.Stage != before.Stage || after.Revision != before.Revision ||
			after.PausedFromStage.Valid || after.BlockedReason.String != before.BlockedReason.String {
			t.Fatalf("cancelling a task changed a blocked run: %+v -> %+v", before, after)
		}
	})

	t.Run("approved", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "FULL_TEST: PASS\nall green")
		before := f.run(t)
		if before.Stage != issuerelay.StageApproved {
			t.Fatalf("stage = %s, want approved", before.Stage)
		}
		bystanderID := dbfx.Agent(t, "relay fixture bystander", f.runtimeID)
		mention := dbfx.Task(t, bystanderID, testutil.Cols{
			"issue_id":   f.issueID,
			"runtime_id": f.runtimeID,
		})

		cancelRelayTask(t, f.issueID, mention)

		after := f.run(t)
		if after.Stage != before.Stage || after.Revision != before.Revision || after.PausedFromStage.Valid {
			t.Fatalf("cancelling a task changed an approved run: %+v -> %+v", before, after)
		}
	})
}

// Cancelling the same task twice, or a task that already finished, has nothing
// left to pause.
func TestIssueRelayCancellingATerminalTaskChangesNothing(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	started := f.start(t, false, "")
	completeRelayTask(t, *started.Run.ActiveTaskID, "implemented")
	before := f.run(t)

	cancelRelayTask(t, f.issueID, *started.Run.ActiveTaskID)

	after := f.run(t)
	if after.Stage != before.Stage || after.Revision != before.Revision ||
		uuidToString(after.ActiveTaskID) != uuidToString(before.ActiveTaskID) {
		t.Fatalf("cancelling a completed task changed the run: %+v -> %+v", before, after)
	}
}

// Settling a decision cancels the task the superseded round left running. The
// run has already advanced past it, so that cancel must not pause the round it
// just started.
func TestIssueRelaySupersedingALiveTaskDoesNotPauseTheRun(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID),
		"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID),
		"LEAD_DECISION: B\nRATIONALE: simplest option that meets the spec")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 || !run.ActiveTaskID.Valid {
		t.Fatalf("after the lead: %+v, want a live coding round 2", run)
	}
	superseded := uuidToString(run.ActiveTaskID)
	decision := f.decisions(t, uuidToString(run.ID))[0]

	w := f.resolve(t, uuidToString(decision.ID), map[string]any{
		"chosen_option": "A", "resolution_note": "the map is bounded", "override": true,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("override: %d %s", w.Code, w.Body.String())
	}

	run = f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 3 || !run.ActiveTaskID.Valid ||
		uuidToString(run.ActiveTaskID) == superseded || run.PausedFromStage.Valid {
		t.Fatalf("after override: %+v", run)
	}
	for _, task := range f.tasks(t) {
		if uuidToString(task.ID) == superseded && task.Status != "cancelled" {
			t.Fatalf("superseded task is %s, want cancelled", task.Status)
		}
	}
	if f.liveTasks(t) != 1 {
		t.Fatalf("override left %d live tasks, want exactly the new round", f.liveTasks(t))
	}
}

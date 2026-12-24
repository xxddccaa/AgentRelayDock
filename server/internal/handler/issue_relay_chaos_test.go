package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/multica-ai/multica/server/internal/issuerelay"
)

func TestIssueRelayChaosConcurrentTerminalAdvanceDispatchesOnce(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const contenders = 12

	t.Run("coding to reviewing", func(t *testing.T) {
		f := newRelayFixture(t)
		started := f.start(t, false, "")
		codingTaskID := *started.Run.ActiveTaskID
		markRelayTaskRunning(t, codingTaskID)
		dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, codingTaskID)

		task, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(codingTaskID))
		if err != nil {
			t.Fatalf("load coding task: %v", err)
		}
		snapshot := f.run(t)

		start := make(chan struct{})
		var wg sync.WaitGroup
		for range contenders {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				testHandler.advanceRelayFrom(context.Background(), task, snapshot, true, "implemented", "")
			}()
		}
		close(start)
		wg.Wait()

		run := f.run(t)
		if run.Stage != issuerelay.StageReviewing || run.Round != 1 {
			t.Fatalf("stage/round = %s/%d, want reviewing/1", run.Stage, run.Round)
		}
		if uuidToString(run.LastProcessedTaskID) != codingTaskID {
			t.Fatalf("last_processed_task_id = %v, want %s", run.LastProcessedTaskID, codingTaskID)
		}
		if got := f.taskCountFor(t, f.reviewerID); got != 1 {
			t.Fatalf("reviewer tasks = %d, want 1", got)
		}
		if got := f.liveTasks(t); got != 1 {
			t.Fatalf("live tasks = %d, want 1", got)
		}
		reviewerTask := f.latestTaskFor(t, f.reviewerID)
		if uuidToString(run.ActiveTaskID) != uuidToString(reviewerTask.ID) {
			t.Fatalf("active_task_id = %v, want reviewer task %s", run.ActiveTaskID, uuidToString(reviewerTask.ID))
		}

		// Replay via both entry points after last_processed_task_id is recorded.
		rev := run.Revision
		testHandler.advanceIssueRelayOnTaskTerminal(context.Background(), task, true, "replayed", "")
		testHandler.advanceRelayFrom(context.Background(), task, snapshot, true, "replayed stale snapshot", "")
		forged := run
		forged.Stage = issuerelay.StageCoding
		forged.ActiveTaskID = task.ID
		testHandler.advanceRelayFrom(context.Background(), task, forged, true, "replayed with current revision", "")

		after := f.run(t)
		if after.Revision != rev || uuidToString(after.ActiveTaskID) != uuidToString(reviewerTask.ID) {
			t.Fatalf("replay mutated run: before rev=%d active=%v after rev=%d active=%v", rev, run.ActiveTaskID, after.Revision, after.ActiveTaskID)
		}
		if got := f.taskCountFor(t, f.reviewerID); got != 1 {
			t.Fatalf("reviewer tasks after replay = %d, want 1", got)
		}
	})

	t.Run("reviewing to b2_blocked creates single decision", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

		reviewTask := f.latestTaskFor(t, f.reviewerID)
		reviewTaskID := uuidToString(reviewTask.ID)
		markRelayTaskRunning(t, reviewTaskID)
		dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, reviewTaskID)
		reviewTask, _ = testHandler.Queries.GetAgentTask(context.Background(), reviewTask.ID)
		snapshot := f.run(t)

		start := make(chan struct{})
		var wg sync.WaitGroup
		for range contenders {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				testHandler.advanceRelayFrom(context.Background(), reviewTask, snapshot, true,
					"VERDICT: BLOCKED\n[B2] drop legacy column\nOption A: keep\nOption B: drop", "")
			}()
		}
		close(start)
		wg.Wait()

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("stage = %s, want b2_blocked", run.Stage)
		}
		if uuidToString(run.LastProcessedTaskID) != reviewTaskID {
			t.Fatalf("last_processed_task_id = %v, want %s", run.LastProcessedTaskID, reviewTaskID)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
			t.Fatalf("expected exactly one pending B2 decision (lost CAS must roll back), got %+v", decisions)
		}
		if got := f.liveTasks(t); got != 0 {
			t.Fatalf("live tasks = %d, want 0", got)
		}
	})

	t.Run("reviewing revise dispatches single next coding round", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

		reviewTask := f.latestTaskFor(t, f.reviewerID)
		reviewTaskID := uuidToString(reviewTask.ID)
		markRelayTaskRunning(t, reviewTaskID)
		dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'completed', completed_at = now() WHERE id = $1`, reviewTaskID)
		reviewTask, _ = testHandler.Queries.GetAgentTask(context.Background(), reviewTask.ID)
		snapshot := f.run(t)

		start := make(chan struct{})
		var wg sync.WaitGroup
		for range contenders {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				testHandler.advanceRelayFrom(context.Background(), reviewTask, snapshot, true, "VERDICT: REVISE\n[A] add nil guard", "")
			}()
		}
		close(start)
		wg.Wait()

		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 2 {
			t.Fatalf("stage/round = %s/%d, want coding/2", run.Stage, run.Round)
		}
		if got := f.taskCountFor(t, f.coderID); got != 2 {
			t.Fatalf("coder tasks = %d, want 2 (initial + 1 rework)", got)
		}
		if got := f.liveTasks(t); got != 1 {
			t.Fatalf("live tasks = %d, want 1", got)
		}
	})
}

func TestIssueRelayChaosOrphanRecoveryGraceAndUnrecoverableStop(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	// Daemon crash leaves tasks failed/cancelled without advancing the relay.
	failedGrace := newRelayFixture(t)
	failedGraceTask := *failedGrace.start(t, false, "").Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() WHERE id = $1`, failedGraceTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, failedGrace.issueID)

	cancelledGrace := newRelayFixture(t)
	cancelledGraceTask := *cancelledGrace.start(t, false, "").Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, cancelledGraceTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, cancelledGrace.issueID)

	failedStale := newRelayFixture(t)
	failedStaleTask := *failedStale.start(t, false, "").Run.ActiveTaskID
	failedStaleRev := failedStale.run(t).Revision
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() - interval '2 minutes' WHERE id = $1`, failedStaleTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, failedStale.issueID)

	cancelledStale := newRelayFixture(t)
	cancelledStaleTask := *cancelledStale.start(t, false, "").Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() - interval '2 minutes' WHERE id = $1`, cancelledStaleTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'reviewing', updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, cancelledStale.issueID)

	// Unrecoverable failure via triage_state = 'pending'.
	unrecoverableTriage := newRelayFixture(t)
	triageDeadTask := *unrecoverableTriage.start(t, false, "").Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'failed', completed_at = now() - interval '3 minutes' WHERE id = $1`, triageDeadTask)
	dbfx.Exec(t, `UPDATE issue SET triage_state = 'pending' WHERE id = $1`, unrecoverableTriage.issueID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '3 minutes' WHERE issue_id = $1`, unrecoverableTriage.issueID)

	if err := testHandler.SweepOrphanedIssueRelays(ctx); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}

	if got := failedGrace.run(t); uuidToString(got.ActiveTaskID) != failedGraceTask || failedGrace.taskCountFor(t, failedGrace.coderID) != 1 {
		t.Fatalf("failed task inside grace window must stay untouched: active=%v tasks=%d", got.ActiveTaskID, failedGrace.taskCountFor(t, failedGrace.coderID))
	}
	if got := cancelledGrace.run(t); uuidToString(got.ActiveTaskID) != cancelledGraceTask || cancelledGrace.taskCountFor(t, cancelledGrace.coderID) != 1 {
		t.Fatalf("cancelled task inside grace window must stay untouched: active=%v tasks=%d", got.ActiveTaskID, cancelledGrace.taskCountFor(t, cancelledGrace.coderID))
	}

	healedFailed := failedStale.run(t)
	if healedFailed.Stage != issuerelay.StageCoding || !healedFailed.ActiveTaskID.Valid || uuidToString(healedFailed.ActiveTaskID) == failedStaleTask {
		t.Fatalf("failed task past grace window should redispatch: %+v", healedFailed)
	}
	if healedFailed.Revision <= failedStaleRev || failedStale.taskCountFor(t, failedStale.coderID) != 2 {
		t.Fatalf("failedStale rev=%d->%d tasks=%d", failedStaleRev, healedFailed.Revision, failedStale.taskCountFor(t, failedStale.coderID))
	}

	healedCancelled := cancelledStale.run(t)
	if healedCancelled.Stage != issuerelay.StageReviewing || !healedCancelled.ActiveTaskID.Valid || uuidToString(healedCancelled.ActiveTaskID) == cancelledStaleTask {
		t.Fatalf("cancelled task past grace window should redispatch reviewer: %+v", healedCancelled)
	}
	if cancelledStale.taskCountFor(t, cancelledStale.reviewerID) != 1 {
		t.Fatalf("cancelledStale reviewer tasks = %d, want 1", cancelledStale.taskCountFor(t, cancelledStale.reviewerID))
	}

	failedRun := unrecoverableTriage.run(t)
	if failedRun.Stage != issuerelay.StageFailed || failedRun.ActiveTaskID.Valid || !strings.Contains(failedRun.BlockedReason.String, "Dispatch failed:") {
		t.Fatalf("unrecoverable triage dispatch should land in failed: %+v", failedRun)
	}
	failedRev := failedRun.Revision
	failedTaskCount := unrecoverableTriage.taskCountFor(t, unrecoverableTriage.coderID)

	// Repeated sweeps must not loop on a run already moved to failed.
	for i := range 3 {
		dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '10 minutes' WHERE issue_id = $1`, unrecoverableTriage.issueID)
		if err := testHandler.SweepOrphanedIssueRelays(ctx); err != nil {
			t.Fatalf("repeat sweep %d: %v", i, err)
		}
		after := unrecoverableTriage.run(t)
		if after.Stage != issuerelay.StageFailed || after.Revision != failedRev || after.ActiveTaskID.Valid {
			t.Fatalf("repeat sweep %d changed failed run: %+v (want rev %d)", i, after, failedRev)
		}
		if got := unrecoverableTriage.taskCountFor(t, unrecoverableTriage.coderID); got != failedTaskCount {
			t.Fatalf("repeat sweep %d enqueued tasks: got %d, want %d", i, got, failedTaskCount)
		}
	}

	// Concurrent sweep and HTTP resume on the same orphaned run must dispatch once.
	raced := newRelayFixture(t)
	racedDeadTask := *raced.start(t, false, "").Run.ActiveTaskID
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() - interval '2 minutes' WHERE id = $1`, racedDeadTask)
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '2 minutes' WHERE issue_id = $1`, raced.issueID)

	start := make(chan struct{})
	var wg sync.WaitGroup
	var resumeCode int
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		_ = testHandler.SweepOrphanedIssueRelays(ctx)
	}()
	go func() {
		defer wg.Done()
		<-start
		w := resumeRelay(t, raced.issueID)
		resumeCode = w.Code
	}()
	close(start)
	wg.Wait()

	if resumeCode != http.StatusOK && resumeCode != http.StatusConflict {
		t.Fatalf("concurrent resume status = %d, want 200 or 409", resumeCode)
	}
	if got := raced.taskCountFor(t, raced.coderID); got != 2 {
		t.Fatalf("concurrent sweep+resume dispatched too many coder tasks: got %d, want 2 (initial + 1 recovery)", got)
	}
	if got := raced.liveTasks(t); got != 1 {
		t.Fatalf("concurrent sweep+resume live tasks = %d, want 1", got)
	}
}

func TestIssueRelayChaosB2RedlineCannotBeBypassed(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	f := newRelayFixture(t)
	f.start(t, true, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

	reviewTask := f.latestTaskFor(t, f.reviewerID)
	staleSnapshot := f.run(t)
	completeRelayTask(t, uuidToString(reviewTask.ID), "VERDICT: BLOCKED\n[B2] drop legacy column\nOption A: keep\nOption B: drop\nRecommended: A")

	blocked := f.run(t)
	if blocked.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", blocked.Stage)
	}
	decisions := f.decisions(t, uuidToString(blocked.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v", decisions)
	}
	taskTotal := len(f.tasks(t))
	reviewTask, _ = testHandler.Queries.GetAgentTask(ctx, reviewTask.ID)

	// 1. Replay old task completion via both handlers and stale/mismatched snapshots.
	testHandler.advanceIssueRelayOnTaskTerminal(ctx, reviewTask, true, "VERDICT: APPROVE", "")
	testHandler.advanceRelayFrom(ctx, reviewTask, staleSnapshot, true, "VERDICT: APPROVE", "")
	replayedWithLastProcessed := blocked
	replayedWithLastProcessed.Stage = issuerelay.StageReviewing
	replayedWithLastProcessed.ActiveTaskID = reviewTask.ID
	testHandler.advanceRelayFrom(ctx, reviewTask, replayedWithLastProcessed, true, "VERDICT: APPROVE", "")

	// 2. Resume as human and as machine actor.
	if w := resumeRelay(t, f.issueID); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "resolve the pending B2 decision to resume") {
		t.Fatalf("human resume during pending B2: %d %s", w.Code, w.Body.String())
	}
	machineResumeReq := relayURLParam("POST", nil, map[string]string{"id": f.issueID})
	machineResumeReq.Header.Set("X-Actor-Source", "task_token")
	w := httptest.NewRecorder()
	testHandler.ResumeIssueRelay(w, machineResumeReq)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "resolve the pending B2 decision to resume") {
		t.Fatalf("machine resume during pending B2: %d %s", w.Code, w.Body.String())
	}

	// 3. Machine restart attempt while B2 is pending.
	machineStartReq := relayURLParam("POST", map[string]any{
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"lead_agent_id":     f.leadID,
	}, map[string]string{"id": f.issueID})
	machineStartReq.Header.Set("X-Actor-Source", "task_token")
	w = httptest.NewRecorder()
	testHandler.StartIssueRelay(w, machineStartReq)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "resolve the pending B2 decision before restarting") {
		t.Fatalf("machine restart during pending B2: %d %s", w.Code, w.Body.String())
	}

	// 4. Sweeper past grace window.
	dbfx.Exec(t, `UPDATE agent_task_queue SET completed_at = now() - interval '10 minutes' WHERE id = $1`, uuidToString(reviewTask.ID))
	dbfx.Exec(t, `UPDATE issue_relay_run SET updated_at = now() - interval '10 minutes' WHERE issue_id = $1`, f.issueID)
	if err := testHandler.SweepOrphanedIssueRelays(ctx); err != nil {
		t.Fatalf("SweepOrphanedIssueRelays: %v", err)
	}

	after := f.run(t)
	if after.Stage != issuerelay.StageB2Blocked || after.Revision != blocked.Revision {
		t.Fatalf("B2 run was mutated: before=%+v after=%+v", blocked, after)
	}
	if uuidToString(after.LastProcessedTaskID) != uuidToString(blocked.LastProcessedTaskID) {
		t.Fatalf("last_processed_task_id changed: %v -> %v", blocked.LastProcessedTaskID, after.LastProcessedTaskID)
	}
	afterDecisions := f.decisions(t, uuidToString(after.ID))
	if len(afterDecisions) != 1 || afterDecisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("pending B2 decision changed: %+v", afterDecisions)
	}
	if len(f.tasks(t)) != taskTotal || f.liveTasks(t) != 0 {
		t.Fatalf("bypass attempts changed tasks: got total=%d live=%d, want total=%d live=0", len(f.tasks(t)), f.liveTasks(t), taskTotal)
	}
}

func TestIssueRelayChaosFallbackParsingAndDirtyFilesDeliveryGate(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	noise := strings.Repeat("[INFO] build step ok; VERDICT: REVISE; FULL_TEST: FAIL\n", 450)

	t.Run("review noise log with approve advances to full test", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), noise+"\nVERDICT: APPROVE\n[D] minor nit")

		if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
			t.Fatalf("stage = %s, want full_testing", run.Stage)
		}
	})

	t.Run("review noise log with real blocker never approves", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), noise+"\nVERDICT: APPROVE\n[A] missing boundary check")

		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 2 {
			t.Fatalf("stage/round = %s/%d, want coding/2", run.Stage, run.Round)
		}
	})

	t.Run("truncated review verdict and json fence fail closed to b2", func(t *testing.T) {
		for _, payload := range []string{
			"VERDICT: APP",
			"```json\n{\"verdict\":\"APPROVE\",\"items\":[{\"cat",
			noise + "\nVERDICT: APPROVED-BY-MISTAKE",
		} {
			f := newRelayFixture(t)
			f.start(t, false, "make check")
			completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
			completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), payload)

			run := f.run(t)
			if run.Stage != issuerelay.StageB2Blocked {
				t.Fatalf("payload %q: stage = %s, want b2_blocked", payload[:min(len(payload), 40)], run.Stage)
			}
			decisions := f.decisions(t, uuidToString(run.ID))
			if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
				t.Fatalf("expected pending B2 decision, got %+v", decisions)
			}
		}
	})

	t.Run("full test noise log truncates summary deterministically", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

		longTail := strings.Repeat("x", 2600)
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), noise+"\nFULL_TEST: PASS\n"+longTail)

		run := f.run(t)
		if run.Stage != issuerelay.StageApproved {
			t.Fatalf("stage = %s, want approved", run.Stage)
		}
		if run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
			t.Fatalf("delivery_status = %q, want pending_review", run.DeliveryStatus.String)
		}
		if n := len([]rune(run.LastSummary.String)); n > 601 {
			t.Fatalf("last_summary rune len = %d, want clipped <= 601", n)
		}
	})

	t.Run("truncated full test status fails closed to b2", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "FULL_TEST: PA")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("stage = %s, want b2_blocked", run.Stage)
		}
	})

	t.Run("full test pass with dirty_files keeps pending review gate", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

		fullTestTask := f.latestTaskFor(t, f.coderID)
		router := relayMCPTestRouter()
		report := relayMCPInvokeTool(t, router, relayTaskToken(t, fullTestTask), issuerelay.ToolSubmitFullTest, map[string]any{
			"status":       "PASS",
			"summary":      "tests green with leftover local files",
			"commit_sha":   "deadbeef1234",
			"branch":       "selfdev/dock-hardening",
			"diff_stat":    "1 file changed, 10 insertions(+)",
			"dirty_files":  []string{" M server/foo.go ", "", "   ", "?? scratch.log"},
			"test_summary": "go test PASS",
		})
		if report.Result.IsError {
			t.Fatalf("submit full test rejected: %s", relayMCPText(report))
		}
		completeRelayTask(t, uuidToString(fullTestTask.ID), "no protocol lines")

		run := f.run(t)
		if run.Stage != issuerelay.StageApproved || run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
			t.Fatalf("stage=%s delivery_status=%q, want approved/pending_review", run.Stage, run.DeliveryStatus.String)
		}
		var card issuerelay.Delivery
		if err := json.Unmarshal(run.DeliveryJson, &card); err != nil {
			t.Fatalf("decode delivery_json: %v", err)
		}
		if len(card.DirtyFiles) != 2 || card.DirtyFiles[0] != "M server/foo.go" || card.DirtyFiles[1] != "?? scratch.log" {
			t.Fatalf("dirty_files = %+v, want trimmed non-empty entries", card.DirtyFiles)
		}
		view := getRelayView(t, f.issueID)
		if view.Run.Delivery == nil || len(view.Run.Delivery.DirtyFiles) != 2 || view.Run.Delivery.Status != issuerelay.DeliveryPendingReview {
			t.Fatalf("relay view delivery = %+v", view.Run.Delivery)
		}

		// Machine actors cannot clear the pending delivery gate even on PASS.
		machineReq := relayURLParam("POST", map[string]any{"action": "mark_delivered"}, map[string]string{"id": f.issueID})
		machineReq.Header.Set("X-Actor-Source", "task_token")
		w := httptest.NewRecorder()
		testHandler.UpdateIssueRelayDelivery(w, machineReq)
		if w.Code != http.StatusForbidden {
			t.Fatalf("machine mark_delivered: %d %s, want 403", w.Code, w.Body.String())
		}
	})

	t.Run("full test text fallback with dirty_files does not invent structured card", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.coderID).ID), "FULL_TEST: PASS\ndirty_files: [\"M server/foo.go\"]")

		run := f.run(t)
		if run.Stage != issuerelay.StageApproved || run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
			t.Fatalf("stage=%s delivery_status=%q", run.Stage, run.DeliveryStatus.String)
		}
		var card issuerelay.Delivery
		if err := json.Unmarshal(run.DeliveryJson, &card); err != nil {
			t.Fatalf("decode delivery_json: %v", err)
		}
		if !card.IsZero() {
			t.Fatalf("text fallback must not invent structured delivery fields: %+v", card)
		}
		if !strings.Contains(run.LastSummary.String, "dirty_files") {
			t.Fatalf("last_summary lost dirty_files text: %q", run.LastSummary.String)
		}
	})

	t.Run("full test fail in comment overrides pass in reply", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

		fullTestTaskID := uuidToString(f.latestTaskFor(t, f.coderID).ID)
		relayTaskComment(t, f, f.coderID, fullTestTaskID, "FULL_TEST: FAIL\nTestChaos regression")
		completeRelayTask(t, fullTestTaskID, "FULL_TEST: PASS\nall green")

		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 2 {
			t.Fatalf("FAIL comment must outrank PASS reply: got stage=%s round=%d", run.Stage, run.Round)
		}
	})
}

func TestIssueRelayChaosRoundNineFreshSessionAndRoundTenB2Exhaustion(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")

	for round := 1; round <= 10; round++ {
		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || int(run.Round) != round {
			t.Fatalf("round %d: got stage=%s round=%d", round, run.Stage, run.Round)
		}
		completeRelayTask(t, uuidToString(run.ActiveTaskID), "coding round done")

		reviewTask := f.latestTaskFor(t, f.reviewerID)
		wantFresh := round == 9
		if reviewTask.ForceFreshSession != wantFresh {
			t.Fatalf("round %d reviewer force_fresh_session = %v, want %v", round, reviewTask.ForceFreshSession, wantFresh)
		}
		view := getRelayView(t, f.issueID)
		if view.Run.ForceFreshSession != wantFresh {
			t.Fatalf("round %d API force_fresh_session = %v, want %v", round, view.Run.ForceFreshSession, wantFresh)
		}

		completeRelayTask(t, uuidToString(reviewTask.ID), "VERDICT: REVISE\n[A] unresolved issue")
	}

	exhausted := f.run(t)
	if exhausted.Stage != issuerelay.StageB2Blocked || exhausted.Round != 10 {
		t.Fatalf("after round 10: stage=%s round=%d, want b2_blocked/10", exhausted.Stage, exhausted.Round)
	}
	if exhausted.BlockedReason.String != "Limit reached: 10 rounds completed" {
		t.Fatalf("blocked_reason = %q", exhausted.BlockedReason.String)
	}
	if f.liveTasks(t) != 0 {
		t.Fatalf("exhausted run must leave 0 live tasks, got %d", f.liveTasks(t))
	}
	decisions := f.decisions(t, uuidToString(exhausted.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v, want 1 pending B2", decisions)
	}
	if decisions[0].Title != "Limit reached: 10 rounds completed" {
		t.Fatalf("decision title = %q", decisions[0].Title)
	}
	if n := f.relayInboxCount(t); n != 1 {
		t.Fatalf("relay_b2_blocked inbox count = %d, want 1", n)
	}

	// Verify the B2 decision is approvable by a human and extends budget by 1.
	w := httptest.NewRecorder()
	testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
		"chosen_option":   "A",
		"resolution_note": "allow one final round",
	}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
	if w.Code != http.StatusOK {
		t.Fatalf("resolve exhausted B2: %d %s", w.Code, w.Body.String())
	}
	resolved := f.run(t)
	if resolved.Stage != issuerelay.StageCoding || resolved.Round != 11 || resolved.MaxTotalRounds != 11 {
		t.Fatalf("resolved exhausted run = stage:%s round:%d budget:%d, want coding/11/11",
			resolved.Stage, resolved.Round, resolved.MaxTotalRounds)
	}
	if got := f.decisions(t, uuidToString(resolved.ID))[0]; got.Status != issuerelay.StatusResolved || got.DecisionSource.String != issuerelay.SourceHuman {
		t.Fatalf("resolved B2 decision = %+v", got)
	}
	if got := f.liveTasks(t); got != 1 {
		t.Fatalf("expected 1 live coder task after human approval, got %d", got)
	}
}

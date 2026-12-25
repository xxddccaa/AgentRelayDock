package handler

import (
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func setTaskRunningStale(t *testing.T, taskID, staleInterval string) {
	t.Helper()
	dbfx.Exec(t, `
		UPDATE agent_task_queue
		SET status = 'running',
		    created_at = now() - $2::interval,
		    started_at = now() - $2::interval
		WHERE id = $1`, taskID, staleInterval)
}

func systemCommentsForIssue(t *testing.T, issueID string) []string {
	t.Helper()
	rows, err := testPool.Query(context.Background(),
		`SELECT content FROM comment WHERE issue_id = $1 AND type = 'system' ORDER BY created_at, id`, issueID)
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

func TestIssueRelayWatchdogRescuesStuckTaskOncePerRound(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(issuerelay.EnvRelayStuckIdleMinutes, "15")
	t.Setenv(issuerelay.EnvRelayStuckMaxRescues, "1")

	f := newRelayFixture(t)
	started := f.start(t, false, "")
	stuckTaskID := *started.Run.ActiveTaskID
	setTaskRunningStale(t, stuckTaskID, "20 minutes")
	originalRound := started.Run.Round

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks first: %v", err)
	}

	rescued := f.run(t)
	if rescued.Round != originalRound {
		t.Fatalf("round changed from %d to %d, want unchanged", originalRound, rescued.Round)
	}
	if rescued.Stage != issuerelay.StageCoding {
		t.Fatalf("stage = %s, want coding", rescued.Stage)
	}
	if !rescued.ActiveTaskID.Valid || uuidToString(rescued.ActiveTaskID) == stuckTaskID {
		t.Fatalf("expected new active task replacing %s, got %v", stuckTaskID, rescued.ActiveTaskID)
	}
	oldTask, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(stuckTaskID))
	if err != nil {
		t.Fatalf("load old task: %v", err)
	}
	if oldTask.Status != "cancelled" {
		t.Fatalf("old task status = %s, want cancelled", oldTask.Status)
	}
	if !strings.Contains(oldTask.FailureReason.String, "watchdog_stuck_idle") {
		t.Fatalf("old task failure_reason = %q, want watchdog_stuck_idle", oldTask.FailureReason.String)
	}

	marker := issuerelay.FormatWatchdogRescueMarker(uuidToString(rescued.ID), int(rescued.Round))
	comments := systemCommentsForIssue(t, f.issueID)
	markerCount := 0
	for _, c := range comments {
		if strings.Contains(c, marker) {
			markerCount++
		}
	}
	if markerCount != 1 {
		t.Fatalf("expected 1 watchdog rescue marker comment (%q), got %d in %v", marker, markerCount, comments)
	}

	// Mark the redispatched task stale too; a second sweep must not rescue again in the same round.
	secondTaskID := uuidToString(rescued.ActiveTaskID)
	setTaskRunningStale(t, secondTaskID, "20 minutes")

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks second: %v", err)
	}

	afterSecond := f.run(t)
	if uuidToString(afterSecond.ActiveTaskID) != secondTaskID {
		t.Fatalf("second sweep must not redispatch same round: active=%s, want %s", uuidToString(afterSecond.ActiveTaskID), secondTaskID)
	}
	if got := f.taskCountFor(t, f.coderID); got != 2 {
		t.Fatalf("coder task count = %d, want 2", got)
	}
}

func TestIssueRelayWatchdogSkipsFreshMessagePendingB2AndNonRelayTasks(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(issuerelay.EnvRelayStuckIdleMinutes, "15")
	t.Setenv(issuerelay.EnvRelayStuckMaxRescues, "1")

	// 1. Stale task columns, but fresh task_message -> must NOT be rescued.
	freshMsg := newRelayFixture(t)
	freshMsgStarted := freshMsg.start(t, false, "")
	freshMsgTaskID := *freshMsgStarted.Run.ActiveTaskID
	setTaskRunningStale(t, freshMsgTaskID, "30 minutes")
	dbfx.Exec(t, `INSERT INTO task_message (task_id, seq, type, content, created_at) VALUES ($1, 1, 'text', 'still streaming', now())`, freshMsgTaskID)

	// 2. Stale running task with pending B2 decision -> must NOT be bypassed.
	b2 := newRelayFixture(t)
	b2Started := b2.start(t, false, "")
	b2TaskID := *b2Started.Run.ActiveTaskID
	setTaskRunningStale(t, b2TaskID, "30 minutes")
	b2Run := b2.run(t)
	dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":           uuid.NewString(),
		"relay_run_id": uuidToString(b2Run.ID),
		"workspace_id": uuidToString(b2Run.WorkspaceID),
		"issue_id":     b2.issueID,
		"round":        1,
		"category":     issuerelay.DecisionB2,
		"title":        "Human approval required",
		"status":       issuerelay.StatusPending,
	})

	// 3. Non-relay running task -> must remain untouched.
	nonRelayRuntime := dbfx.Runtime(t, "non-relay watchdog runtime "+uuid.NewString()[:8], testutil.Cols{"workspace_id": testWorkspaceID})
	nonRelayAgent := dbfx.Agent(t, "non-relay watchdog agent "+uuid.NewString()[:8], nonRelayRuntime)
	nonRelayIssue := dbfx.Issue(t, "non-relay watchdog issue "+uuid.NewString()[:8], testutil.Cols{"status": "in_progress"})
	nonRelayTask := dbfx.Task(t, nonRelayAgent, testutil.Cols{"issue_id": nonRelayIssue, "runtime_id": nonRelayRuntime, "status": "running"})
	setTaskRunningStale(t, nonRelayTask, "60 minutes")

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks: %v", err)
	}

	if got := freshMsg.run(t); uuidToString(got.ActiveTaskID) != freshMsgTaskID {
		t.Fatalf("task with fresh task_message must stay active: got %v, want %s", got.ActiveTaskID, freshMsgTaskID)
	}
	if got := b2.run(t); uuidToString(got.ActiveTaskID) != b2TaskID {
		t.Fatalf("task with pending B2 must stay active: got %v, want %s", got.ActiveTaskID, b2TaskID)
	}
	nrTask, err := testHandler.Queries.GetAgentTask(context.Background(), parseUUID(nonRelayTask))
	if err != nil {
		t.Fatalf("load non-relay task: %v", err)
	}
	if nrTask.Status != "running" {
		t.Fatalf("non-relay running task status = %s, want running", nrTask.Status)
	}
}

func TestIssueRelayWatchdogDisabledReturnsNilWithoutTouchingTask(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(issuerelay.EnvRelayStuckIdleMinutes, "0")

	f := newRelayFixture(t)
	started := f.start(t, false, "")
	stuckTaskID := *started.Run.ActiveTaskID
	setTaskRunningStale(t, stuckTaskID, "60 minutes")

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks disabled: %v", err)
	}
	if got := f.run(t); uuidToString(got.ActiveTaskID) != stuckTaskID {
		t.Fatalf("disabled watchdog must leave task untouched: got %v, want %s", got.ActiveTaskID, stuckTaskID)
	}
}

func TestIssueRelayWatchdogCountsExactRoundMarkerWithoutRegex(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	if strings.Contains(listStuckRelayCandidatesSQL, " ~ ") {
		t.Fatalf("listStuckRelayCandidatesSQL must not use regex matching: %s", listStuckRelayCandidatesSQL)
	}
	t.Setenv(issuerelay.EnvRelayStuckIdleMinutes, "15")
	t.Setenv(issuerelay.EnvRelayStuckMaxRescues, "1")

	f := newRelayFixture(t)
	started := f.start(t, false, "")
	run := f.run(t)
	runID := uuidToString(run.ID)
	stuckTaskID := *started.Run.ActiveTaskID
	setTaskRunningStale(t, stuckTaskID, "20 minutes")

	// round=10 and an underscore-wildcard decoy must never count against round=1.
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID)
	})
	dbfx.Exec(t, `INSERT INTO comment (workspace_id, issue_id, author_type, author_id, type, content) VALUES ($1, $2, 'system', $3, 'system', $4)`,
		uuidToString(run.WorkspaceID), f.issueID, uuid.Nil.String(), "Earlier rescue ["+issuerelay.FormatWatchdogRescueMarker(runID, 10)+"]")
	dbfx.Exec(t, `INSERT INTO comment (workspace_id, issue_id, author_type, author_id, type, content) VALUES ($1, $2, 'system', $3, 'system', $4)`,
		uuidToString(run.WorkspaceID), f.issueID, uuid.Nil.String(), "Decoy [watchdogXrescue relay_run_id="+runID+" round=1]")

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks: %v", err)
	}
	after := f.run(t)
	if !after.ActiveTaskID.Valid || uuidToString(after.ActiveTaskID) == stuckTaskID {
		t.Fatalf("round=10 or decoy marker blocked round=1 rescue: active=%v", after.ActiveTaskID)
	}

	// Verify exact round=1 marker increments rescue_count to 1 via listStuckRelayCandidates.
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'running' WHERE id = $1`, uuidToString(after.ActiveTaskID))
	candidates, err := testHandler.listStuckRelayCandidates(context.Background(), 200)
	if err != nil {
		t.Fatalf("listStuckRelayCandidates after running: %v", err)
	}
	found := false
	for _, c := range candidates {
		if uuidToString(c.runID) == runID {
			found = true
			if c.rescueCount != 1 {
				t.Fatalf("rescue_count = %d, want 1", c.rescueCount)
			}
		}
	}
	if !found {
		t.Fatalf("expected relay run %s in stuck candidates", runID)
	}
}

func TestIssueRelayWatchdogFullTestingHeartbeatGrace(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(issuerelay.EnvRelayStuckIdleMinutes, "15")
	t.Setenv(issuerelay.EnvRelayStuckFullTestingIdleMinutes, "45")
	t.Setenv(issuerelay.EnvRelayStuckMaxRescues, "1")

	setupFullTesting := func(staleInterval, runtimeLastSeenInterval string) (relayFixture, string) {
		f := newRelayFixture(t)
		f.start(t, false, "make check")
		completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
		completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
		run := f.run(t)
		if run.Stage != issuerelay.StageFullTesting {
			t.Fatalf("expected full_testing stage, got %s", run.Stage)
		}
		taskID := uuidToString(run.ActiveTaskID)
		setTaskRunningStale(t, taskID, staleInterval)
		dbfx.Exec(t, `UPDATE agent_runtime SET last_seen_at = now() - $2::interval WHERE id = $1`, f.runtimeID, runtimeLastSeenInterval)
		return f, taskID
	}

	aliveWithinGrace, aliveTaskID := setupFullTesting("20 minutes", "1 minute")
	aliveOverCap, overCapTaskID := setupFullTesting("50 minutes", "1 minute")
	staleRuntime, staleRuntimeTaskID := setupFullTesting("20 minutes", "20 minutes")

	if err := testHandler.SweepStuckRelayTasks(context.Background()); err != nil {
		t.Fatalf("SweepStuckRelayTasks: %v", err)
	}

	if got := uuidToString(aliveWithinGrace.run(t).ActiveTaskID); got != aliveTaskID {
		t.Fatalf("full_testing with live daemon at 20m idle must stay active: got %s, want %s", got, aliveTaskID)
	}
	if got := uuidToString(aliveOverCap.run(t).ActiveTaskID); got == overCapTaskID {
		t.Fatalf("full_testing past 45m hard cap must be rescued: active still %s", got)
	}
	if got := uuidToString(staleRuntime.run(t).ActiveTaskID); got == staleRuntimeTaskID {
		t.Fatalf("full_testing with stale daemon at 20m idle must be rescued: active still %s", got)
	}
}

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
		    started_at = now() - $2::interval,
		    last_heartbeat_at = now() - $2::interval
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

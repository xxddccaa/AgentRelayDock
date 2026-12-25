package handler

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func seedRuntimeRateLimit(t *testing.T, runtimeID, workspaceID string, snap runtimeRateLimitSnapshot) {
	t.Helper()
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal rate limit snapshot: %v", err)
	}
	observed := snap.ObservedAt
	if observed.IsZero() {
		observed = time.Now().UTC()
	}
	dbfx.Exec(t, `
		INSERT INTO runtime_rate_limit (runtime_id, workspace_id, snapshot, observed_at)
		VALUES ($1, $2, $3::jsonb, $4)
		ON CONFLICT (runtime_id) DO UPDATE
		SET snapshot = EXCLUDED.snapshot, observed_at = EXCLUDED.observed_at, updated_at = now()
	`, runtimeID, workspaceID, string(raw), observed)
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM runtime_rate_limit WHERE runtime_id = $1`, runtimeID)
	})
}

func TestIssueRelayTransientBackoffEnqueuesDeferredTasks(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	started := f.start(t, false, "")
	prevTaskID := *started.Run.ActiveTaskID

	cases := []struct {
		errMsg  string
		wantMin time.Duration
		wantMax time.Duration
		wantSub string
	}{
		{
			errMsg:  "read tcp 10.0.0.1:443: connection reset by peer",
			wantMin: 3 * time.Second,
			wantMax: 12 * time.Second,
			wantSub: "退避 5s",
		},
		{
			errMsg:  "502 Bad Gateway",
			wantMin: 13 * time.Second,
			wantMax: 22 * time.Second,
			wantSub: "退避 15s",
		},
		{
			errMsg:  "HTTP 429 Too Many Requests; Retry-After: 45",
			wantMin: 45 * time.Second,
			wantMax: 55 * time.Second,
			wantSub: "退避 48s",
		},
	}

	for i, tc := range cases {
		before := time.Now().UTC()
		failRelayTaskWithError(t, prevTaskID, tc.errMsg, "agent_error")

		run := f.run(t)
		if run.Stage != issuerelay.StageCoding || run.Round != 1 || !run.ActiveTaskID.Valid {
			t.Fatalf("attempt %d: unexpected run state %+v", i+1, run)
		}
		retryTask, err := testHandler.Queries.GetAgentTask(context.Background(), run.ActiveTaskID)
		if err != nil {
			t.Fatalf("attempt %d: load retry task: %v", i+1, err)
		}
		if retryTask.Status != "deferred" {
			t.Fatalf("attempt %d: retry task status = %q, want deferred", i+1, retryTask.Status)
		}
		if !retryTask.FireAt.Valid {
			t.Fatalf("attempt %d: retry task missing fire_at", i+1)
		}
		delta := retryTask.FireAt.Time.Sub(before)
		if delta < tc.wantMin || delta > tc.wantMax {
			t.Fatalf("attempt %d: fire_at delta = %v, want [%v, %v]", i+1, delta, tc.wantMin, tc.wantMax)
		}
		if strings.Contains(string(retryTask.Context), "channel_issue_media_pending") {
			t.Fatalf("attempt %d: deferred relay task must not set channel_issue_media_pending: %s", i+1, string(retryTask.Context))
		}
		if !strings.Contains(run.LastSummary.String, tc.wantSub) {
			t.Fatalf("attempt %d: last_summary = %q, want %q", i+1, run.LastSummary.String, tc.wantSub)
		}
		comments := f.relaySystemComments(t)
		if len(comments) != i+1 || !strings.Contains(comments[i], tc.wantSub) {
			t.Fatalf("attempt %d: comments = %v, want substring %q", i+1, comments, tc.wantSub)
		}
		prevTaskID = uuidToString(retryTask.ID)
	}

	// Verify deferred task becomes promotable via PromoteDueDeferredTasksForRuntimes once fire_at passes.
	dbfx.Exec(t, `UPDATE agent_runtime SET status = 'online', last_seen_at = now() WHERE id = $1`, f.runtimeID)
	futurePromoted, err := testHandler.Queries.PromoteDueDeferredTasksForRuntimes(context.Background(),
		testutilPromoteParams(f.runtimeID))
	if err != nil {
		t.Fatalf("promote before fire_at: %v", err)
	}
	for _, p := range futurePromoted {
		if uuidToString(p.ID) == prevTaskID {
			t.Fatalf("deferred task promoted before fire_at elapsed")
		}
	}
	dbfx.Exec(t, `UPDATE agent_task_queue SET fire_at = now() - interval '1 second' WHERE id = $1`, prevTaskID)
	duePromoted, err := testHandler.Queries.PromoteDueDeferredTasksForRuntimes(context.Background(),
		testutilPromoteParams(f.runtimeID))
	if err != nil {
		t.Fatalf("promote after fire_at: %v", err)
	}
	found := false
	for _, p := range duePromoted {
		if uuidToString(p.ID) == prevTaskID && p.Status == "queued" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected deferred relay retry %s to be promoted to queued", prevTaskID)
	}
}

func testutilPromoteParams(runtimeID string) db.PromoteDueDeferredTasksForRuntimesParams {
	return db.PromoteDueDeferredTasksForRuntimesParams{
		RuntimeIds:       []pgtype.UUID{parseUUID(runtimeID)},
		RuntimeStaleSecs: service.RuntimeClaimFreshnessSeconds,
	}
}

func TestIssueRelayTransientRateLimitUsesSnapshotResetWindow(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	now := time.Now().UTC()
	sessionReset := now.Add(10 * time.Minute)
	weeklyReset := now.Add(5 * 24 * time.Hour)
	seedRuntimeRateLimit(t, f.runtimeID, testWorkspaceID, runtimeRateLimitSnapshot{
		Status:     "rejected",
		ObservedAt: now,
		Windows: []runtimeRateLimitWindow{
			{Kind: "session", UsedPercent: floatPtr(100), ResetsAt: &sessionReset, Status: "rejected"},
			{Kind: "weekly", UsedPercent: floatPtr(35), ResetsAt: &weeklyReset, Status: "allowed"},
		},
	})

	started := f.start(t, false, "")
	before := time.Now().UTC()
	failRelayTaskWithError(t, *started.Run.ActiveTaskID, "HTTP 429 Too Many Requests", "agent_error")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || !run.ActiveTaskID.Valid {
		t.Fatalf("expected deferred coding retry aligned to session reset, got %+v", run)
	}
	retryTask, err := testHandler.Queries.GetAgentTask(context.Background(), run.ActiveTaskID)
	if err != nil {
		t.Fatalf("load retry task: %v", err)
	}
	if retryTask.Status != "deferred" || !retryTask.FireAt.Valid {
		t.Fatalf("expected deferred task with fire_at, got status=%s fire_at=%+v", retryTask.Status, retryTask.FireAt)
	}
	delta := retryTask.FireAt.Time.Sub(before)
	if delta < 9*time.Minute+50*time.Second || delta > 10*time.Minute+15*time.Second {
		t.Fatalf("fire_at delta = %v, want ~10m3s aligned to rejected session window (ignoring healthy weekly window)", delta)
	}
}

func TestIssueRelayTransientCooldownOver30mEscalatesToB2(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	t.Run("error text quota reached 2h23m13s", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

		started := f.start(t, false, "")
		failRelayTaskWithError(t, *started.Run.ActiveTaskID,
			"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h23m13s.",
			"agent_error")

		blocked := f.run(t)
		if blocked.Stage != issuerelay.StageB2Blocked || blocked.ActiveTaskID.Valid {
			t.Fatalf("expected immediate b2_blocked, got %+v", blocked)
		}
		if f.taskCountFor(t, f.coderID) != 1 || f.relayInboxCount(t) != 1 || len(f.relaySystemComments(t)) != 0 {
			t.Fatalf("tasks=%d inbox=%d comments=%d, want 1/1/0",
				f.taskCountFor(t, f.coderID), f.relayInboxCount(t), len(f.relaySystemComments(t)))
		}
	})

	t.Run("runtime_rate_limit rejected window over 30m", func(t *testing.T) {
		f := newRelayFixture(t)
		t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

		now := time.Now().UTC()
		resetAt := now.Add(2 * time.Hour)
		seedRuntimeRateLimit(t, f.runtimeID, testWorkspaceID, runtimeRateLimitSnapshot{
			Status:     "rejected",
			ObservedAt: now,
			Windows: []runtimeRateLimitWindow{
				{Kind: "session", UsedPercent: floatPtr(100), ResetsAt: &resetAt, Status: "rejected"},
			},
		})

		started := f.start(t, false, "")
		failRelayTaskWithError(t, *started.Run.ActiveTaskID, "HTTP 429 Too Many Requests", "agent_error")

		blocked := f.run(t)
		if blocked.Stage != issuerelay.StageB2Blocked || blocked.ActiveTaskID.Valid {
			t.Fatalf("expected immediate b2_blocked when runtime_rate_limit resets in 2h, got %+v", blocked)
		}
		if f.taskCountFor(t, f.coderID) != 1 || f.relayInboxCount(t) != 1 {
			t.Fatalf("tasks=%d inbox=%d, want 1/1", f.taskCountFor(t, f.coderID), f.relayInboxCount(t))
		}
	})
}

func floatPtr(v float64) *float64 {
	return &v
}

func TestIssueRelayTransientClaudeUnifiedWindowsRetriesAndWakesRuntime(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM comment WHERE issue_id = $1`, f.issueID) })

	recorder := &terminalWakeupRecorder{}
	previous := testHandler.TaskService.Wakeup
	testHandler.TaskService.Wakeup = recorder
	t.Cleanup(func() { testHandler.TaskService.Wakeup = previous })

	now := time.Now().UTC()
	sessionReset := now.Add(10 * time.Minute)
	weeklyReset := now.Add(5 * 24 * time.Hour)
	seedRuntimeRateLimit(t, f.runtimeID, testWorkspaceID, runtimeRateLimitSnapshot{
		Status:     "rejected",
		ObservedAt: now,
		Windows: []runtimeRateLimitWindow{
			{Kind: "session", UsedPercent: floatPtr(100), ResetsAt: &sessionReset, Status: "rejected"},
			{Kind: "weekly", UsedPercent: floatPtr(35), ResetsAt: &weeklyReset, Status: ""},
		},
	})

	started := f.start(t, false, "")
	recorder.calls = nil
	before := time.Now().UTC()
	failRelayTaskWithError(t, *started.Run.ActiveTaskID, "HTTP 429 Too Many Requests", "agent_error")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || !run.ActiveTaskID.Valid {
		t.Fatalf("expected deferred retry aligned to 10m session reset (not b2_blocked from 5d weekly window), got %+v", run)
	}
	retryTask, err := testHandler.Queries.GetAgentTask(context.Background(), run.ActiveTaskID)
	if err != nil {
		t.Fatalf("load retry task: %v", err)
	}
	if retryTask.Status != "deferred" || !retryTask.FireAt.Valid {
		t.Fatalf("expected deferred retry task, got status=%s fire_at=%+v", retryTask.Status, retryTask.FireAt)
	}
	delta := retryTask.FireAt.Time.Sub(before)
	if delta < 9*time.Minute+50*time.Second || delta > 10*time.Minute+15*time.Second {
		t.Fatalf("fire_at delta = %v, want ~10m3s aligned to session window", delta)
	}

	retryID := uuidToString(retryTask.ID)
	emptyWakeups := 0
	for _, call := range recorder.calls {
		if call.runtimeID == f.runtimeID && call.taskID == retryID {
			t.Fatalf("deferred relay retry must not send its task ID in wakeup: %+v", recorder.calls)
		}
		if call.runtimeID == f.runtimeID && call.taskID == "" {
			emptyWakeups++
		}
	}
	// FailTask sends one empty-taskID wakeup before advanceIssueRelayOnTaskTerminal;
	// EnqueueRelayTaskDeferred must send a second one after the deferred row commits.
	if emptyWakeups < 2 {
		t.Fatalf("expected at least 2 empty-taskID runtime wakeups (FailTask + EnqueueRelayTaskDeferred), got %d: %+v", emptyWakeups, recorder.calls)
	}
}

// Keep testutil import referenced cleanly if fixture edits move helpers later.
var _ = testutil.Cols{}

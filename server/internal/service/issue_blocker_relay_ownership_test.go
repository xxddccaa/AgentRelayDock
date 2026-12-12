package service

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
)

// How the relay's dispatch is recorded on the run: a bound live task, a
// processed round, or nothing at all.
const (
	dispatchNone      = ""
	dispatchActive    = "active"
	dispatchProcessed = "processed"
)

// A relay run that dispatched for the prerequisites keeps the blockers_done
// wakeup from starting a second ordinary run — but only while it still owns
// the issue's follow-up work. An approved run, a run still queued, and a start
// the blocker gate refused all leave ordinary admission in charge.
func TestIssueBlockerReleaseRelayOwnershipControlsOrdinaryAdmission(t *testing.T) {
	cases := []struct {
		name       string
		stage      string
		pausedFrom string
		dispatch   string
		wantRun    bool
	}{
		{"coding with a live task acknowledges", issuerelay.StageCoding, "", dispatchActive, false},
		{"coding after a processed round acknowledges", issuerelay.StageCoding, "", dispatchProcessed, false},
		{"reviewing with a live task acknowledges", issuerelay.StageReviewing, "", dispatchActive, false},
		{"reviewing after a processed round acknowledges", issuerelay.StageReviewing, "", dispatchProcessed, false},
		{"b1_pending after a processed round acknowledges", issuerelay.StageB1Pending, "", dispatchProcessed, false},
		{"full_testing with a live task acknowledges", issuerelay.StageFullTesting, "", dispatchActive, false},
		{"failed after a processed round acknowledges", issuerelay.StageFailed, "", dispatchProcessed, false},
		{"b2_blocked after a processed round acknowledges", issuerelay.StageB2Blocked, "", dispatchProcessed, false},
		// Cancelling the released coding task pauses the run and clears both
		// task columns; the pause is the only dispatch record left.
		{"paused from coding after a cancelled task acknowledges", issuerelay.StagePaused, issuerelay.StageCoding, dispatchNone, false},
		{"paused from reviewing after a cancelled task acknowledges", issuerelay.StagePaused, issuerelay.StageReviewing, dispatchNone, false},
		{"paused from queued_dependency without a dispatch hands back", issuerelay.StagePaused, issuerelay.StageQueuedDependency, dispatchNone, true},
		{"approved hands the issue back to ordinary admission", issuerelay.StageApproved, "", dispatchProcessed, true},
		{"queued_dependency hands the issue back to ordinary admission", issuerelay.StageQueuedDependency, "", dispatchProcessed, true},
		{"a start the blocker gate refused hands the issue back", issuerelay.StageCoding, "", dispatchNone, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, s, issue, agentID := wakeFixture(t)
			ctx := context.Background()
			f.Exec(t, "UPDATE issue SET status='todo',assignee_type='agent',assignee_id=$2 WHERE id=$1", issue, agentID)
			blocker := f.Issue(t, "prerequisite")
			if err := AddIssueBlocker(ctx, f.q, parseTestUUID(t, f.WorkspaceID), issue, parseTestUUID(t, blocker), "member", parseTestUUID(t, f.UserID)); err != nil {
				t.Fatal(err)
			}
			f.Cleanup(t, "DELETE FROM issue_blocker WHERE issue_id=$1", issue)

			run := testutil.Cols{
				"id":                 uuid.NewString(),
				"workspace_id":       f.WorkspaceID,
				"issue_id":           issue,
				"coder_agent_id":     agentID,
				"reviewer_agent_id":  agentID,
				"stage":              tc.stage,
				"round":              1,
				"created_by_user_id": f.UserID,
			}
			if tc.pausedFrom != "" {
				run["paused_from_stage"] = tc.pausedFrom
			}
			switch tc.dispatch {
			case dispatchActive:
				run["active_task_id"] = uuid.NewString()
			case dispatchProcessed:
				run["last_processed_task_id"] = uuid.NewString()
			}
			f.Insert(t, "issue_relay_run", run)

			// Closing the prerequisite fires the armed blockers_done rule.
			f.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", blocker)
			if err := s.TickWorkspaces(ctx, parseTestUUID(t, f.WorkspaceID)); err != nil {
				t.Fatal(err)
			}
			tasks := f.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", issue)
			if tc.wantRun && tasks != 1 {
				t.Fatalf("ordinary admission created %d tasks, want 1", tasks)
			}
			if !tc.wantRun && tasks != 0 {
				t.Fatalf("relay ownership left the issue to ordinary admission: %d tasks", tasks)
			}
		})
	}
}

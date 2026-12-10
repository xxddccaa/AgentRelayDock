package handler

import (
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Agents post their full report as an issue comment and answer the run with a
// short wrap-up. The CLI stamps the authoring task on every comment it creates,
// which is what ties a comment to the relay step that has to parse it.

// relayTaskComment posts what agentID's task wrote on the issue while it ran,
// and returns the comment's id. The task is marked running first: an agent
// can only comment once its task runs, and the relay reads a task's comments
// from its start on.
func relayTaskComment(t *testing.T, f relayFixture, agentID, taskID, content string) string {
	t.Helper()
	markRelayTaskRunning(t, taskID)
	return dbfx.Comment(t, f.issueID, content, testutil.Cols{
		"author_type":    "agent",
		"author_id":      agentID,
		"source_task_id": taskID,
	})
}

// startRelayReview runs the coding round and returns the reviewer's task.
func startRelayReview(t *testing.T, f relayFixture) db.AgentTaskQueue {
	t.Helper()
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	return f.latestTaskFor(t, f.reviewerID)
}

func TestIssueRelayReviewReadsTheReviewersComment(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), `VERDICT: REVISE
[A] guard the loader against a nil issue
[B2] add a column to issue
Option A: new migration
Option B: reuse metadata
Recommended: B`)

	completeRelayTask(t, uuidToString(review.ID), "评审已作为新顶层评论发布，结论 `VERDICT: REVISE`")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	if run.BlockedReason.String != "B2 human decision required" {
		t.Fatalf("blocked_reason = %q, want the red line from the comment", run.BlockedReason.String)
	}
	if !strings.Contains(run.LastSummary.String, "[A] guard the loader against a nil issue") {
		t.Fatalf("last_summary = %q, want the comment's findings", run.LastSummary.String)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Status != issuerelay.StatusPending {
		t.Fatalf("decisions = %+v", decisions)
	}
	if decisions[0].Title != "add a column to issue" {
		t.Fatalf("decision title = %q", decisions[0].Title)
	}
	opts := decodeRelayOptions(decisions[0].OptionsJson)
	if len(opts) != 2 ||
		opts[0].ID != "A" || opts[0].Label != "new migration" || opts[0].Recommended ||
		opts[1].ID != "B" || opts[1].Label != "reuse metadata" || !opts[1].Recommended {
		t.Fatalf("decision options = %+v", opts)
	}
}

func TestIssueRelayReviewApprovalInAComment(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), "VERDICT: APPROVE")

	completeRelayTask(t, uuidToString(review.ID), "Done reviewing, posted comment.")

	run := f.run(t)
	if run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %s, want full_testing", run.Stage)
	}
	if note := f.latestTaskFor(t, f.coderID).HandoffNote.String; !strings.Contains(note, "make check") {
		t.Fatalf("full-test handoff = %q", note)
	}
}

func TestIssueRelayReviewReviseInACommentHandsTheFindingToTheCoder(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), "VERDICT: REVISE\n[A] tighten the loop")

	completeRelayTask(t, uuidToString(review.ID), "")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("after the review: stage=%s round=%d, want coding round 2", run.Stage, run.Round)
	}
	if note := f.latestTaskFor(t, f.coderID).HandoffNote.String; !strings.Contains(note, "[A] tighten the loop") {
		t.Fatalf("coder handoff does not carry the comment's finding: %q", note)
	}
}

// The review parser keeps the strictest verdict across everything it reads, so
// an approval in the reply cannot wave through a red line in the comment.
func TestIssueRelayReviewBlocksWhenACommentCarriesARedLine(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), "[B2] drop the column")

	completeRelayTask(t, uuidToString(review.ID), "VERDICT: APPROVE")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	decision := f.decisions(t, uuidToString(run.ID))[0]
	if decision.Category != issuerelay.DecisionB2 || decision.Status != issuerelay.StatusPending || decision.Title != "drop the column" {
		t.Fatalf("decision = %+v", decision)
	}
}

func TestIssueRelayLeadAndFullTestReadTheTaskComment(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "make check")
	review := startRelayReview(t, f)
	completeRelayTask(t, uuidToString(review.ID),
		"VERDICT: REVISE\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B")

	lead := f.latestTaskFor(t, f.leadID)
	relayTaskComment(t, f, f.leadID, uuidToString(lead.ID), "LEAD_DECISION: B\nRATIONALE: spec §2")
	completeRelayTask(t, uuidToString(lead.ID), "Posted B1 decision comment")

	run := f.run(t)
	if run.Stage != issuerelay.StageCoding || run.Round != 2 {
		t.Fatalf("after the lead: stage=%s round=%d, want coding round 2", run.Stage, run.Round)
	}
	decided := f.decisions(t, uuidToString(run.ID))[0]
	if decided.Status != issuerelay.StatusResolved || decided.ChosenOption.String != "B" {
		t.Fatalf("lead decision row = %+v", decided)
	}
	if decided.ResolutionNote.String != "spec §2" {
		t.Fatalf("resolution note = %q, want the comment's rationale alone", decided.ResolutionNote.String)
	}
	note := f.latestTaskFor(t, f.coderID).HandoffNote.String
	if !strings.Contains(note, "Rationale: spec §2") || strings.Contains(note, "Posted B1 decision comment") {
		t.Fatalf("coder handoff = %q", note)
	}

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")
	fullTest := f.latestTaskFor(t, f.coderID)
	relayTaskComment(t, f, f.coderID, uuidToString(fullTest.ID), "FULL_TEST: PASS\nall green")
	completeRelayTask(t, uuidToString(fullTest.ID), "Posted the full test report")

	run = f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %s, want approved", run.Stage)
	}
	if run.LastSummary.String != "all green" {
		t.Fatalf("last_summary = %q, want the comment's summary alone", run.LastSummary.String)
	}
}

// Only the agent's own comments for the task on this issue are its answer.
// A comment from another run, a tombstone, a system progress row or a member's
// comment must not be able to approve a review.
func TestIssueRelayIgnoresCommentsTheTaskDidNotAuthor(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	coding := uuidToString(f.run(t).ActiveTaskID)
	review := startRelayReview(t, f)
	reviewID := uuidToString(review.ID)

	relayTaskComment(t, f, f.coderID, coding, "VERDICT: APPROVE")
	deleted := dbfx.Comment(t, f.issueID, "VERDICT: APPROVE", testutil.Cols{
		"author_type": "agent", "author_id": f.reviewerID, "source_task_id": reviewID,
	})
	dbfx.Exec(t, `UPDATE comment SET deleted_at = now(), content = '' WHERE id = $1`, deleted)
	dbfx.Comment(t, f.issueID, "VERDICT: APPROVE", testutil.Cols{
		"author_type": "system", "author_id": uuid.NewString(), "source_task_id": reviewID, "type": "progress_update",
	})
	dbfx.Comment(t, f.issueID, "VERDICT: APPROVE", testutil.Cols{"source_task_id": reviewID})

	completeRelayTask(t, reviewID, "looks fine to me!")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || run.BlockedReason.String != "Reviewer output had no parseable VERDICT" {
		t.Fatalf("run = %s %q, want the unparseable-review block", run.Stage, run.BlockedReason.String)
	}
}

// A failed run's block reports why it failed. A comment it left behind before
// failing is not that reason and must not be parsed as its answer.
func TestIssueRelayFailedTaskIgnoresItsComments(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), "VERDICT: APPROVE")

	failRelayTask(t, uuidToString(review.ID), "agent crashed")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked || !strings.HasPrefix(run.BlockedReason.String, "Run failed:") {
		t.Fatalf("run = %s %q, want the failure block", run.Stage, run.BlockedReason.String)
	}
}

func TestIssueRelayCodingSummaryFallsBackToTheCodersComment(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	cases := []struct {
		name    string
		comment string
		output  string
		want    string
		absent  string
	}{
		{"empty reply", "Added the nil check; focused tests pass.", "", "Added the nil check; focused tests pass.", ""},
		{"reply is the summary", "long report in the comment", "short summary", "short summary", "long report in the comment"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRelayFixture(t)
			f.start(t, false, "")
			coding := uuidToString(f.run(t).ActiveTaskID)
			relayTaskComment(t, f, f.coderID, coding, tc.comment)

			completeRelayTask(t, coding, tc.output)

			run := f.run(t)
			if run.Stage != issuerelay.StageReviewing {
				t.Fatalf("stage = %s, want reviewing", run.Stage)
			}
			if run.LastSummary.String != tc.want {
				t.Fatalf("last_summary = %q, want %q", run.LastSummary.String, tc.want)
			}
			note := f.latestTaskFor(t, f.reviewerID).HandoffNote.String
			if !strings.Contains(note, "Coder summary:\n"+tc.want) {
				t.Fatalf("review handoff = %q, want the coder summary %q", note, tc.want)
			}
			if tc.absent != "" && strings.Contains(note, tc.absent) {
				t.Fatalf("review handoff carries the comment %q: %q", tc.absent, note)
			}
		})
	}
}

// A bare JSON answer the server mirrored into a fallback comment is two valid
// documents, not one broken one.
func TestIssueRelayReviewReadsMirroredBareJSON(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	answer := `{"verdict":"APPROVE","items":[]}`
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), answer)

	completeRelayTask(t, uuidToString(review.ID), answer)

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %s (%s), want approved", run.Stage, run.BlockedReason.String)
	}
}

// The same review in a comment and in the reply is one review.
func TestIssueRelayReviewCountsAMirroredFindingOnce(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	answer := `VERDICT: REVISE
[A] guard the loader against a nil issue
[B1] cache the lookup?
Option A: in-memory map
Option B: no cache
Recommended: B`
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), answer)

	completeRelayTask(t, uuidToString(review.ID), answer)

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want the block a B1 trade-off hits without a lead", run.Stage)
	}
	decision := f.decisions(t, uuidToString(run.ID))[0]
	if decision.Title != "cache the lookup?" {
		t.Fatalf("decision = %+v, want the B1 trade-off", decision)
	}
	for name, text := range map[string]string{"last_summary": run.LastSummary.String, "decision context": decision.ContextSummary} {
		for _, finding := range []string{"[A] guard the loader against a nil issue", "[B1] cache the lookup?"} {
			if n := strings.Count(text, finding); n != 1 {
				t.Fatalf("%s names %q %d times, want once: %q", name, finding, n, text)
			}
		}
	}
	opts := decodeRelayOptions(decision.OptionsJson)
	if len(opts) != 2 || opts[0].Label != "in-memory map" || opts[1].Label != "no cache" || !opts[1].Recommended {
		t.Fatalf("decision options = %+v", opts)
	}
}

// An option line belongs to the finding it follows in the same text.
func TestIssueRelayReviewKeepsOptionsOutOfAnotherSource(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	review := startRelayReview(t, f)
	relayTaskComment(t, f, f.reviewerID, uuidToString(review.ID), "[B2] add a column to issue")

	completeRelayTask(t, uuidToString(review.ID), "Option A: new migration\nOption B: reuse metadata\nRecommended: B")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	decision := f.decisions(t, uuidToString(run.ID))[0]
	if opts := decodeRelayOptions(decision.OptionsJson); len(opts) != 0 {
		t.Fatalf("decision options = %+v, want none: the reply's options follow no finding of their own", opts)
	}
	if decision.ContextSummary != "[B2] add a column to issue" {
		t.Fatalf("decision context = %q, want the red line alone", decision.ContextSummary)
	}
}

// Editing a comment re-stamps the editing task on it, so a comment from an
// earlier round that this round's reviewer edited would otherwise be read as
// this round's answer.
func TestIssueRelayReviewIgnoresAnEarlierRoundsCommentEditedThisRound(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	round1 := startRelayReview(t, f)
	stale := relayTaskComment(t, f, f.reviewerID, uuidToString(round1.ID), "VERDICT: REVISE\n[A] tighten the loop")
	completeRelayTask(t, uuidToString(round1.ID), "")

	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	round2 := f.latestTaskFor(t, f.reviewerID)
	dbfx.Exec(t, `UPDATE comment SET source_task_id = $1, updated_at = now() WHERE id = $2`, uuidToString(round2.ID), stale)

	completeRelayTask(t, uuidToString(round2.ID), "VERDICT: APPROVE")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %s (%s), want approved: the edited round-1 comment is not round 2's answer", run.Stage, run.BlockedReason.String)
	}
	if run.LastSummary.String != "VERDICT: APPROVE" {
		t.Fatalf("last_summary = %q", run.LastSummary.String)
	}
}

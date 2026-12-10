package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func setIssueStatusForTest(t *testing.T, issueID, status string) {
	t.Helper()
	dbfx.Exec(t, `UPDATE issue SET status = $2 WHERE id = $1`, issueID, status)
}

func reloadIssueForTest(t *testing.T, issueID string) db.Issue {
	t.Helper()
	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(issueID))
	if err != nil {
		t.Fatalf("reload issue: %v", err)
	}
	return issue
}

func postAgentCommentForTest(t *testing.T, issueID, agentID, taskID, content string) CommentResponse {
	t.Helper()
	w := httptest.NewRecorder()
	r := withURLParam(newRequest(http.MethodPost, "/api/issues/"+issueID+"/comments", map[string]any{
		"content": content,
	}), "id", issueID)
	r.Header.Set("X-Agent-ID", agentID)
	r.Header.Set("X-Task-ID", taskID)
	testHandler.CreateComment(w, r)
	if w.Code != http.StatusCreated {
		t.Fatalf("CreateComment as agent: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	var resp CommentResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode comment response: %v", err)
	}
	return resp
}

func triggerTargetsAgent(triggers []commentAgentTrigger, agentID string) bool {
	for _, trigger := range triggers {
		if uuidToString(trigger.Agent.ID) == agentID {
			return true
		}
	}
	return false
}

// TestClosedSquadIssue_NonMemberPlainCommentDoesNotWakeAssignedLeader pins the
// regression: an agent (Management AI closing an issue, a squad worker posting
// its final note) that writes a plain comment with no @mention on a squad-
// assigned issue that is already done or cancelled must not implicitly wake the
// squad leader. The implicit assignee fallback only exists to close the
// leader→worker→leader loop on active work.
//
// The custom done/closed statuses prove the guard resolves lifecycle through
// issuestatus rather than comparing the raw stored key.
func TestClosedSquadIssue_NonMemberPlainCommentDoesNotWakeAssignedLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	statusCases := []struct {
		name           string
		status         string
		customCategory string
	}{
		{name: "done", status: "done"},
		{name: "cancelled", status: "cancelled"},
		{name: "custom_closed", customCategory: "closed"},
		{name: "custom_done", customCategory: "done"},
	}
	authorCases := []struct {
		name string
		// prepare returns the agent that authors the comment.
		prepare func(t *testing.T, fx squadCommentTriggerFixture) string
	}{
		{
			name: "workspace_agent",
			prepare: func(t *testing.T, fx squadCommentTriggerFixture) string {
				return fx.OtherID
			},
		},
		{
			name: "squad_worker",
			prepare: func(t *testing.T, fx squadCommentTriggerFixture) string {
				workerID := createHandlerTestAgent(t, "Closed Squad Worker "+uuid.NewString(), nil)
				dbfx.SquadMember(t, fx.SquadID, "agent", workerID)
				return workerID
			},
		},
	}

	for _, sc := range statusCases {
		for _, ac := range authorCases {
			t.Run(sc.name+"/"+ac.name, func(t *testing.T) {
				fx := newSquadCommentTriggerFixture(t)
				issueID := uuidToString(fx.Issue.ID)
				t.Cleanup(func() {
					testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE issue_id = $1`, issueID)
					testPool.Exec(context.Background(), `DELETE FROM comment WHERE issue_id = $1`, issueID)
				})

				status := sc.status
				if sc.customCategory != "" {
					status = "closed_wakeup_" + ac.name
					createTestCustomStatus(t, status, sc.customCategory)
				}
				setIssueStatusForTest(t, issueID, status)
				issue := reloadIssueForTest(t, issueID)

				authorID := ac.prepare(t, fx)

				// Shared compute path used by both create and trigger preview.
				triggers, _ := testHandler.computeCommentAgentTriggers(ctx, issue,
					"Closing this out; no further action needed.", nil, "agent", authorID,
					commentTriggerComputeOptions{})
				if len(triggers) != 0 {
					t.Fatalf("plain agent comment on %s issue produced triggers %+v, want none", status, triggers)
				}
				if triggerTargetsAgent(triggers, fx.LeaderID) {
					t.Fatalf("plain agent comment on %s issue woke the squad leader", status)
				}

				// Full handler path: the comment is saved but no leader task is
				// queued and no explicit trigger outcome names the leader.
				taskID := createHandlerTestTaskForAgentOnIssue(t, authorID, issueID)
				resp := postAgentCommentForTest(t, issueID, authorID, taskID,
					"Closing this out; no further action needed.")
				if n := countQueuedCommentTriggerTasks(t, issueID, fx.LeaderID); n != 0 {
					t.Fatalf("plain agent comment on %s issue queued %d leader task(s), want 0", status, n)
				}
				if len(resp.TriggerOutcomes) != 0 {
					t.Fatalf("plain agent comment on %s issue reported trigger outcomes %+v, want none", status, resp.TriggerOutcomes)
				}
			})
		}
	}
}

// TestClosedSquadIssue_ExplicitMentionStillWakesLeader makes sure the guard is
// scoped to the implicit fallback: an explicit @squad or @leader mention is a
// direct request and must still reach the leader on a done issue.
func TestClosedSquadIssue_ExplicitMentionStillWakesLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	for _, tc := range []struct {
		name    string
		content func(fx squadCommentTriggerFixture) string
	}{
		{
			name: "squad_mention",
			content: func(fx squadCommentTriggerFixture) string {
				return fmt.Sprintf("[@Squad](mention://squad/%s) please finish the closing report", fx.SquadID)
			},
		},
		{
			name: "leader_mention",
			content: func(fx squadCommentTriggerFixture) string {
				return fmt.Sprintf("[@Leader](mention://agent/%s) please finish the closing report", fx.LeaderID)
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newSquadCommentTriggerFixture(t)
			issueID := uuidToString(fx.Issue.ID)
			t.Cleanup(func() {
				testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE issue_id = $1`, issueID)
				testPool.Exec(context.Background(), `DELETE FROM comment WHERE issue_id = $1`, issueID)
			})
			setIssueStatusForTest(t, issueID, "done")
			issue := reloadIssueForTest(t, issueID)

			content := tc.content(fx)
			triggers, _ := testHandler.computeCommentAgentTriggers(ctx, issue, content, nil, "agent", fx.OtherID,
				commentTriggerComputeOptions{})
			if len(triggers) != 1 || !triggerTargetsAgent(triggers, fx.LeaderID) {
				t.Fatalf("explicit mention on done issue produced triggers %+v, want exactly one leader target", triggers)
			}

			taskID := createHandlerTestTaskForAgentOnIssue(t, fx.OtherID, issueID)
			resp := postAgentCommentForTest(t, issueID, fx.OtherID, taskID, content)
			if n := countQueuedCommentTriggerTasks(t, issueID, fx.LeaderID); n != 1 {
				t.Fatalf("explicit mention on done issue queued %d leader task(s), want 1", n)
			}
			if len(resp.TriggerOutcomes) != 1 || resp.TriggerOutcomes[0].Status == DispatchBlocked {
				t.Fatalf("explicit mention outcomes = %+v, want one non-blocked outcome", resp.TriggerOutcomes)
			}
		})
	}
}

// TestSquadIssue_NonTerminalPlainCommentStillWakesLeader keeps the guard from
// over-reaching: active work still closes the leader→worker→leader loop.
func TestSquadIssue_NonTerminalPlainCommentStillWakesLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	for _, status := range []string{"backlog", "todo", "in_progress", "in_review"} {
		t.Run(status, func(t *testing.T) {
			fx := newSquadCommentTriggerFixture(t)
			issueID := uuidToString(fx.Issue.ID)
			setIssueStatusForTest(t, issueID, status)
			issue := reloadIssueForTest(t, issueID)

			triggers, _ := testHandler.computeCommentAgentTriggers(ctx, issue,
				"pushed the fix, PR is up", nil, "agent", fx.OtherID, commentTriggerComputeOptions{})
			if len(triggers) != 1 || triggers[0].Source != commentTriggerSourceIssueAssignee ||
				triggers[0].Squad == nil || !triggerTargetsAgent(triggers, fx.LeaderID) {
				t.Fatalf("%s plain worker comment = %+v, want one assigned-squad leader trigger", status, triggers)
			}
		})
	}
}

// TestClosedGuestSquadIssue_WorkerPlainReplyDoesNotWakeLeader covers the guest
// squad path: a worker replying to a leader's delegation thread is an implicit
// wake derived from the thread, so it follows the same terminal-issue rule.
// The non-terminal control keeps the leader→worker→leader loop intact.
func TestClosedGuestSquadIssue_WorkerPlainReplyDoesNotWakeLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	for _, tc := range []struct {
		status string
		want   int
	}{
		{status: "in_progress", want: 1},
		{status: "done", want: 0},
		{status: "cancelled", want: 0},
	} {
		t.Run(tc.status, func(t *testing.T) {
			leaderRuntimeID := dbfx.Runtime(t, "Closed guest leader runtime "+tc.status)
			leaderID := dbfx.Agent(t, "Closed guest leader "+tc.status, leaderRuntimeID)
			workerRuntimeID := dbfx.Runtime(t, "Closed guest worker runtime "+tc.status)
			workerID := dbfx.Agent(t, "Closed guest worker "+tc.status, workerRuntimeID)
			squadID := dbfx.Squad(t, "Closed guest squad "+tc.status, leaderID)
			issueID := dbfx.Issue(t, "closed guest worker reply "+tc.status, testutil.Cols{
				"status":        tc.status,
				"assignee_type": "member",
				"assignee_id":   testUserID,
			})
			t.Cleanup(func() {
				testPool.Exec(context.Background(), `DELETE FROM agent_task_queue WHERE issue_id = $1`, issueID)
				testPool.Exec(context.Background(), `DELETE FROM comment WHERE issue_id = $1`, issueID)
			})

			leaderTaskID := dbfx.Task(t, leaderID, testutil.Cols{
				"runtime_id": leaderRuntimeID, "issue_id": issueID, "status": "completed",
				"is_leader_task": true, "squad_id": squadID,
				"originator_user_id": testUserID, "accountable_user_id": testUserID,
			})
			delegationID := dbfx.Comment(t, issueID, "delegate to guest worker", testutil.Cols{
				"author_type": "agent", "author_id": leaderID, "source_task_id": leaderTaskID,
			})
			workerTaskID := dbfx.Task(t, workerID, testutil.Cols{
				"runtime_id": workerRuntimeID, "issue_id": issueID, "status": "running",
				"trigger_comment_id": delegationID, "squad_id": squadID,
				"delegated_from_task_id": leaderTaskID,
				"originator_user_id":     testUserID, "accountable_user_id": testUserID,
			})
			parent, err := testHandler.Queries.GetComment(ctx, parseUUID(delegationID))
			if err != nil {
				t.Fatal(err)
			}
			issue := reloadIssueForTest(t, issueID)

			triggers, _ := testHandler.computeCommentAgentTriggers(ctx, issue, "guest work complete", &parent, "agent", workerID,
				commentTriggerComputeOptions{AuthoringTaskID: parseUUID(workerTaskID), OriginatorUserID: testUserID})
			if len(triggers) != tc.want {
				t.Fatalf("%s guest worker reply = %+v, want %d trigger(s)", tc.status, triggers, tc.want)
			}
			if tc.want == 1 && (triggers[0].Source != commentTriggerSourceThreadParent ||
				!triggerTargetsAgent(triggers, leaderID)) {
				t.Fatalf("in_progress guest worker reply = %+v, want one thread-parent leader trigger", triggers)
			}
		})
	}
}

// TestClosedSquadIssue_HandoffOverflowStillReachesLeader covers the explicit
// handoff redirect: when the round/daily cap sends an explicitly mentioned
// member's comment to the leader, the outcome must not say "handed to leader"
// while no leader run exists — even on a terminal issue. This path therefore
// bypasses the implicit-fallback terminal suppression.
func TestClosedSquadIssue_HandoffOverflowStillReachesLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	f := newSquadHandoffFixture(t, service.SquadHandoffModeDirect)
	setIssueStatusForTest(t, f.issueID, "done")
	// Three completed round trips make the next member-to-member pass round 4.
	for i := 0; i < service.SquadHandoffRoundLimit; i++ {
		f.seedMemberHandoff(t, f.memberA, f.memberB)
		f.seedMemberHandoff(t, f.memberB, f.memberA)
	}

	content := handoffMention("agent", "Reviewer", f.memberB) + " one more pass please"
	w := httptest.NewRecorder()
	r := withURLParam(newRequest(http.MethodPost, "/api/issues/"+f.issueID+"/comments", map[string]any{
		"content": content,
	}), "id", f.issueID)
	r.Header.Set("X-Agent-ID", f.memberA)
	r.Header.Set("X-Task-ID", f.memberATask)
	testHandler.CreateComment(w, r)
	if w.Code != http.StatusCreated {
		t.Fatalf("CreateComment: expected 201, got %d: %s", w.Code, w.Body.String())
	}
	var resp CommentResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode comment response: %v", err)
	}

	if n := f.queuedTasks(t, f.memberB); n != 0 {
		t.Fatalf("redirected member mention queued %d member task(s), want 0", n)
	}
	if n := f.queuedTasks(t, f.leaderID); n != 1 {
		t.Fatalf("redirected member mention queued %d leader task(s), want 1", n)
	}
	if len(resp.TriggerOutcomes) != 1 || resp.TriggerOutcomes[0].Status != DispatchBlocked ||
		resp.TriggerOutcomes[0].ReasonCode != ReasonHandedToLeader {
		t.Fatalf("trigger outcomes = %+v, want one blocked/handed_to_leader outcome", resp.TriggerOutcomes)
	}
	if got := f.handoffs(t); len(got) == 0 || got[0]["kind"] != "leader" || got[0]["reason"] != "round_limit" {
		t.Fatalf("handoff records = %+v, want the newest record to be leader/round_limit", got)
	}
}

// TestClosedSquadIssue_AgentCommentEditDoesNotWakeLeader covers the edit
// surface: UpdateComment re-runs the same trigger computation, so editing a
// plain agent comment on a terminal squad-assigned issue must stay quiet.
func TestClosedSquadIssue_AgentCommentEditDoesNotWakeLeader(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	fx := newSquadCommentTriggerFixture(t)
	issueID := uuidToString(fx.Issue.ID)
	setIssueStatusForTest(t, issueID, "done")
	taskID := createHandlerTestTaskForAgentOnIssue(t, fx.OtherID, issueID)
	commentID := dbfx.Comment(t, issueID, "initial plain note", testutil.Cols{
		"author_type": "agent", "author_id": fx.OtherID,
	})

	w := httptest.NewRecorder()
	r := withURLParam(newRequest(http.MethodPut, "/api/comments/"+commentID, map[string]any{
		"content": "edited plain note, still no mention",
	}), "commentId", commentID)
	r.Header.Set("X-Agent-ID", fx.OtherID)
	r.Header.Set("X-Task-ID", taskID)
	testHandler.UpdateComment(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("UpdateComment: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp CommentResponse
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatalf("decode comment response: %v", err)
	}

	if n := countQueuedCommentTriggerTasks(t, issueID, fx.LeaderID); n != 0 {
		t.Fatalf("editing a plain agent comment on a done issue queued %d leader task(s), want 0", n)
	}
	if len(resp.TriggerOutcomes) != 0 {
		t.Fatalf("editing a plain agent comment reported trigger outcomes %+v, want none", resp.TriggerOutcomes)
	}
}

// TestClosedSquadIssue_MemberPlainCommentBehaviorUnchanged documents the scope:
// the guard only covers non-member authors, so a member's plain comment keeps
// waking the assigned squad leader exactly as before.
func TestClosedSquadIssue_MemberPlainCommentBehaviorUnchanged(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	fx := newSquadCommentTriggerFixture(t)
	issueID := uuidToString(fx.Issue.ID)
	setIssueStatusForTest(t, issueID, "done")
	issue := reloadIssueForTest(t, issueID)

	triggers, _ := testHandler.computeCommentAgentTriggers(ctx, issue,
		"what is the latest on this?", nil, "member", testUserID, commentTriggerComputeOptions{})
	if len(triggers) != 1 || triggers[0].Source != commentTriggerSourceIssueAssignee ||
		!triggerTargetsAgent(triggers, fx.LeaderID) {
		t.Fatalf("member plain comment on done issue = %+v, want one assigned-squad leader trigger", triggers)
	}
}

package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/integrations/lark"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// larkRelayInstallation creates an active Feishu installation owned by the
// relay-manager agent and binds the suite's user to it.
func larkRelayInstallation(t *testing.T) (lark.Installation, string) {
	t.Helper()
	suffix := uuid.NewString()[:8]
	agentID := dbfx.Agent(t, "lark relay manager "+suffix, handlerTestRuntimeID(t), testutil.Cols{
		"system_key": "relay_manager",
	})
	installationID := dbfx.Insert(t, "channel_installation", testutil.Cols{
		"workspace_id":      testWorkspaceID,
		"agent_id":          agentID,
		"channel_type":      "feishu",
		"config":            testutil.Raw(`jsonb_build_object('app_id', 'cli_` + suffix + `')`),
		"status":            "active",
		"installer_user_id": testUserID,
	})
	return lark.Installation{
		ID:          parseUUID(installationID),
		WorkspaceID: parseUUID(testWorkspaceID),
		AgentID:     parseUUID(agentID),
		AppID:       "cli_" + suffix,
		Status:      "active",
		Region:      "feishu",
	}, bindLarkUser(t, installationID, testUserID)
}

func bindLarkUser(t *testing.T, installationID, userID string) string {
	t.Helper()
	openID := "ou_" + uuid.NewString()
	dbfx.Insert(t, "channel_user_binding", testutil.Cols{
		"workspace_id":    testWorkspaceID,
		"multica_user_id": userID,
		"installation_id": installationID,
		"channel_type":    "feishu",
		"channel_user_id": openID,
	})
	return openID
}

func larkCardEvent(openID string, value lark.RelayCardActionValue) lark.CardActionEvent {
	raw, _ := json.Marshal(value)
	return lark.CardActionEvent{
		EventID:        "evt-" + uuid.NewString()[:8],
		OperatorOpenID: lark.OpenID(openID),
		ActionTag:      "button",
		ActionValue:    raw,
	}
}

func larkB2Value(issueID, decisionID string, chosen string, accept bool) lark.RelayCardActionValue {
	return lark.RelayCardActionValue{
		Kind:           lark.RelayActionB2Resolve,
		WorkspaceID:    testWorkspaceID,
		IssueID:        issueID,
		DecisionID:     decisionID,
		ChosenOption:   chosen,
		AcceptApproved: accept,
	}
}

// blockedB2 drives the fixture to a real b2_blocked run with one pending B2
// decision, the same state the round-limit test produces.
func (f relayFixture) blockedB2(t *testing.T) (db.IssueRelayRun, db.IssueRelayDecision) {
	t.Helper()
	started := f.start(t, false, "")
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *started.Run.ActiveTaskID)
	review := dbfx.Task(t, f.reviewerID, testutil.Cols{
		"issue_id": f.issueID, "runtime_id": f.runtimeID, "status": "queued",
	})
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'reviewing', round = 10, active_task_id = $2 WHERE issue_id = $1`, f.issueID, review)
	completeRelayTask(t, review, "VERDICT: BLOCKED\n[B2] add a column to issue\nOption A: new migration\nOption B: reuse metadata\nRecommended: A")

	run := f.run(t)
	if run.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("stage = %s, want b2_blocked", run.Stage)
	}
	decisions := f.decisions(t, uuidToString(run.ID))
	if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 {
		t.Fatalf("decisions = %+v", decisions)
	}
	return run, decisions[0]
}

// approvedDelivery seeds an approved run awaiting delivery review.
func (f relayFixture) approvedDelivery(t *testing.T) {
	t.Helper()
	f.start(t, false, "")
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE issue_id = $1`, f.issueID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', active_task_id = NULL, blocked_reason = NULL,
		delivery_status = 'pending_review',
		delivery_json = '{"branch":"selfdev/x","commit_sha":"abc123"}'::jsonb
		WHERE issue_id = $1`, f.issueID)
}

// TestLarkRelayCardActionAcceptApproved approves a blocked run where it stands:
// the decision is settled by the bound member, the run reaches approved with a
// pending delivery card, and no coding task is dispatched.
func TestLarkRelayCardActionAcceptApproved(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, openID := larkRelayInstallation(t)
	_, decision := f.blockedB2(t)
	tasksBefore := len(f.tasks(t))

	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent(openID, larkB2Value(f.issueID, uuidToString(decision.ID), lark.RelayAcceptApprovedOption, true)))
	if err != nil {
		t.Fatalf("HandleLarkRelayCardAction: %v", err)
	}
	if resp == nil || resp.Toast == nil || resp.Toast.Type != "success" {
		t.Fatalf("response = %+v, want success toast", resp)
	}
	if resp.Card == nil || len(resp.Card.Data) == 0 {
		t.Fatal("success response must refresh the card to a read-only state")
	}

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved || run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
		t.Fatalf("run after accept = stage %s delivery %q", run.Stage, run.DeliveryStatus.String)
	}
	if got := len(f.tasks(t)); got != tasksBefore {
		t.Fatalf("accept-as-is dispatched a task: %d -> %d", tasksBefore, got)
	}
	settled, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decision.ID)
	if err != nil {
		t.Fatalf("reload decision: %v", err)
	}
	if settled.Status != issuerelay.StatusResolved || settled.ChosenOption.String != lark.RelayAcceptApprovedOption {
		t.Fatalf("decision = status %s chosen %q", settled.Status, settled.ChosenOption.String)
	}
	if settled.DecisionSource.String != issuerelay.SourceHuman ||
		settled.ResolvedByActorType.String != "member" || !sameUUID(settled.ResolvedByActorID, parseUUID(testUserID)) {
		t.Fatalf("decision attribution = %+v", settled)
	}

	// A repeated click must not settle anything twice: it reports the settled
	// state and still changes nothing.
	revision := f.run(t).Revision
	resp, err = testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent(openID, larkB2Value(f.issueID, uuidToString(decision.ID), lark.RelayAcceptApprovedOption, true)))
	if err != nil {
		t.Fatalf("duplicate click: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "info" {
		t.Fatalf("duplicate click response = %+v, want info toast", resp)
	}
	if after := f.run(t); after.Revision != revision || after.Stage != issuerelay.StageApproved {
		t.Fatalf("duplicate click advanced the run: %+v", after)
	}
}

// TestLarkRelayCardActionChooseOption records the chosen candidate and starts
// the next coding round, exactly as the web route does.
func TestLarkRelayCardActionChooseOption(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, openID := larkRelayInstallation(t)
	run, decision := f.blockedB2(t)
	coderTasksBefore := f.taskCountFor(t, f.coderID)

	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent(openID, larkB2Value(f.issueID, uuidToString(decision.ID), "A", false)))
	if err != nil {
		t.Fatalf("HandleLarkRelayCardAction: %v", err)
	}
	if resp == nil || resp.Toast == nil || resp.Toast.Type != "success" {
		t.Fatalf("response = %+v", resp)
	}

	advanced := f.run(t)
	if advanced.Stage != issuerelay.StageCoding || advanced.Round != 11 || advanced.MaxTotalRounds != 11 {
		t.Fatalf("after decision: stage=%s round=%d budget=%d", advanced.Stage, advanced.Round, advanced.MaxTotalRounds)
	}
	if advanced.Revision == run.Revision {
		t.Fatal("run revision did not change")
	}
	if f.taskCountFor(t, f.coderID) != coderTasksBefore+1 {
		t.Fatalf("coder tasks = %d, want one new round (%d)", f.taskCountFor(t, f.coderID), coderTasksBefore+1)
	}
	settled, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decision.ID)
	if err != nil {
		t.Fatalf("reload decision: %v", err)
	}
	if settled.Status != issuerelay.StatusResolved || settled.ChosenOption.String != "A" {
		t.Fatalf("decision = %+v", settled)
	}
}

// TestLarkRelayCardActionDeliveryReview covers both delivery buttons.
func TestLarkRelayCardActionDeliveryReview(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	confirm := func(t *testing.T) {
		f := newRelayFixture(t)
		inst, openID := larkRelayInstallation(t)
		f.approvedDelivery(t)
		run := f.run(t)
		resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst, larkCardEvent(openID, lark.RelayCardActionValue{
			Kind: lark.RelayActionDeliveryReview, WorkspaceID: testWorkspaceID, IssueID: f.issueID,
			Action: lark.RelayDeliveryActionConfirm, DeliveryRevision: run.Revision,
		}))
		if err != nil {
			t.Fatalf("confirm: %v", err)
		}
		if resp.Toast == nil || resp.Toast.Type != "success" || resp.Card == nil {
			t.Fatalf("confirm response = %+v", resp)
		}
		settled := f.run(t)
		if settled.DeliveryStatus.String != issuerelay.DeliveryDelivered {
			t.Fatalf("delivery status = %q", settled.DeliveryStatus.String)
		}
		if !sameUUID(settled.DeliveredByUserID, parseUUID(testUserID)) {
			t.Fatalf("delivered_by = %s", uuidToString(settled.DeliveredByUserID))
		}
	}
	dismiss := func(t *testing.T) {
		f := newRelayFixture(t)
		inst, openID := larkRelayInstallation(t)
		f.approvedDelivery(t)
		run := f.run(t)
		resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst, larkCardEvent(openID, lark.RelayCardActionValue{
			Kind: lark.RelayActionDeliveryReview, WorkspaceID: testWorkspaceID, IssueID: f.issueID,
			Action: lark.RelayDeliveryActionDismiss, DeliveryRevision: run.Revision,
		}))
		if err != nil {
			t.Fatalf("dismiss: %v", err)
		}
		if resp.Toast == nil || resp.Toast.Type != "success" {
			t.Fatalf("dismiss response = %+v", resp)
		}
		if settled := f.run(t); settled.DeliveryStatus.String != issuerelay.DeliveryDismissed {
			t.Fatalf("delivery status = %q", settled.DeliveryStatus.String)
		}
	}
	t.Run("confirm", confirm)
	t.Run("dismiss", dismiss)
}

// TestLarkRelayCardActionRejectsUnboundUser is the first authorization check:
// a Feishu user with no channel binding in this installation cannot act, and
// nothing in the database changes.
func TestLarkRelayCardActionRejectsUnboundUser(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, _ := larkRelayInstallation(t)
	_, decision := f.blockedB2(t)
	before := f.run(t)

	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent("ou_stranger", larkB2Value(f.issueID, uuidToString(decision.ID), "A", false)))
	if err != nil {
		t.Fatalf("HandleLarkRelayCardAction: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "warning" {
		t.Fatalf("response = %+v, want a warning toast", resp)
	}
	assertLarkRelayUnchanged(t, f, decision.ID, before)
}

// TestLarkRelayCardActionRejectsCrossWorkspaceReplay refuses a button whose
// value names another workspace even though the operator is a legitimate
// member of this one.
func TestLarkRelayCardActionRejectsCrossWorkspaceReplay(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, openID := larkRelayInstallation(t)
	_, decision := f.blockedB2(t)
	before := f.run(t)

	value := larkB2Value(f.issueID, uuidToString(decision.ID), "A", false)
	value.WorkspaceID = uuid.NewString()
	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst, larkCardEvent(openID, value))
	if err != nil {
		t.Fatalf("HandleLarkRelayCardAction: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "error" {
		t.Fatalf("response = %+v, want an error toast", resp)
	}
	assertLarkRelayUnchanged(t, f, decision.ID, before)
}

// TestLarkRelayCardActionRejectsPrivateProjectNonMember is the visibility
// check: a bound member who cannot see the issue's private project receives
// the same refusal as a stranger, with zero writes.
func TestLarkRelayCardActionRejectsPrivateProjectNonMember(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	// A second human, bound to the same bot but not to the private project.
	otherUser := dbfx.Insert(t, "user", testutil.Cols{
		"name":  "Relay outsider " + uuid.NewString()[:8],
		"email": "relay-outsider-" + uuid.NewString()[:8] + "@test.local",
	})
	dbfx.InsertNoID(t, "member", testutil.Cols{
		"workspace_id": testWorkspaceID, "user_id": otherUser, "role": "member",
	}, "workspace_id = $1 AND user_id = $2", testWorkspaceID, otherUser)
	inst, _ := larkRelayInstallation(t)
	openID := bindLarkUser(t, uuidToString(inst.ID), otherUser)

	// Start and block first: the suite's owner is not a member of the private
	// project either, so the issue must reach b2_blocked before it is moved.
	_, decision := f.blockedB2(t)
	projectID := dbfx.Insert(t, "project", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"title":        "Private relay " + uuid.NewString()[:8],
		"visibility":   "private",
	})
	dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, projectID, f.issueID)
	before := f.run(t)

	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent(openID, larkB2Value(f.issueID, uuidToString(decision.ID), "A", false)))
	if err != nil {
		t.Fatalf("HandleLarkRelayCardAction: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "warning" {
		t.Fatalf("response = %+v, want a warning toast", resp)
	}
	assertLarkRelayUnchanged(t, f, decision.ID, before)
}

func assertLarkRelayUnchanged(t *testing.T, f relayFixture, decisionID pgtype.UUID, before db.IssueRelayRun) {
	t.Helper()
	after := f.run(t)
	if after.Revision != before.Revision || after.Stage != before.Stage {
		t.Fatalf("refused action changed the run: %+v -> %+v", before, after)
	}
	decision, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decisionID)
	if err != nil {
		t.Fatalf("reload decision: %v", err)
	}
	if decision.Status != issuerelay.StatusPending {
		t.Fatalf("refused action settled the decision: %s", decision.Status)
	}
}

// TestLarkRelayCardActionDeliveryRejectsStaleRevision is the restart case: the
// run id survives a relay restart and only revision changes, so a card from
// the previous delivery must not settle the new one.
func TestLarkRelayCardActionDeliveryRejectsStaleRevision(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, openID := larkRelayInstallation(t)
	f.approvedDelivery(t)
	oldRun := f.run(t)

	// Restart the relay, then let the new round reach approval again.
	f.start(t, false, "")
	seedApprovedDelivery(t, f)
	newRun := f.run(t)
	if newRun.Revision <= oldRun.Revision {
		t.Fatalf("restart did not bump revision: %d -> %d", oldRun.Revision, newRun.Revision)
	}

	resp, err := testHandler.HandleLarkRelayCardAction(context.Background(), inst, larkCardEvent(openID, lark.RelayCardActionValue{
		Kind: lark.RelayActionDeliveryReview, WorkspaceID: testWorkspaceID, IssueID: f.issueID,
		Action: lark.RelayDeliveryActionConfirm, DeliveryRevision: oldRun.Revision,
	}))
	if err != nil {
		t.Fatalf("stale click: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "info" || resp.Card == nil {
		t.Fatalf("stale click response = %+v, want an info toast + read-only card", resp)
	}
	unchanged := f.run(t)
	if unchanged.DeliveryStatus.String != issuerelay.DeliveryPendingReview ||
		unchanged.DeliveredByUserID.Valid || unchanged.Revision != newRun.Revision {
		t.Fatalf("stale click wrote the new delivery: %+v", unchanged)
	}

	// The card rendered for the new approval still works.
	resp, err = testHandler.HandleLarkRelayCardAction(context.Background(), inst, larkCardEvent(openID, lark.RelayCardActionValue{
		Kind: lark.RelayActionDeliveryReview, WorkspaceID: testWorkspaceID, IssueID: f.issueID,
		Action: lark.RelayDeliveryActionConfirm, DeliveryRevision: newRun.Revision,
	}))
	if err != nil {
		t.Fatalf("current click: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "success" {
		t.Fatalf("current click response = %+v", resp)
	}
	if run := f.run(t); run.DeliveryStatus.String != issuerelay.DeliveryDelivered {
		t.Fatalf("current click did not settle: %q", run.DeliveryStatus.String)
	}
}

// TestLarkRelayDeliveryCASSettlesOnce forces the interleaving the CAS exists
// for: two readers hold the same approved revision, and the second write must
// find no row instead of overwriting the winner.
func TestLarkRelayDeliveryCASSettlesOnce(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.approvedDelivery(t)
	first := f.run(t)
	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}

	if _, err := testHandler.settleIssueRelayDeliveryIfPending(context.Background(), issue, first, first.Revision, issuerelay.DeliveryDelivered, parseUUID(testUserID)); err != nil {
		t.Fatalf("first settlement: %v", err)
	}
	// The loser still carries the pre-read snapshot (same revision).
	if _, err := testHandler.settleIssueRelayDeliveryIfPending(context.Background(), issue, first, first.Revision, issuerelay.DeliveryDismissed, parseUUID(testUserID)); !errors.Is(err, errRelayRunChanged) {
		t.Fatalf("second settlement error = %v, want errRelayRunChanged", err)
	}

	final := f.run(t)
	if final.DeliveryStatus.String != issuerelay.DeliveryDelivered {
		t.Fatalf("loser overwrote the delivery status: %q", final.DeliveryStatus.String)
	}
	if final.Revision != first.Revision+1 {
		t.Fatalf("revision = %d, want one increment from %d", final.Revision, first.Revision)
	}
}

// TestLarkB2SettledResponseUsesClickedDecision guards the conflict reply: a
// losing click must re-read ITS decision, never "whatever is pending now".
func TestLarkRelayB2SettledResponseUsesClickedDecision(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	run, decision := f.blockedB2(t)
	if w := f.resolve(t, uuidToString(decision.ID), map[string]any{"chosen_option": "A"}); w.Code != http.StatusOK {
		t.Fatalf("resolve: %d %s", w.Code, w.Body.String())
	}
	// A later round's pending question must not replace the clicked one.
	dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id": uuid.NewString(), "relay_run_id": run.ID, "workspace_id": testWorkspaceID, "issue_id": f.issueID,
		"round": 11, "category": issuerelay.DecisionB2, "title": "Later question",
		"context_summary": "", "options_json": testutil.Raw("'[]'::jsonb"), "status": issuerelay.StatusPending,
	})

	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}
	resp, err := testHandler.larkB2SettledResponse(context.Background(), issue, decision)
	if err != nil {
		t.Fatalf("settled response: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "info" || resp.Card == nil {
		t.Fatalf("response = %+v, want an info toast + read-only card", resp)
	}
	card := string(resp.Card.Data)
	if !strings.Contains(card, "new migration") {
		t.Errorf("card does not show the clicked decision's result: %s", card)
	}
	if strings.Contains(card, "Later question") {
		t.Errorf("card adopted the later pending decision: %s", card)
	}
	if strings.Contains(card, "behaviors") || strings.Contains(card, `"tag":"button"`) {
		t.Errorf("settled card still carries buttons: %s", card)
	}
}

func seedApprovedDelivery(t *testing.T, f relayFixture) {
	t.Helper()
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE issue_id = $1`, f.issueID)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved', active_task_id = NULL, blocked_reason = NULL,
		delivery_status = 'pending_review',
		delivery_json = '{"branch":"selfdev/x","commit_sha":"abc123"}'::jsonb
		WHERE issue_id = $1`, f.issueID)
}

// TestLarkRelayB2RetryableConflictKeepsApprovalCard covers the reachable CAS
// conflict that is NOT a settlement: another member edits the relay's test
// commands between the click's read and write. That bumps the run revision
// only, so the decision stays pending and the relay stays b2_blocked. The
// failed click must refresh the approval buttons and ask for a retry instead
// of claiming the decision was settled.
func TestLarkRelayB2RetryableConflictKeepsApprovalCard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	inst, openID := larkRelayInstallation(t)
	staleRun, decision := f.blockedB2(t)
	issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}

	// Another member edits the commands: revision + 1, same stage, same
	// pending decision.
	w := httptest.NewRecorder()
	testHandler.UpdateIssueRelayCommands(w, relayURLParam("POST", map[string]any{
		"full_test_cmd": "go test ./changed/...",
	}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("update commands: %d %s", w.Code, w.Body.String())
	}
	updatedRun := f.run(t)
	if updatedRun.Revision <= staleRun.Revision || updatedRun.Stage != issuerelay.StageB2Blocked {
		t.Fatalf("command update changed the wrong state: revision %d -> %d stage %s",
			staleRun.Revision, updatedRun.Revision, updatedRun.Stage)
	}
	if pending, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decision.ID); err != nil || pending.Status != issuerelay.StatusPending {
		t.Fatalf("decision after command update = %+v err=%v", pending, err)
	}

	// The stale click reaches the write with the old revision and loses.
	if _, err := testHandler.applyIssueRelayDecisionChoice(context.Background(), issue, staleRun, decision,
		issuerelay.StatusPending, issuerelay.StatusResolved, "A", "", parseUUID(testUserID)); !errors.Is(err, errRelayRunChanged) {
		t.Fatalf("stale resolution error = %v, want errRelayRunChanged", err)
	}
	if pending, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decision.ID); err != nil || pending.Status != issuerelay.StatusPending {
		t.Fatalf("failed CAS settled the decision: %+v err=%v", pending, err)
	}

	// The conflict reply must keep a working approval entry.
	resp, err := testHandler.larkB2SettledResponse(context.Background(), issue, decision)
	if err != nil {
		t.Fatalf("settled response: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type == "success" {
		t.Fatalf("retryable conflict response = %+v, want a non-success toast", resp)
	}
	if !strings.Contains(resp.Toast.Content, "click again") {
		t.Errorf("toast = %q, want a retry hint", resp.Toast.Content)
	}
	if resp.Card == nil {
		t.Fatal("retryable conflict must refresh the card")
	}
	card := string(resp.Card.Data)
	for _, want := range []string{`"tag":"button"`, lark.RelayActionB2Resolve, uuidToString(decision.ID), "Accept "} {
		if !strings.Contains(card, want) {
			t.Errorf("refreshed approval card missing %q: %s", want, card)
		}
	}

	// A fresh click (which re-reads the run) still settles the decision.
	resp, err = testHandler.HandleLarkRelayCardAction(context.Background(), inst,
		larkCardEvent(openID, larkB2Value(f.issueID, uuidToString(decision.ID), "A", false)))
	if err != nil {
		t.Fatalf("retry click: %v", err)
	}
	if resp.Toast == nil || resp.Toast.Type != "success" {
		t.Fatalf("retry click response = %+v", resp)
	}
	if settled, err := testHandler.Queries.GetIssueRelayDecisionByID(context.Background(), decision.ID); err != nil || settled.Status != issuerelay.StatusResolved {
		t.Fatalf("retry click did not settle: %+v err=%v", settled, err)
	}
}

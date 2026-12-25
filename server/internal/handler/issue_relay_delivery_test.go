package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// approveRelayWithDelivery starts the fixture's relay and drives it through
// review approval and a full-test PASS whose structured submission carries the
// given delivery metadata.
func approveRelayWithDelivery(t *testing.T, f relayFixture, metadata map[string]any) db.IssueRelayRun {
	t.Helper()
	f.start(t, false, "make check")
	return advanceRelayToApprovalWithDelivery(t, f, metadata)
}

// advanceRelayToApprovalWithDelivery drives a relay that is already at its
// first coding round to approval.
func advanceRelayToApprovalWithDelivery(t *testing.T, f relayFixture, metadata map[string]any) db.IssueRelayRun {
	t.Helper()
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

	router := relayMCPTestRouter()
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, reviewerTask), issuerelay.ToolSubmitReview,
		map[string]any{"verdict": "APPROVE"}); report.Result.IsError {
		t.Fatalf("review submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageFullTesting)
	}

	fullTestTask := f.latestTaskFor(t, f.coderID)
	arguments := map[string]any{"status": "PASS", "summary": "make check is green"}
	for key, value := range metadata {
		arguments[key] = value
	}
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, fullTestTask), issuerelay.ToolSubmitFullTest, arguments); report.Result.IsError {
		t.Fatalf("full-test submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(fullTestTask.ID), "no protocol lines in this reply")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageApproved)
	}
	return run
}

// The full test's report becomes the approved run's delivery card, in storage
// and in every read the clients and the management tools use.
func TestIssueRelayApprovalRecordsAStructuredDeliveryCard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	run := approveRelayWithDelivery(t, f, map[string]any{
		"commit_sha":   "abc1234def",
		"branch":       "selfdev/relay-delivery-card",
		"diff_stat":    "3 files changed, 40 insertions(+), 2 deletions(-)",
		"dirty_files":  []string{"M AGENTS.md", "?? .agents/skills/multica-platform/"},
		"test_summary": "go test ./internal/issuerelay/... PASS",
	})

	if run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
		t.Fatalf("delivery_status = %q, want %q", run.DeliveryStatus.String, issuerelay.DeliveryPendingReview)
	}
	if run.DeliveredByUserID.Valid || run.DeliveredAt.Valid || run.DeliveryNote.Valid {
		t.Fatalf("a fresh card must not carry a confirmation: %+v", run)
	}
	var card issuerelay.Delivery
	if err := json.Unmarshal(run.DeliveryJson, &card); err != nil {
		t.Fatalf("decode stored delivery: %v", err)
	}
	if card.CommitSHA != "abc1234def" || card.Branch != "selfdev/relay-delivery-card" {
		t.Fatalf("stored delivery = %+v", card)
	}
	if len(card.DirtyFiles) != 2 || card.TestSummary == "" {
		t.Fatalf("dirty files or test summary lost: %+v", card)
	}

	view := relayView(t, f.issueID)
	if view.Delivery == nil || view.Delivery.Status != issuerelay.DeliveryPendingReview {
		t.Fatalf("relay_get delivery = %+v", view.Delivery)
	}
	if view.Delivery.CommitSHA != "abc1234def" || view.Delivery.Branch != "selfdev/relay-delivery-card" ||
		len(view.Delivery.DirtyFiles) != 2 || view.Delivery.TestSummary == "" {
		t.Fatalf("relay_get delivery fields = %+v", view.Delivery)
	}

	relays := decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, testWorkspaceID, ""))
	board := relaySummaryByRunID(t, relays, uuidToString(run.ID))
	if board.Delivery == nil || board.Delivery.Status != issuerelay.DeliveryPendingReview || board.Delivery.CommitSHA != "abc1234def" {
		t.Fatalf("relay_list delivery = %+v", board.Delivery)
	}

	// A restart starts a new run; the old approval's card must not outlive it.
	f.start(t, false, "make check")
	restarted := f.run(t)
	if restarted.DeliveryStatus.Valid || len(restarted.DeliveryJson) != 0 || restarted.DeliveredAt.Valid {
		t.Fatalf("restart kept the old delivery card: %+v", restarted)
	}
}

// A run that approves without a full test still records a pending card, so a
// person always has a confirmation entry point.
func TestIssueRelayApprovalWithoutMetadataStillQueuesTheDeliveryCard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")
	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.reviewerID).ID), "VERDICT: APPROVE")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageApproved)
	}
	if run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
		t.Fatalf("delivery_status = %q, want %q", run.DeliveryStatus.String, issuerelay.DeliveryPendingReview)
	}
	view := relayView(t, f.issueID)
	if view.Delivery == nil || view.Delivery.Status != issuerelay.DeliveryPendingReview {
		t.Fatalf("relay_get delivery = %+v", view.Delivery)
	}
	if view.Delivery.CommitSHA != "" || len(view.Delivery.DirtyFiles) != 0 {
		t.Fatalf("an empty card must not invent metadata: %+v", view.Delivery)
	}
}

// Settling the card is a person's call, only after approval, and it records who
// did it and when.
func TestIssueRelayDeliverySettlesOnlyOnApprovalAsAHuman(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, false, "make check")

	w := httptest.NewRecorder()
	testHandler.UpdateIssueRelayDelivery(w, relayURLParam("POST",
		map[string]any{"action": "mark_delivered"}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusConflict {
		t.Fatalf("settle before approval: %d %s, want 409", w.Code, w.Body.String())
	}

	run := advanceRelayToApprovalWithDelivery(t, f, map[string]any{
		"commit_sha":  "abc1234",
		"branch":      "selfdev/relay-delivery-card",
		"dirty_files": []string{"M AGENTS.md"},
	})
	settled := captureRelayUpdated(t, uuidToString(run.ID))

	w = httptest.NewRecorder()
	testHandler.UpdateIssueRelayDelivery(w, relayURLParam("POST",
		map[string]any{"action": "ship"}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown action: %d %s, want 400", w.Code, w.Body.String())
	}

	machineReq := relayURLParam("POST", map[string]any{"action": "mark_delivered"}, map[string]string{"id": f.issueID})
	machineReq.Header.Set("X-Actor-Source", "task_token")
	w = httptest.NewRecorder()
	testHandler.UpdateIssueRelayDelivery(w, machineReq)
	if w.Code != http.StatusForbidden {
		t.Fatalf("machine credential: %d %s, want 403", w.Code, w.Body.String())
	}

	w = httptest.NewRecorder()
	testHandler.UpdateIssueRelayDelivery(w, relayURLParam("POST", map[string]any{
		"action":     "mark_delivered",
		"note":       "merge after CI",
		"commit_sha": "def5678",
	}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("mark delivered: %d %s", w.Code, w.Body.String())
	}
	var response relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode delivery response: %v", err)
	}
	if response.Run.Delivery == nil || response.Run.Delivery.Status != issuerelay.DeliveryDelivered {
		t.Fatalf("response delivery = %+v", response.Run.Delivery)
	}
	if response.Run.Delivery.Note == nil || *response.Run.Delivery.Note != "merge after CI" {
		t.Fatalf("response note = %+v", response.Run.Delivery.Note)
	}

	stored := f.run(t)
	if stored.DeliveryStatus.String != issuerelay.DeliveryDelivered {
		t.Fatalf("stored delivery_status = %q", stored.DeliveryStatus.String)
	}
	if stored.DeliveryNote.String != "merge after CI" {
		t.Fatalf("stored note = %q", stored.DeliveryNote.String)
	}
	if uuidToString(stored.DeliveredByUserID) != testUserID {
		t.Fatalf("delivered_by = %q, want %q", uuidToString(stored.DeliveredByUserID), testUserID)
	}
	if !stored.DeliveredAt.Valid {
		t.Fatal("delivered_at was not recorded")
	}
	var card issuerelay.Delivery
	if err := json.Unmarshal(stored.DeliveryJson, &card); err != nil {
		t.Fatalf("decode settled delivery: %v", err)
	}
	// The person's commit replaces the reported one; the rest of the card stays.
	if card.CommitSHA != "def5678" || card.Branch != "selfdev/relay-delivery-card" || len(card.DirtyFiles) != 1 {
		t.Fatalf("settled delivery = %+v", card)
	}

	events := settled()
	if len(events) == 0 || events[len(events)-1].ActorType != "member" {
		t.Fatalf("settling the card published %+v, want one member event", events)
	}

	// The same person can correct the call; a dismissal clears the note.
	w = httptest.NewRecorder()
	testHandler.UpdateIssueRelayDelivery(w, relayURLParam("POST",
		map[string]any{"action": "dismiss"}, map[string]string{"id": f.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("dismiss: %d %s", w.Code, w.Body.String())
	}
	if dismissed := f.run(t); dismissed.DeliveryStatus.String != issuerelay.DeliveryDismissed || dismissed.DeliveryNote.Valid {
		t.Fatalf("dismissed card = %+v", dismissed)
	}
}

// A full test the host cannot run still reports the work's Git metadata. When
// the lead accepts that work as-is, the approval has no task of its own to
// carry the payload — the card must come from the coder's full-test report
// instead of being written empty.
func TestIssueRelayDeliveryEnvBlockedKeepsGitMetadataOnApproveAsIs(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	f.start(t, true, "make check")
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

	router := relayMCPTestRouter()
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, reviewerTask), issuerelay.ToolSubmitReview,
		map[string]any{"verdict": "APPROVE"}); report.Result.IsError {
		t.Fatalf("review submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")

	fullTestTask := f.latestTaskFor(t, f.coderID)
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, fullTestTask), issuerelay.ToolSubmitFullTest, map[string]any{
		"status":       "ENV_BLOCKED",
		"summary":      "protoc is not installed",
		"commit_sha":   "c0ffee1234",
		"branch":       "selfdev/env-blocked-delivery",
		"diff_stat":    "2 files changed, 18 insertions(+)",
		"dirty_files":  []string{"M AGENTS.md"},
		"test_summary": "go test ./internal/issuerelay/... PASS",
	}); report.Result.IsError {
		t.Fatalf("full-test submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(fullTestTask.ID), "no protocol lines in this reply")

	if run := f.run(t); run.Stage != issuerelay.StageB1Pending {
		t.Fatalf("stage = %q, want b1_pending", run.Stage)
	}
	leadTask := f.latestTaskFor(t, f.leadID)
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, leadTask), issuerelay.ToolSubmitLeadDecision, map[string]any{
		"decision":  "APPROVE_AS_IS",
		"rationale": "the host lacks protoc; the diff is ready",
	}); report.Result.IsError {
		t.Fatalf("lead decision rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(leadTask.ID), "no protocol lines in this reply")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want approved", run.Stage)
	}
	if run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
		t.Fatalf("delivery_status = %q, want %q", run.DeliveryStatus.String, issuerelay.DeliveryPendingReview)
	}
	var card issuerelay.Delivery
	if err := json.Unmarshal(run.DeliveryJson, &card); err != nil {
		t.Fatalf("decode stored delivery: %v", err)
	}
	if card.CommitSHA != "c0ffee1234" || card.Branch != "selfdev/env-blocked-delivery" ||
		card.DiffStat == "" || card.TestSummary == "" || len(card.DirtyFiles) != 1 {
		t.Fatalf("approved card lost the full test's Git metadata: %+v", card)
	}

	view := relayView(t, f.issueID)
	if view.Delivery == nil || view.Delivery.CommitSHA != "c0ffee1234" || view.Delivery.Branch != "selfdev/env-blocked-delivery" {
		t.Fatalf("relay_get delivery = %+v", view.Delivery)
	}
}

// The same approval without any full-test submission keeps the empty card: the
// fallback may not invent metadata that was never reported.
func TestIssueRelayDeliveryApprovalWithoutFullTestSubmissionKeepsTheEmptyCard(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	reachEnvBlockedLead(t, f)

	completeRelayTask(t, uuidToString(f.latestTaskFor(t, f.leadID).ID), "LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: host only")

	run := f.run(t)
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want approved", run.Stage)
	}
	var card issuerelay.Delivery
	if err := json.Unmarshal(run.DeliveryJson, &card); err != nil {
		t.Fatalf("decode stored delivery: %v", err)
	}
	if !card.IsZero() {
		t.Fatalf("an approval with no full-test metadata invented a card: %+v", card)
	}
}

func TestIssueRelayDeliveryDiffPreviewRoundTripAndRedaction(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	// Public issue preserves diff_preview (capped at 16 KiB on a newline boundary).
	pub := newRelayFixture(t)
	longLine := "+" + strings.Repeat("x", 99) + "\n"
	oversized := "diff --git a/a.go b/a.go\n" + strings.Repeat(longLine, 200)
	pubRun := approveRelayWithDelivery(t, pub, map[string]any{
		"commit_sha":   "def5678",
		"branch":       "selfdev/wave4-relay",
		"diff_preview": oversized,
	})
	pubView := relayView(t, pub.issueID)
	if pubView.Delivery == nil || pubView.Delivery.DiffPreview == "" {
		t.Fatalf("public relay delivery missing diff_preview: %+v", pubView.Delivery)
	}
	if len(pubView.Delivery.DiffPreview) > issuerelay.MaxDiffPreviewBytes {
		t.Fatalf("diff_preview exceeded 16 KiB: %d", len(pubView.Delivery.DiffPreview))
	}
	if !strings.HasPrefix(pubView.Delivery.DiffPreview, "diff --git a/a.go b/a.go\n") {
		t.Fatalf("diff_preview lost header: %q", pubView.Delivery.DiffPreview[:32])
	}
	pubBoardDefault := relaySummaryByRunID(t, decodeWorkspaceRelays(t, listWorkspaceRelays(t, testUserID, testWorkspaceID, "")), uuidToString(pubRun.ID))
	if pubBoardDefault.Delivery == nil || pubBoardDefault.Delivery.DiffPreview != "" {
		t.Fatalf("board default response must omit diff_preview: %+v", pubBoardDefault.Delivery)
	}
	pubBoardResp := listWorkspaceRelays(t, testUserID, testWorkspaceID, "?include_diff_preview=true")
	pubBoard := relaySummaryByRunID(t, decodeWorkspaceRelays(t, pubBoardResp), uuidToString(pubRun.ID))
	if pubBoard.Delivery == nil || pubBoard.Delivery.DiffPreview != pubView.Delivery.DiffPreview {
		t.Fatalf("board delivery diff_preview mismatch with include_diff_preview=true: %+v", pubBoard.Delivery)
	}

	// Private project issue strictly omits diff_preview from both detail and board reads.
	privProject := dbfx.Project(t, "relay diff secret project", testutil.Cols{
		"visibility": projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"project_id":   privProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", privProject, testUserID)
	privIssue := dbfx.Issue(t, "relay diff secret issue", testutil.Cols{
		"project_id": privProject,
	})
	priv := newRelayFixture(t)
	priv.issueID = privIssue
	privRun := approveRelayWithDelivery(t, priv, map[string]any{
		"commit_sha":   "sec1234",
		"branch":       "selfdev/secret",
		"diff_stat":    "1 file changed, 1 insertion(+)",
		"diff_preview": "diff --git a/secret.go b/secret.go\n+const secret = \"token\"",
	})

	w := httptest.NewRecorder()
	testHandler.GetIssueRelay(w, relayURLParam("GET", nil, map[string]string{"id": priv.issueID}))
	if w.Code != http.StatusOK {
		t.Fatalf("get private relay: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "diff_preview") || strings.Contains(w.Body.String(), "const secret") {
		t.Fatalf("private relay detail leaked diff_preview: %s", w.Body.String())
	}
	var privDetail relayCallResponse
	if err := json.Unmarshal(w.Body.Bytes(), &privDetail); err != nil {
		t.Fatalf("decode private relay detail: %v", err)
	}
	if privDetail.Run.Delivery == nil || privDetail.Run.Delivery.DiffStat != "1 file changed, 1 insertion(+)" {
		t.Fatalf("private relay lost non-diff delivery fields: %+v", privDetail.Run.Delivery)
	}

	boardResp := listWorkspaceRelays(t, testUserID, testWorkspaceID, "")
	privBoard := relaySummaryByRunID(t, decodeWorkspaceRelays(t, boardResp), uuidToString(privRun.ID))
	if privBoard.Delivery == nil || privBoard.Delivery.DiffPreview != "" {
		t.Fatalf("private relay board leaked diff_preview: %+v", privBoard.Delivery)
	}
	if strings.Contains(boardResp.Body.String(), "const secret") {
		t.Fatalf("private relay board body leaked source snippet: %s", boardResp.Body.String())
	}

	boardIncludeResp := listWorkspaceRelays(t, testUserID, testWorkspaceID, "?include_diff_preview=true")
	privBoardInclude := relaySummaryByRunID(t, decodeWorkspaceRelays(t, boardIncludeResp), uuidToString(privRun.ID))
	if privBoardInclude.Delivery == nil || privBoardInclude.Delivery.DiffPreview != "" {
		t.Fatalf("private relay board leaked diff_preview with include_diff_preview=true: %+v", privBoardInclude.Delivery)
	}
	if strings.Contains(boardIncludeResp.Body.String(), "const secret") {
		t.Fatalf("private relay board body leaked source snippet with include_diff_preview=true: %s", boardIncludeResp.Body.String())
	}
}

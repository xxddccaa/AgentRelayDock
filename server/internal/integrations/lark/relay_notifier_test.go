package lark

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestRelayCardB2ButtonsCarryResolvableValues(t *testing.T) {
	t.Parallel()
	raw, err := RenderRelayB2Card(RelayB2CardData{
		WorkspaceID:     "ws-1",
		IssueID:         "issue-1",
		IssueIdentifier: "MUL-42",
		IssueTitle:      "bridge relay cards",
		Round:           10,
		MaxTotalRounds:  10,
		DecisionID:      "dec-1",
		Title:           "Red line: destructive migration",
		ContextSummary:  "The agent wants to drop a column.",
		BlockedReason:   "Limit reached",
		IssueURL:        "https://app.test/ws/issues/MUL-42",
		Options: []RelayB2Option{
			{ID: "continue", Label: "Continue", Recommended: true},
			{ID: "stop", Label: "Stop"},
		},
	})
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	var card struct {
		Schema string `json:"schema"`
		Header struct {
			Template string `json:"template"`
		} `json:"header"`
		Body struct {
			Elements []json.RawMessage `json:"elements"`
		} `json:"body"`
	}
	if err := json.Unmarshal([]byte(raw), &card); err != nil {
		t.Fatalf("decode card: %v", err)
	}
	if card.Schema != "2.0" || card.Header.Template != "red" {
		t.Fatalf("card envelope = schema %q template %q", card.Schema, card.Header.Template)
	}

	// Card JSON 2.0 removed the legacy action module: buttons are column
	// elements inside a column_set. Pinning the container (not just the local
	// value objects) is what catches a template Lark would refuse to render.
	if strings.Contains(raw, `"tag":"action"`) {
		t.Fatalf("card 2.0 must not use the removed action module: %s", raw)
	}
	var row cardButtonRow
	if err := json.Unmarshal(card.Body.Elements[len(card.Body.Elements)-1], &row); err != nil {
		t.Fatalf("decode button container: %v", err)
	}
	if row.Tag != "column_set" || len(row.Columns) != 3 {
		t.Fatalf("button container = %q with %d columns, want column_set with 2 options + accept", row.Tag, len(row.Columns))
	}
	buttons := row.buttons()
	for i, col := range row.Columns {
		if col.Tag != "column" || len(col.Elements) != 1 || col.Elements[0].Tag != "button" {
			t.Fatalf("column %d is not one button: %+v", i, col)
		}
	}
	if buttons[0].Type != "primary" || buttons[1].Type != "default" {
		t.Errorf("recommended option should be primary: %q / %q", buttons[0].Type, buttons[1].Type)
	}
	first := buttons[0].Behaviors[0]
	if first.Type != "callback" || first.Value.Kind != RelayActionB2Resolve ||
		first.Value.WorkspaceID != "ws-1" || first.Value.IssueID != "issue-1" ||
		first.Value.DecisionID != "dec-1" || first.Value.ChosenOption != "continue" {
		t.Errorf("option button value = %+v", first.Value)
	}
	accept := buttons[2].Behaviors[0].Value
	if !accept.AcceptApproved || accept.ChosenOption != RelayAcceptApprovedOption {
		t.Errorf("accept button value = %+v", accept)
	}
	if buttons[2].Text.Content != "Accept & mark approved" {
		t.Errorf("accept button label = %q", buttons[2].Text.Content)
	}
}

// cardButtonRow mirrors the schema-2.0 column_set the cards use for buttons.
type cardButtonRow struct {
	Tag     string `json:"tag"`
	Columns []struct {
		Tag      string `json:"tag"`
		Elements []struct {
			Tag       string                   `json:"tag"`
			Type      string                   `json:"type"`
			Text      struct{ Content string } `json:"text"`
			Behaviors []struct {
				Type  string               `json:"type"`
				Value RelayCardActionValue `json:"value"`
			} `json:"behaviors"`
		} `json:"elements"`
	} `json:"columns"`
}

type cardButton = struct {
	Tag       string                   `json:"tag"`
	Type      string                   `json:"type"`
	Text      struct{ Content string } `json:"text"`
	Behaviors []struct {
		Type  string               `json:"type"`
		Value RelayCardActionValue `json:"value"`
	} `json:"behaviors"`
}

func (r cardButtonRow) buttons() []cardButton {
	out := make([]cardButton, 0, len(r.Columns))
	for _, col := range r.Columns {
		out = append(out, col.Elements...)
	}
	return out
}

func TestRelayCardDeliveryButtons(t *testing.T) {
	t.Parallel()
	raw, err := RenderRelayDeliveryCard(RelayDeliveryCardData{
		WorkspaceID:      "ws-1",
		IssueID:          "issue-1",
		IssueIdentifier:  "MUL-42",
		IssueTitle:       "bridge relay cards",
		Branch:           "selfdev/x",
		CommitSHA:        "abc123",
		DiffStat:         "1 file changed",
		DirtyFiles:       []string{"scratch.txt"},
		TestSummary:      "go test ./... pass",
		DeliveryRevision: 7,
	})
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	if !strings.Contains(raw, `"template":"green"`) {
		t.Errorf("delivery card should be green: %s", raw)
	}
	if strings.Contains(raw, `"tag":"action"`) {
		t.Fatalf("card 2.0 must not use the removed action module: %s", raw)
	}
	for _, want := range []string{
		`"tag":"column_set"`, `"action":"confirm"`, `"action":"dismiss"`,
		`"delivery_revision":7`, "Confirm delivery", "Dismiss", "selfdev/x", "abc123",
	} {
		if !strings.Contains(raw, want) {
			t.Errorf("delivery card missing %q", want)
		}
	}
}

func TestRelayCardResolvedCardsAreReadOnly(t *testing.T) {
	t.Parallel()
	b2, err := RenderRelayB2ResolvedCard(RelayB2ResolvedCardData{
		IssueIdentifier: "MUL-42", IssueTitle: "t", Title: "Red line", ChosenLabel: "Continue",
	})
	if err != nil {
		t.Fatalf("render b2: %v", err)
	}
	if strings.Contains(b2, `"tag":"action"`) || strings.Contains(b2, "behaviors") {
		t.Errorf("resolved B2 card must carry no buttons: %s", b2)
	}
	delivery, err := RenderRelayDeliveryResolvedCard(RelayDeliveryResolvedCardData{
		IssueIdentifier: "MUL-42", IssueTitle: "t", StatusLabel: "Delivery confirmed.",
	})
	if err != nil {
		t.Fatalf("render delivery: %v", err)
	}
	if strings.Contains(delivery, `"tag":"action"`) || strings.Contains(delivery, "behaviors") {
		t.Errorf("resolved delivery card must carry no buttons: %s", delivery)
	}
}

// recordingCardSender captures what the notifier would put on the wire.
type recordingCardSender struct {
	mu   sync.Mutex
	sent []SendOpenIDCardParams
	err  error
}

func (s *recordingCardSender) SendInteractiveCardToOpenID(_ context.Context, p SendOpenIDCardParams) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, p)
	return "om_card", s.err
}

func (s *recordingCardSender) snapshot() []SendOpenIDCardParams {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SendOpenIDCardParams, len(s.sent))
	copy(out, s.sent)
	return out
}

type fixedInstallationLoader struct{ inst Installation }

func (l fixedInstallationLoader) GetLarkInstallation(context.Context, pgtype.UUID) (Installation, error) {
	return l.inst, nil
}

type fixedSecretDecrypter struct{}

func (fixedSecretDecrypter) DecryptAppSecret(Installation) (string, error) { return "secret", nil }

// relayNotifierFixture is a minimal real-DB audience: a private project, one
// bound member, and a blocked run with one pending B2 decision.
type relayNotifierFixture struct {
	pool           *pgxpool.Pool
	workspaceID    string
	userID         string
	openID         string
	installationID string
	issueID        string
	runID          string
	decisionID     string
	projectID      string
}

func newRelayNotifierFixture(t *testing.T) relayNotifierFixture {
	t.Helper()
	pool := channelScopeTestDB(t)
	ctx := context.Background()
	f := relayNotifierFixture{pool: pool}
	f.workspaceID = "a1000000-0000-4000-8000-000000000001"
	f.userID = "a1000000-0000-4000-8000-000000000002"
	f.openID = "ou_relay_notify"
	f.installationID = "a1000000-0000-4000-8000-000000000003"
	f.issueID = "a1000000-0000-4000-8000-000000000004"
	f.runID = "a1000000-0000-4000-8000-000000000005"
	f.decisionID = "a1000000-0000-4000-8000-000000000006"
	f.projectID = "a1000000-0000-4000-8000-000000000007"
	agentID := "a1000000-0000-4000-8000-000000000008"

	clean := func() {
		exec := func(sql string, args ...any) { _, _ = pool.Exec(ctx, sql, args...) }
		exec(`DELETE FROM channel_user_binding WHERE installation_id = $1`, f.installationID)
		exec(`DELETE FROM channel_installation WHERE id = $1`, f.installationID)
		exec(`DELETE FROM issue_relay_decision WHERE id = $1`, f.decisionID)
		exec(`DELETE FROM issue_relay_run WHERE id = $1`, f.runID)
		exec(`DELETE FROM project_member WHERE project_id = $1`, f.projectID)
		exec(`DELETE FROM issue WHERE id = $1`, f.issueID)
		exec(`DELETE FROM project WHERE id = $1`, f.projectID)
		exec(`DELETE FROM agent WHERE id = $1`, agentID)
		exec(`DELETE FROM member WHERE workspace_id = $1`, f.workspaceID)
		exec(`DELETE FROM workspace WHERE id = $1`, f.workspaceID)
		exec(`DELETE FROM "user" WHERE id = $1`, f.userID)
	}
	clean()
	t.Cleanup(clean)

	mustExec := func(sql string, args ...any) {
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("fixture exec: %v\nSQL: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO "user" (id, name, email) VALUES ($1, 'Relay Member', 'relay-notify@test.local')`, f.userID)
	mustExec(`INSERT INTO workspace (id, name, slug, issue_prefix) VALUES ($1, 'Relay Notify', 'relay-notify', 'RNT')`, f.workspaceID)
	mustExec(`INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, 'member')`, f.workspaceID, f.userID)
	mustExec(`INSERT INTO agent (id, workspace_id, name, description, runtime_mode, runtime_config, visibility, permission_mode, max_concurrent_tasks, owner_id, system_key)
		VALUES ($1, $2, 'Relay Manager', '', 'cloud', '{}'::jsonb, 'private', 'private', 1, $3, 'relay_manager')`,
		agentID, f.workspaceID, f.userID)
	mustExec(`INSERT INTO channel_installation (id, workspace_id, agent_id, channel_type, config, status, installer_user_id)
		VALUES ($1, $2, $3, 'feishu', jsonb_build_object('app_id', 'cli_relay_notify'), 'active', $4)`,
		f.installationID, f.workspaceID, agentID, f.userID)
	mustExec(`INSERT INTO channel_user_binding (workspace_id, multica_user_id, installation_id, channel_type, channel_user_id)
		VALUES ($1, $2, $3, 'feishu', $4)`, f.workspaceID, f.userID, f.installationID, f.openID)
	mustExec(`INSERT INTO project (id, workspace_id, title, status, visibility) VALUES ($1, $2, 'Private', 'planned', 'private')`,
		f.projectID, f.workspaceID)
	mustExec(`INSERT INTO issue (id, workspace_id, title, status, priority, creator_type, creator_id, number, project_id)
		VALUES ($1, $2, 'Bridge relay cards', 'in_progress', 'none', 'member', $3, 42, $4)`,
		f.issueID, f.workspaceID, f.userID, f.projectID)
	mustExec(`INSERT INTO issue_relay_run (id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, stage, round, max_total_rounds, blocked_reason, created_by_user_id)
		VALUES ($1, $2, $3, $4, $4, 'b2_blocked', 10, 10, 'Limit reached', $5)`,
		f.runID, f.workspaceID, f.issueID, agentID, f.userID)
	mustExec(`INSERT INTO issue_relay_decision (id, relay_run_id, workspace_id, issue_id, round, category, title, context_summary, options_json, status)
		VALUES ($1, $2, $3, $4, 10, 'b2', 'Red line', 'summary', '[{"id":"continue","label":"Continue","recommended":true}]'::jsonb, 'pending')`,
		f.decisionID, f.runID, f.workspaceID, f.issueID)

	return f
}

func (f relayNotifierFixture) notifier(sender OpenIDCardSender) *RelayNotifier {
	return NewRelayNotifier(RelayNotifierConfig{
		Queries: db.New(f.pool),
		Sender:  sender,
		Installations: fixedInstallationLoader{inst: Installation{
			ID:                 parseTestUUID(f.installationID),
			WorkspaceID:        parseTestUUID(f.workspaceID),
			AppID:              "cli_relay_notify",
			AppSecretEncrypted: []byte("sealed"),
			Status:             "active",
			Region:             "feishu",
		}},
		Decrypter: fixedSecretDecrypter{},
		Now:       time.Now,
	})
}

func parseTestUUID(s string) pgtype.UUID {
	u, err := util.ParseUUID(s)
	if err != nil {
		panic(err)
	}
	return u
}

// TestRelayNotifierHidesPrivateProjectCards is the audience half of the
// privacy guarantee: a bound member who cannot see the issue's private project
// receives nothing, and adding them to the project enables delivery.
func TestRelayNotifierHidesPrivateProjectCards(t *testing.T) {
	f := newRelayNotifierFixture(t)
	ctx := context.Background()
	sender := &recordingCardSender{}
	n := f.notifier(sender)

	run, err := n.cfg.Queries.GetIssueRelayRunByID(ctx, parseTestUUID(f.runID))
	if err != nil {
		t.Fatalf("load run: %v", err)
	}
	issue, err := n.cfg.Queries.GetIssue(ctx, parseTestUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}

	if err := n.notifyB2Blocked(ctx, issue, run); err != nil {
		t.Fatalf("notify (hidden project): %v", err)
	}
	if got := sender.snapshot(); len(got) != 0 {
		t.Fatalf("sent %d cards to a non-member of the private project", len(got))
	}

	if _, err := f.pool.Exec(ctx, `INSERT INTO project_member (project_id, workspace_id, user_id) VALUES ($1, $2, $3)`,
		f.projectID, f.workspaceID, f.userID); err != nil {
		t.Fatalf("add project member: %v", err)
	}
	if err := n.notifyB2Blocked(ctx, issue, run); err != nil {
		t.Fatalf("notify (visible project): %v", err)
	}
	sent := sender.snapshot()
	if len(sent) != 1 {
		t.Fatalf("sent %d cards after project access, want 1", len(sent))
	}
	if sent[0].OpenID != OpenID(f.openID) {
		t.Errorf("open_id = %q, want %q", sent[0].OpenID, f.openID)
	}
	if sent[0].InstallationID.AppID != "cli_relay_notify" || sent[0].InstallationID.AppSecret != "secret" {
		t.Errorf("credentials = %+v", sent[0].InstallationID)
	}
	for _, want := range []string{RelayActionB2Resolve, f.decisionID, "Accept ", "mark approved"} {
		if !strings.Contains(sent[0].CardJSON, want) {
			t.Errorf("card missing %q", want)
		}
	}

	// A repeated event for the same transition must not spam the same person.
	if err := n.notifyB2Blocked(ctx, issue, run); err != nil {
		t.Fatalf("notify (repeat): %v", err)
	}
	if got := sender.snapshot(); len(got) != 1 {
		t.Fatalf("dedupe failed: %d cards after a repeated event", len(got))
	}
}

// TestRelayNotifierNotifyDeliveryCard covers the approved-delivery branch and
// its pending_review gate.
func TestRelayNotifierNotifyDeliveryCard(t *testing.T) {
	f := newRelayNotifierFixture(t)
	ctx := context.Background()
	if _, err := f.pool.Exec(ctx, `INSERT INTO project_member (project_id, workspace_id, user_id) VALUES ($1, $2, $3)`,
		f.projectID, f.workspaceID, f.userID); err != nil {
		t.Fatalf("add project member: %v", err)
	}
	if _, err := f.pool.Exec(ctx, `UPDATE issue_relay_run SET stage = 'approved', delivery_status = 'pending_review',
		delivery_json = '{"branch":"selfdev/x","commit_sha":"abc123","test_summary":"pass"}'::jsonb WHERE id = $1`, f.runID); err != nil {
		t.Fatalf("seed delivery: %v", err)
	}
	sender := &recordingCardSender{}
	n := f.notifier(sender)
	run, err := n.cfg.Queries.GetIssueRelayRunByID(ctx, parseTestUUID(f.runID))
	if err != nil {
		t.Fatalf("load run: %v", err)
	}
	issue, err := n.cfg.Queries.GetIssue(ctx, parseTestUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}
	if err := n.notifyDelivery(ctx, issue, run); err != nil {
		t.Fatalf("notify delivery: %v", err)
	}
	sent := sender.snapshot()
	if len(sent) != 1 {
		t.Fatalf("sent %d delivery cards, want 1", len(sent))
	}
	for _, want := range []string{RelayActionDeliveryReview, "confirm", "dismiss", "abc123"} {
		if !strings.Contains(sent[0].CardJSON, want) {
			t.Errorf("delivery card missing %q", want)
		}
	}

	// A settled delivery is not re-announced.
	if _, err := f.pool.Exec(ctx, `UPDATE issue_relay_run SET delivery_status = 'delivered' WHERE id = $1`, f.runID); err != nil {
		t.Fatalf("settle delivery: %v", err)
	}
	settled, err := n.cfg.Queries.GetIssueRelayRunByID(ctx, parseTestUUID(f.runID))
	if err != nil {
		t.Fatalf("reload run: %v", err)
	}
	if settled.DeliveryStatus.String != issuerelay.DeliveryDelivered {
		t.Fatalf("delivery status = %q", settled.DeliveryStatus.String)
	}
}

// TestRelayNotifierDedupeCacheIsBounded pins the duplicate-suppression cache
// bounds: old entries expire and the map never grows past its limit.
func TestRelayNotifierDedupeCacheIsBounded(t *testing.T) {
	t.Parallel()
	now := time.Unix(1000, 0)
	n := NewRelayNotifier(RelayNotifierConfig{
		Sender:      &recordingCardSender{},
		DedupeTTL:   time.Minute,
		DedupeLimit: 2,
		Now:         func() time.Time { return now },
	})
	if !n.claim("run", RelayActionB2Resolve, "target", "inst", "ou_1") {
		t.Fatal("first claim should send")
	}
	if n.claim("run", RelayActionB2Resolve, "target", "inst", "ou_1") {
		t.Fatal("duplicate claim should be suppressed")
	}
	// A different recipient is a different claim.
	if !n.claim("run", RelayActionB2Resolve, "target", "inst", "ou_2") {
		t.Fatal("a different recipient should send")
	}
	// Past the TTL the old key is pruned rather than suppressing forever.
	now = now.Add(2 * time.Minute)
	if !n.claim("run", RelayActionB2Resolve, "target", "inst", "ou_1") {
		t.Fatal("expired key should allow a new send")
	}
	n.mu.Lock()
	size := len(n.recent)
	n.mu.Unlock()
	if size > 2 {
		t.Fatalf("dedupe cache size = %d, want <= 2", size)
	}
}

// TestRelayNotifierPrefersRelayManagerInstallation guards the SQL NULL
// ordering: an ordinary agent's system_key is NULL, and PostgreSQL sorts NULL
// first in a DESC boolean order unless it is coalesced. The member below is
// bound to both an ordinary bot and the relay-manager bot, and the manager's
// card must win.
func TestRelayNotifierPrefersRelayManagerInstallation(t *testing.T) {
	f := newRelayNotifierFixture(t)
	ctx := context.Background()
	if _, err := f.pool.Exec(ctx, `INSERT INTO project_member (project_id, workspace_id, user_id) VALUES ($1, $2, $3)`,
		f.projectID, f.workspaceID, f.userID); err != nil {
		t.Fatalf("add project member: %v", err)
	}
	const (
		ordinaryAgentID = "b1000000-0000-4000-8000-000000000001"
		ordinaryInstID  = "b1000000-0000-4000-8000-000000000002"
		ordinaryOpenID  = "ou_ordinary_bot"
	)
	clean := func() {
		exec := func(sql string, args ...any) { _, _ = f.pool.Exec(ctx, sql, args...) }
		exec(`DELETE FROM channel_user_binding WHERE installation_id = $1`, ordinaryInstID)
		exec(`DELETE FROM channel_installation WHERE id = $1`, ordinaryInstID)
		exec(`DELETE FROM agent WHERE id = $1`, ordinaryAgentID)
	}
	clean()
	t.Cleanup(clean)
	exec := func(sql string, args ...any) {
		if _, err := f.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("fixture exec: %v\nSQL: %s", err, sql)
		}
	}
	// system_key stays NULL, like every agent the product creates by default.
	exec(`INSERT INTO agent (id, workspace_id, name, description, runtime_mode, runtime_config, visibility, permission_mode, max_concurrent_tasks, owner_id)
		VALUES ($1, $2, 'Ordinary Agent', '', 'cloud', '{}'::jsonb, 'private', 'private', 1, $3)`,
		ordinaryAgentID, f.workspaceID, f.userID)
	exec(`INSERT INTO channel_installation (id, workspace_id, agent_id, channel_type, config, status, installer_user_id)
		VALUES ($1, $2, $3, 'feishu', jsonb_build_object('app_id', 'cli_ordinary_bot'), 'active', $4)`,
		ordinaryInstID, f.workspaceID, ordinaryAgentID, f.userID)
	// Bind the ordinary bot LATER so bound_at ordering alone would prefer it.
	exec(`INSERT INTO channel_user_binding (workspace_id, multica_user_id, installation_id, channel_type, channel_user_id)
		VALUES ($1, $2, $3, 'feishu', $4)`, f.workspaceID, f.userID, ordinaryInstID, ordinaryOpenID)

	sender := &recordingCardSender{}
	n := f.notifier(sender)
	run, err := n.cfg.Queries.GetIssueRelayRunByID(ctx, parseTestUUID(f.runID))
	if err != nil {
		t.Fatalf("load run: %v", err)
	}
	issue, err := n.cfg.Queries.GetIssue(ctx, parseTestUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}
	if err := n.notifyB2Blocked(ctx, issue, run); err != nil {
		t.Fatalf("notify: %v", err)
	}
	sent := sender.snapshot()
	if len(sent) != 1 {
		t.Fatalf("sent %d cards, want 1", len(sent))
	}
	if sent[0].OpenID != OpenID(f.openID) {
		t.Fatalf("card went to %q, want the relay_manager binding %q", sent[0].OpenID, f.openID)
	}
}

// TestRelayNotifierDeliveryRevisionIsDedupeIdentity covers the restart case:
// the run id survives a restart and only revision changes, so the dedupe key
// must include it or the second, real delivery card is swallowed.
func TestRelayNotifierDeliveryRevisionIsDedupeIdentity(t *testing.T) {
	f := newRelayNotifierFixture(t)
	ctx := context.Background()
	if _, err := f.pool.Exec(ctx, `INSERT INTO project_member (project_id, workspace_id, user_id) VALUES ($1, $2, $3)`,
		f.projectID, f.workspaceID, f.userID); err != nil {
		t.Fatalf("add project member: %v", err)
	}
	seedApproved := func(revision int32) db.IssueRelayRun {
		if _, err := f.pool.Exec(ctx, `UPDATE issue_relay_run SET stage = 'approved', revision = $2,
			delivery_status = 'pending_review',
			delivery_json = jsonb_build_object('branch', 'selfdev/x', 'commit_sha', $3::text)
			WHERE id = $1`, f.runID, revision, fmt.Sprintf("sha-%d", revision)); err != nil {
			t.Fatalf("seed approved: %v", err)
		}
		run, err := db.New(f.pool).GetIssueRelayRunByID(ctx, parseTestUUID(f.runID))
		if err != nil {
			t.Fatalf("load run: %v", err)
		}
		return run
	}
	before := seedApproved(4)

	sender := &recordingCardSender{}
	n := f.notifier(sender)
	issue, err := n.cfg.Queries.GetIssue(ctx, parseTestUUID(f.issueID))
	if err != nil {
		t.Fatalf("load issue: %v", err)
	}
	if err := n.notifyDelivery(ctx, issue, before); err != nil {
		t.Fatalf("first notify: %v", err)
	}
	if err := n.notifyDelivery(ctx, issue, before); err != nil {
		t.Fatalf("repeated notify: %v", err)
	}
	if got := len(sender.snapshot()); got != 1 {
		t.Fatalf("sent %d cards for one delivery, want 1 (dedupe)", got)
	}
	if !strings.Contains(sender.snapshot()[0].CardJSON, `"delivery_revision":4`) {
		t.Errorf("first card does not pin the approval revision: %s", sender.snapshot()[0].CardJSON)
	}

	// Restart keeps the row (same run id) and the next approval bumps revision.
	after := seedApproved(9)
	if err := n.notifyDelivery(ctx, issue, after); err != nil {
		t.Fatalf("second notify: %v", err)
	}
	sent := sender.snapshot()
	if len(sent) != 2 {
		t.Fatalf("sent %d cards after restart, want 2", len(sent))
	}
	if !strings.Contains(sent[1].CardJSON, `"delivery_revision":9`) {
		t.Errorf("second card does not pin the new revision: %s", sent[1].CardJSON)
	}
}

package lark

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// RelayNotifier pushes the two relay cards a person has to act on — a blocked
// B2 red line and an approved delivery — to the Feishu users responsible for
// the issue. It subscribes to issue_relay:updated and does all work on a
// detached goroutine: the bus is synchronous, so a slow Lark HTTP call in the
// subscriber would otherwise stall the publish call site that committed the
// relay transition.
type RelayNotifier struct {
	cfg RelayNotifierConfig

	mu     sync.Mutex
	recent map[string]time.Time
}

// InstallationLoader reads one installation row for outbound credentials.
type InstallationLoader interface {
	GetLarkInstallation(ctx context.Context, id pgtype.UUID) (Installation, error)
}

// AppSecretDecrypter opens a sealed app secret. *InstallationService satisfies
// it; the interface keeps the notifier testable without a secretbox key.
type AppSecretDecrypter interface {
	DecryptAppSecret(inst Installation) (string, error)
}

// RelayNotifierConfig wires the notifier's dependencies. Queries and Sender are
// required for delivery; with either nil the notifier logs and does nothing,
// which is the correct self-host state without a Lark app.
type RelayNotifierConfig struct {
	Queries       *db.Queries
	Sender        OpenIDCardSender
	Installations InstallationLoader
	Decrypter     AppSecretDecrypter
	AppURL        string
	Logger        *slog.Logger
	// Timeout bounds one notification fan-out end to end.
	Timeout time.Duration
	// DedupeTTL / DedupeLimit bound the duplicate-suppression cache: the bus
	// can publish the same transition more than once (a re-read after a
	// dispatch failure), and each person must not receive the same card twice.
	DedupeTTL   time.Duration
	DedupeLimit int
	Now         func() time.Time
}

const (
	defaultRelayNotifyTimeout = 10 * time.Second
	defaultRelayDedupeTTL     = 10 * time.Minute
	defaultRelayDedupeLimit   = 5000
)

// NewRelayNotifier builds the notifier. It never fails: a partially wired
// dependency only makes Register a no-op with a warning, matching how the rest
// of the Lark integration degrades without MULTICA_LARK_SECRET_KEY.
func NewRelayNotifier(cfg RelayNotifierConfig) *RelayNotifier {
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = defaultRelayNotifyTimeout
	}
	if cfg.DedupeTTL <= 0 {
		cfg.DedupeTTL = defaultRelayDedupeTTL
	}
	if cfg.DedupeLimit <= 0 {
		cfg.DedupeLimit = defaultRelayDedupeLimit
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &RelayNotifier{cfg: cfg, recent: make(map[string]time.Time)}
}

// Register subscribes the notifier to relay transitions. Call once at boot,
// before traffic starts.
func (n *RelayNotifier) Register(bus *events.Bus) {
	if bus == nil {
		return
	}
	bus.Subscribe(protocol.EventIssueRelayUpdated, n.handleEvent)
}

func (n *RelayNotifier) handleEvent(e events.Event) {
	workspaceID := eventString(e, "workspace_id")
	issueID := eventString(e, "issue_id")
	runID := eventString(e, "relay_run_id")
	stage := eventString(e, "stage")
	if workspaceID == "" || issueID == "" || runID == "" {
		return
	}
	if stage != issuerelay.StageB2Blocked && stage != issuerelay.StageApproved {
		return
	}
	if n.cfg.Queries == nil || n.cfg.Sender == nil || n.cfg.Installations == nil || n.cfg.Decrypter == nil {
		return
	}
	// The bus is synchronous; the notification fan-out must not extend the
	// publisher's critical path. The context is detached from the event because
	// the caller's request context is cancelled when its handler returns.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), n.cfg.Timeout)
		defer cancel()
		if err := n.processEvent(ctx, workspaceID, issueID, runID); err != nil {
			n.cfg.Logger.Warn("relay notifier: notification failed",
				"workspace_id", workspaceID,
				"issue_id", issueID,
				"relay_run_id", runID,
				"error", err,
			)
		}
	}()
}

// processEvent re-reads the run instead of trusting the event payload: the
// event only carries identifiers and a stage hint, and a later transition may
// already have superseded it.
func (n *RelayNotifier) processEvent(ctx context.Context, workspaceID, issueID, runID string) error {
	wsUUID, err := util.ParseUUID(workspaceID)
	if err != nil {
		return fmt.Errorf("workspace id: %w", err)
	}
	issueUUID, err := util.ParseUUID(issueID)
	if err != nil {
		return fmt.Errorf("issue id: %w", err)
	}
	runUUID, err := util.ParseUUID(runID)
	if err != nil {
		return fmt.Errorf("relay run id: %w", err)
	}

	issue, err := n.cfg.Queries.GetIssue(ctx, issueUUID)
	if err != nil {
		return fmt.Errorf("load issue: %w", err)
	}
	if !sameUUID(issue.WorkspaceID, wsUUID) {
		return nil
	}
	run, err := n.cfg.Queries.GetIssueRelayRunByID(ctx, runUUID)
	if err != nil {
		return fmt.Errorf("load relay run: %w", err)
	}
	if !sameUUID(run.IssueID, issue.ID) || !sameUUID(run.WorkspaceID, wsUUID) {
		return nil
	}

	switch run.Stage {
	case issuerelay.StageB2Blocked:
		return n.notifyB2Blocked(ctx, issue, run)
	case issuerelay.StageApproved:
		if run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
			return nil
		}
		return n.notifyDelivery(ctx, issue, run)
	default:
		return nil
	}
}

func (n *RelayNotifier) notifyB2Blocked(ctx context.Context, issue db.Issue, run db.IssueRelayRun) error {
	decision, err := n.cfg.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return fmt.Errorf("load pending decision: %w", err)
	}
	if decision.Category != issuerelay.DecisionB2 || decision.Status != issuerelay.StatusPending {
		return nil
	}
	var options []issuerelay.Option
	if err := json.Unmarshal(decision.OptionsJson, &options); err != nil {
		return fmt.Errorf("decode decision options: %w", err)
	}

	recipients, err := n.recipients(ctx, issue, run)
	if err != nil {
		return err
	}
	if len(recipients) == 0 {
		return nil
	}
	label, url := n.issueLabelAndURL(ctx, issue)
	cardOptions := make([]RelayB2Option, 0, len(options))
	for _, opt := range options {
		cardOptions = append(cardOptions, RelayB2Option{ID: opt.ID, Label: opt.Label, Recommended: opt.Recommended})
	}
	cardJSON, err := RenderRelayB2Card(RelayB2CardData{
		WorkspaceID:     util.UUIDToString(issue.WorkspaceID),
		IssueID:         util.UUIDToString(issue.ID),
		IssueIdentifier: label,
		IssueTitle:      issue.Title,
		Round:           int(run.Round),
		MaxTotalRounds:  int(run.MaxTotalRounds),
		DecisionID:      util.UUIDToString(decision.ID),
		Title:           decision.Title,
		ContextSummary:  decision.ContextSummary,
		BlockedReason:   run.BlockedReason.String,
		IssueURL:        url,
		Options:         cardOptions,
	})
	if err != nil {
		return err
	}
	return n.deliver(ctx, issue, run.ID, RelayActionB2Resolve, util.UUIDToString(decision.ID), recipients, cardJSON)
}

func (n *RelayNotifier) notifyDelivery(ctx context.Context, issue db.Issue, run db.IssueRelayRun) error {
	var delivery issuerelay.Delivery
	if len(run.DeliveryJson) > 0 {
		if err := json.Unmarshal(run.DeliveryJson, &delivery); err != nil {
			// An unreadable card still carries value: the person can confirm
			// from the Issue workbench, so fall through with an empty card
			// rather than losing the notification.
			delivery = issuerelay.Delivery{}
		}
	}
	recipients, err := n.recipients(ctx, issue, run)
	if err != nil {
		return err
	}
	if len(recipients) == 0 {
		return nil
	}
	label, url := n.issueLabelAndURL(ctx, issue)
	cardJSON, err := RenderRelayDeliveryCard(RelayDeliveryCardData{
		WorkspaceID:     util.UUIDToString(issue.WorkspaceID),
		IssueID:         util.UUIDToString(issue.ID),
		IssueIdentifier: label,
		IssueTitle:      issue.Title,
		Branch:          delivery.Branch,
		CommitSHA:       delivery.CommitSHA,
		DiffStat:        delivery.DiffStat,
		DirtyFiles:      delivery.DirtyFiles,
		TestSummary:     delivery.TestSummary,
		IssueURL:        url,
		// The approval revision is the immutable identity of this delivery: a
		// restart keeps the run id but bumps revision, so both the button and
		// the dedupe key must move with it.
		DeliveryRevision: run.Revision,
	})
	if err != nil {
		return err
	}
	return n.deliver(ctx, issue, run.ID, RelayActionDeliveryReview, fmt.Sprintf("delivery:%d", run.Revision), recipients, cardJSON)
}

// deliver sends one card to every recipient that is visible on the issue and
// bound to an active Feishu installation. The dedupe key includes the
// recipient so one person's delivery does not suppress another's, while a
// repeated event for the same transition is still suppressed.
func (n *RelayNotifier) deliver(ctx context.Context, issue db.Issue, runID pgtype.UUID, kind, target string, recipients []pgtype.UUID, cardJSON string) error {
	rows, err := n.cfg.Queries.ListActiveFeishuUserBindingsForUsers(ctx, db.ListActiveFeishuUserBindingsForUsersParams{
		WorkspaceID: issue.WorkspaceID,
		UserIds:     recipients,
	})
	if err != nil {
		return fmt.Errorf("load feishu bindings: %w", err)
	}
	if len(rows) == 0 {
		return nil
	}
	// The query orders relay_manager first per user; the first row for each
	// user is the installation to send through.
	chosen := make(map[[16]byte]db.ListActiveFeishuUserBindingsForUsersRow, len(rows))
	order := make([][16]byte, 0, len(rows))
	for _, row := range rows {
		key := row.MulticaUserID.Bytes
		if _, seen := chosen[key]; seen {
			continue
		}
		chosen[key] = row
		order = append(order, key)
	}

	var firstErr error
	for _, userKey := range order {
		row := chosen[userKey]
		if !n.claim(util.UUIDToString(runID), kind, target, util.UUIDToString(row.InstallationID), row.ChannelUserID) {
			continue
		}
		sent := n.sendCard(ctx, row, cardJSON)
		if sent != nil {
			if firstErr == nil {
				firstErr = sent
			}
			// Release the claim so a later event can retry this recipient.
			n.release(util.UUIDToString(runID), kind, target, util.UUIDToString(row.InstallationID), row.ChannelUserID)
		}
	}
	return firstErr
}

func (n *RelayNotifier) sendCard(ctx context.Context, row db.ListActiveFeishuUserBindingsForUsersRow, cardJSON string) error {
	inst, err := n.cfg.Installations.GetLarkInstallation(ctx, row.InstallationID)
	if err != nil {
		return fmt.Errorf("load installation: %w", err)
	}
	secret, err := n.cfg.Decrypter.DecryptAppSecret(inst)
	if err != nil {
		return fmt.Errorf("decrypt app secret: %w", err)
	}
	creds := InstallationCredentials{
		AppID:     inst.AppID,
		AppSecret: secret,
		Region:    RegionOrDefault(inst.Region),
	}
	if inst.TenantKey.Valid {
		creds.TenantKey = inst.TenantKey.String
	}
	_, err = n.cfg.Sender.SendInteractiveCardToOpenID(ctx, SendOpenIDCardParams{
		InstallationID: creds,
		OpenID:         OpenID(row.ChannelUserID),
		CardJSON:       cardJSON,
	})
	return err
}

// recipients is the same audience notifyRelayBlocked addresses: the relay's
// initiator plus the issue's member creator, assignee and requester, kept only
// while they are still workspace members. On top of that, each one must be
// able to see the issue's project — a private project's cards must never reach
// a non-member.
func (n *RelayNotifier) recipients(ctx context.Context, issue db.Issue, run db.IssueRelayRun) ([]pgtype.UUID, error) {
	seen := make(map[string]struct{}, 4)
	out := make([]pgtype.UUID, 0, 4)
	add := func(id pgtype.UUID) error {
		if !id.Valid {
			return nil
		}
		key := util.UUIDToString(id)
		if _, ok := seen[key]; ok {
			return nil
		}
		member, err := n.cfg.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
			UserID:      id,
			WorkspaceID: issue.WorkspaceID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		hidden, err := projectaccess.ForMember(ctx, n.cfg.Queries, member)
		if err != nil {
			return err
		}
		if !hidden.CanSeeProject(issue.ProjectID) {
			return nil
		}
		seen[key] = struct{}{}
		out = append(out, id)
		return nil
	}
	for _, id := range []pgtype.UUID{
		run.CreatedByUserID,
		memberCreatorID(issue),
		memberAssigneeID(issue),
		issue.RequesterUserID,
	} {
		if err := add(id); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func memberCreatorID(issue db.Issue) pgtype.UUID {
	if issue.CreatorType == "member" {
		return issue.CreatorID
	}
	return pgtype.UUID{}
}

func memberAssigneeID(issue db.Issue) pgtype.UUID {
	if issue.AssigneeType.Valid && issue.AssigneeType.String == "member" {
		return issue.AssigneeID
	}
	return pgtype.UUID{}
}

// issueLabelAndURL renders "PREFIX-N" and, when the app URL is configured, the
// workspace-scoped deep link the card links to.
func (n *RelayNotifier) issueLabelAndURL(ctx context.Context, issue db.Issue) (string, string) {
	label := fmt.Sprintf("#%d", issue.Number)
	workspace, err := n.cfg.Queries.GetWorkspace(ctx, issue.WorkspaceID)
	if err != nil {
		return label, ""
	}
	if strings.TrimSpace(workspace.IssuePrefix) != "" {
		label = fmt.Sprintf("%s-%d", workspace.IssuePrefix, issue.Number)
	}
	base := strings.TrimRight(strings.TrimSpace(n.cfg.AppURL), "/")
	if base == "" || workspace.Slug == "" {
		return label, ""
	}
	return label, fmt.Sprintf("%s/%s/issues/%s", base, workspace.Slug, label)
}

// claim records a dedupe key -- (kind, run, target, installation, recipient) --
// and reports whether this caller should send. The
// cache is bounded both by count and age so a long-lived process cannot grow
// it without limit.
func (n *RelayNotifier) claim(runID, kind, target, installationID, openID string) bool {
	key := strings.Join([]string{kind, runID, target, installationID, openID}, "|")
	now := n.cfg.Now()
	n.mu.Lock()
	defer n.mu.Unlock()
	n.pruneLocked(now)
	if _, exists := n.recent[key]; exists {
		return false
	}
	n.recent[key] = now
	return true
}

func (n *RelayNotifier) release(runID, kind, target, installationID, openID string) {
	key := strings.Join([]string{kind, runID, target, installationID, openID}, "|")
	n.mu.Lock()
	delete(n.recent, key)
	n.mu.Unlock()
}

func (n *RelayNotifier) pruneLocked(now time.Time) {
	if len(n.recent) < n.cfg.DedupeLimit {
		return
	}
	cutoff := now.Add(-n.cfg.DedupeTTL)
	for key, at := range n.recent {
		if at.Before(cutoff) {
			delete(n.recent, key)
		}
	}
	// Still full of fresh entries: drop the oldest to keep the map bounded.
	if len(n.recent) >= n.cfg.DedupeLimit {
		var oldestKey string
		var oldest time.Time
		for key, at := range n.recent {
			if oldestKey == "" || at.Before(oldest) {
				oldestKey, oldest = key, at
			}
		}
		if oldestKey != "" {
			delete(n.recent, oldestKey)
		}
	}
}

// eventString reads a string field from the event's map payload.
func eventString(e events.Event, key string) string {
	switch payload := e.Payload.(type) {
	case map[string]any:
		if v, ok := payload[key].(string); ok {
			return v
		}
	case map[string]string:
		return payload[key]
	}
	return ""
}

func sameUUID(a, b pgtype.UUID) bool {
	return a.Valid && b.Valid && a.Bytes == b.Bytes
}

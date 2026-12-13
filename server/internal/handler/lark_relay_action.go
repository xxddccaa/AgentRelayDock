package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/integrations/lark"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// HandleLarkRelayCardAction settles a relay card button pressed in Feishu.
//
// Authorization is fail-closed and re-derived from the database on every
// click; the button value is never trusted beyond naming identifiers. Three
// independent checks must all pass before any write:
//
//  1. the operator's Feishu open_id is bound to a Multica user for THIS
//     installation;
//  2. that user is a current member of the installation's workspace and the
//     button names that same workspace;
//  3. that member can see the issue's project (a private project's red line is
//     invisible to non-members).
//
// Refusals return a toast and a nil error inside the same response shape, so
// Lark does not retry them. A non-nil error is reserved for infrastructure
// failures that left nothing written; the connector NACKs those.
func (h *Handler) HandleLarkRelayCardAction(ctx context.Context, inst lark.Installation, evt lark.CardActionEvent) (*lark.CardActionResponse, error) {
	if !inst.ID.Valid || !inst.WorkspaceID.Valid || inst.Status != "active" {
		return larkToast("error", "This bot is not bound to a workspace."), nil
	}
	if evt.OperatorOpenID == "" {
		return larkToast("error", "Could not identify the Lark user."), nil
	}

	binding, err := h.Queries.GetChannelUserBindingByUserID(ctx, db.GetChannelUserBindingByUserIDParams{
		InstallationID: inst.ID,
		ChannelUserID:  string(evt.OperatorOpenID),
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return larkToast("warning", "Bind your Multica account with this bot before acting on relay cards."), nil
		}
		return nil, fmt.Errorf("load channel binding: %w", err)
	}
	if !sameUUID(binding.WorkspaceID, inst.WorkspaceID) || binding.ChannelType != "feishu" {
		return larkToast("warning", "Bind your Multica account with this bot before acting on relay cards."), nil
	}

	var value lark.RelayCardActionValue
	if err := json.Unmarshal(evt.ActionValue, &value); err != nil {
		return larkToast("error", "This card is no longer valid."), nil
	}
	if value.WorkspaceID != uuidToString(inst.WorkspaceID) {
		return larkToast("error", "This card belongs to another workspace."), nil
	}
	issueID, err := util.ParseUUID(value.IssueID)
	if err != nil {
		return larkToast("error", "This card is no longer valid."), nil
	}

	member, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		UserID:      binding.MulticaUserID,
		WorkspaceID: inst.WorkspaceID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return larkToast("warning", "You are no longer a member of this workspace."), nil
		}
		return nil, fmt.Errorf("load member: %w", err)
	}
	issue, err := h.Queries.GetIssue(ctx, issueID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return larkToast("error", "This issue no longer exists."), nil
		}
		return nil, fmt.Errorf("load issue: %w", err)
	}
	if !sameUUID(issue.WorkspaceID, inst.WorkspaceID) {
		return larkToast("error", "This card belongs to another workspace."), nil
	}
	hidden, err := projectaccess.ForMember(ctx, h.Queries, member)
	if err != nil {
		return nil, fmt.Errorf("resolve project access: %w", err)
	}
	if !hidden.CanSeeProject(issue.ProjectID) {
		return larkToast("warning", "You do not have access to this issue."), nil
	}

	switch value.Kind {
	case lark.RelayActionB2Resolve:
		return h.handleLarkB2Action(ctx, issue, decisionAction{
			binding: binding,
			value:   value,
		})
	case lark.RelayActionDeliveryReview:
		return h.handleLarkDeliveryAction(ctx, issue, decisionAction{
			binding: binding,
			value:   value,
		})
	default:
		return larkToast("error", "This card action is not supported."), nil
	}
}

// decisionAction carries the resolved operator identity through the per-kind
// handlers, so neither has to re-run the authorization checks.
type decisionAction struct {
	binding db.ChannelUserBinding
	value   lark.RelayCardActionValue
}

func (h *Handler) handleLarkB2Action(ctx context.Context, issue db.Issue, action decisionAction) (*lark.CardActionResponse, error) {
	run, found, err := h.loadIssueRelayRun(ctx, issue.ID)
	if err != nil {
		return nil, fmt.Errorf("load relay: %w", err)
	}
	if !found {
		return larkToast("warning", "This relay has not started."), nil
	}
	decisionID, err := util.ParseUUID(action.value.DecisionID)
	if err != nil {
		return larkToast("error", "This card is no longer valid."), nil
	}
	decision, err := h.Queries.GetIssueRelayDecisionByID(ctx, decisionID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return larkToast("warning", "This decision no longer exists."), nil
		}
		return nil, fmt.Errorf("load decision: %w", err)
	}
	if !sameUUID(decision.RelayRunID, run.ID) || decision.Category != issuerelay.DecisionB2 {
		return larkToast("error", "This card is no longer valid."), nil
	}

	chosen := strings.TrimSpace(action.value.ChosenOption)
	acceptApproved := action.value.AcceptApproved
	if acceptApproved {
		if chosen == "" {
			chosen = lark.RelayAcceptApprovedOption
		}
	} else if chosen == "" {
		return larkToast("error", "This card is no longer valid."), nil
	}
	if len(chosen) > 64 {
		return larkToast("error", "This option is not valid."), nil
	}

	// A decision already settled by someone else, or a run that moved on, is a
	// conflict, not an error: show the settled state instead of retrying.
	if run.Stage != issuerelay.StageB2Blocked || decision.Status != issuerelay.StatusPending {
		return h.larkB2SettledResponse(ctx, issue, run, decision)
	}
	if !acceptApproved && !relayDecisionHasOption(decision, chosen) {
		return larkToast("error", "This option is not valid."), nil
	}

	if acceptApproved {
		approved, err := h.approveIssueRelayDecisionAsIs(ctx, issue, run, decision, chosen, "", action.binding.MulticaUserID)
		switch {
		case errors.Is(err, errRelayDecisionChanged), errors.Is(err, errRelayRunChanged):
			return h.larkB2SettledResponse(ctx, issue, run, decision)
		case err != nil:
			return nil, fmt.Errorf("accept decision as-is: %w", err)
		default:
			return h.larkB2SuccessResponse(ctx, issue, approved, decision, chosen, action.binding.MulticaUserID)
		}
	}

	advanced, err := h.applyIssueRelayDecisionChoice(ctx, issue, run, decision, issuerelay.StatusPending, issuerelay.StatusResolved, chosen, "", action.binding.MulticaUserID)
	switch {
	case errors.Is(err, errRelayDecisionChanged), errors.Is(err, errRelayRunChanged):
		return h.larkB2SettledResponse(ctx, issue, run, decision)
	case err != nil:
		return nil, fmt.Errorf("apply decision choice: %w", err)
	default:
		return h.larkB2SuccessResponse(ctx, issue, advanced, decision, chosen, action.binding.MulticaUserID)
	}
}

func (h *Handler) larkB2SuccessResponse(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, chosen string, actorID pgtype.UUID) (*lark.CardActionResponse, error) {
	label := relayOptionLabel(decision, chosen)
	if chosen == lark.RelayAcceptApprovedOption {
		label = "Accept & mark approved"
	}
	card, err := lark.RenderRelayB2ResolvedCard(lark.RelayB2ResolvedCardData{
		IssueIdentifier: h.larkIssueIdentifier(ctx, issue),
		IssueTitle:      issue.Title,
		Title:           decision.Title,
		ChosenLabel:     label,
		ResolvedBy:      h.larkUserName(ctx, actorID),
		IssueURL:        h.larkIssueURL(ctx, issue),
	})
	if err != nil {
		slog.Warn("lark relay action: render resolved b2 card failed", "issue_id", uuidToString(issue.ID), "error", err)
		return larkToast("success", "Decision recorded."), nil
	}
	return &lark.CardActionResponse{
		Toast: &lark.CardActionToast{Type: "success", Content: "Decision recorded."},
		Card:  &lark.CardActionCard{Type: "raw", Data: json.RawMessage(card)},
	}, nil
}

// larkB2SettledResponse is the graceful path for a duplicate or late click: it
// reports the settled state and replaces the card with a read-only one.
func (h *Handler) larkB2SettledResponse(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision) (*lark.CardActionResponse, error) {
	latest := decision
	if pending, err := h.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID); err == nil {
		latest = pending
	}
	if latest.Status == issuerelay.StatusPending {
		return larkToast("info", "This decision is no longer waiting on an answer."), nil
	}
	chosen := latest.ChosenOption.String
	label := relayOptionLabel(latest, chosen)
	if chosen == lark.RelayAcceptApprovedOption {
		label = "Accept & mark approved"
	}
	if label == "" {
		label = "Settled"
	}
	card, err := lark.RenderRelayB2ResolvedCard(lark.RelayB2ResolvedCardData{
		IssueIdentifier: h.larkIssueIdentifier(ctx, issue),
		IssueTitle:      issue.Title,
		Title:           latest.Title,
		ChosenLabel:     label,
		ResolutionNote:  latest.ResolutionNote.String,
		ResolvedBy:      h.larkUserName(ctx, latest.ResolvedByActorID),
		IssueURL:        h.larkIssueURL(ctx, issue),
	})
	if err != nil {
		return larkToast("info", "This decision is already settled."), nil
	}
	return &lark.CardActionResponse{
		Toast: &lark.CardActionToast{Type: "info", Content: "This decision is already settled."},
		Card:  &lark.CardActionCard{Type: "raw", Data: json.RawMessage(card)},
	}, nil
}

func (h *Handler) handleLarkDeliveryAction(ctx context.Context, issue db.Issue, action decisionAction) (*lark.CardActionResponse, error) {
	run, found, err := h.loadIssueRelayRun(ctx, issue.ID)
	if err != nil {
		return nil, fmt.Errorf("load relay: %w", err)
	}
	if !found {
		return larkToast("warning", "This relay has not started."), nil
	}
	if run.Stage != issuerelay.StageApproved || run.DeliveryStatus.String != issuerelay.DeliveryPendingReview {
		return h.larkDeliverySettledResponse(ctx, issue, run)
	}
	status := ""
	switch action.value.Action {
	case lark.RelayDeliveryActionConfirm:
		status = issuerelay.DeliveryDelivered
	case lark.RelayDeliveryActionDismiss:
		status = issuerelay.DeliveryDismissed
	default:
		return larkToast("error", "This card action is not supported."), nil
	}

	updated, err := h.settleIssueRelayDelivery(ctx, issue, run, status, "", "", action.binding.MulticaUserID)
	switch {
	case errors.Is(err, errRelayRunChanged):
		return h.larkDeliverySettledResponse(ctx, issue, run)
	case err != nil:
		return nil, fmt.Errorf("settle delivery: %w", err)
	}
	card, err := lark.RenderRelayDeliveryResolvedCard(lark.RelayDeliveryResolvedCardData{
		IssueIdentifier: h.larkIssueIdentifier(ctx, issue),
		IssueTitle:      issue.Title,
		Branch:          relayDeliveryField(updated, "branch"),
		CommitSHA:       relayDeliveryField(updated, "commit_sha"),
		StatusLabel:     larkDeliveryStatusLabel(status),
		ResolvedBy:      h.larkUserName(ctx, action.binding.MulticaUserID),
		IssueURL:        h.larkIssueURL(ctx, issue),
	})
	if err != nil {
		return larkToast("success", larkDeliveryStatusLabel(status)), nil
	}
	return &lark.CardActionResponse{
		Toast: &lark.CardActionToast{Type: "success", Content: larkDeliveryStatusLabel(status)},
		Card:  &lark.CardActionCard{Type: "raw", Data: json.RawMessage(card)},
	}, nil
}

func (h *Handler) larkDeliverySettledResponse(ctx context.Context, issue db.Issue, run db.IssueRelayRun) (*lark.CardActionResponse, error) {
	status := run.DeliveryStatus.String
	label := "This delivery is already settled."
	if status == issuerelay.DeliveryDelivered {
		label = "Delivery confirmed."
	} else if status == issuerelay.DeliveryDismissed {
		label = "Delivery dismissed."
	}
	card, err := lark.RenderRelayDeliveryResolvedCard(lark.RelayDeliveryResolvedCardData{
		IssueIdentifier: h.larkIssueIdentifier(ctx, issue),
		IssueTitle:      issue.Title,
		Branch:          relayDeliveryField(run, "branch"),
		CommitSHA:       relayDeliveryField(run, "commit_sha"),
		StatusLabel:     larkDeliveryStatusLabel(status),
		ResolvedBy:      h.larkUserName(ctx, run.DeliveredByUserID),
		IssueURL:        h.larkIssueURL(ctx, issue),
	})
	if err != nil {
		return larkToast("info", label), nil
	}
	return &lark.CardActionResponse{
		Toast: &lark.CardActionToast{Type: "info", Content: label},
		Card:  &lark.CardActionCard{Type: "raw", Data: json.RawMessage(card)},
	}, nil
}

func larkToast(kind, content string) *lark.CardActionResponse {
	return &lark.CardActionResponse{Toast: &lark.CardActionToast{Type: kind, Content: content}}
}

func larkDeliveryStatusLabel(status string) string {
	switch status {
	case issuerelay.DeliveryDelivered:
		return "Delivery confirmed."
	case issuerelay.DeliveryDismissed:
		return "Delivery dismissed."
	default:
		return "Delivery awaiting review."
	}
}

// relayDecisionHasOption rejects a button value naming an option the decision
// never offered. The web route trusts its own client for this; a Lark payload
// arrives over an external channel and gets the stricter check.
func relayDecisionHasOption(decision db.IssueRelayDecision, chosen string) bool {
	for _, opt := range decodeRelayOptions(decision.OptionsJson) {
		if opt.ID == chosen {
			return true
		}
	}
	return false
}

// relayDeliveryField re-reads one field of the stored delivery card. The
// delivery JSON is opaque to this file; only the resolved card needs a couple
// of display values.
func relayDeliveryField(run db.IssueRelayRun, field string) string {
	var delivery map[string]any
	if err := json.Unmarshal(run.DeliveryJson, &delivery); err != nil {
		return ""
	}
	value, _ := delivery[field].(string)
	return value
}

func (h *Handler) larkIssueIdentifier(ctx context.Context, issue db.Issue) string {
	prefix := ""
	if workspace, err := h.Queries.GetWorkspace(ctx, issue.WorkspaceID); err == nil {
		prefix = workspace.IssuePrefix
	}
	if prefix != "" {
		return fmt.Sprintf("%s-%d", prefix, issue.Number)
	}
	return fmt.Sprintf("#%d", issue.Number)
}

func (h *Handler) larkIssueURL(ctx context.Context, issue db.Issue) string {
	base := strings.TrimRight(strings.TrimSpace(h.cfg.AppURL), "/")
	workspace, err := h.Queries.GetWorkspace(ctx, issue.WorkspaceID)
	if err != nil || base == "" || workspace.Slug == "" || workspace.IssuePrefix == "" {
		return ""
	}
	return fmt.Sprintf("%s/%s/issues/%s-%d", base, workspace.Slug, workspace.IssuePrefix, issue.Number)
}

func (h *Handler) larkUserName(ctx context.Context, userID pgtype.UUID) string {
	if !userID.Valid {
		return ""
	}
	user, err := h.Queries.GetUser(ctx, userID)
	if err != nil {
		return ""
	}
	return user.Name
}

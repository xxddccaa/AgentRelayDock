package lark

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Button actions the relay cards carry. The Go handler parses the same value
// object back out of card.action.trigger, so both sides share these names.
const (
	RelayActionB2Resolve      = "relay_b2_resolve"
	RelayActionDeliveryReview = "relay_delivery_review"

	RelayDeliveryActionConfirm = "confirm"
	RelayDeliveryActionDismiss = "dismiss"

	// RelayAcceptApprovedOption is recorded as the chosen option when a person
	// approves the run where it stands instead of picking a candidate.
	RelayAcceptApprovedOption = "approve_as_is"
)

// RelayCardActionValue is the JSON object a relay button carries. Lark echoes
// it back verbatim in `action.value`; every field is re-validated against the
// installation's workspace and the issue's visibility before any write.
type RelayCardActionValue struct {
	Kind           string `json:"kind"`
	WorkspaceID    string `json:"workspace_id"`
	IssueID        string `json:"issue_id"`
	DecisionID     string `json:"decision_id,omitempty"`
	ChosenOption   string `json:"chosen_option,omitempty"`
	AcceptApproved bool   `json:"accept_approved,omitempty"`
	Action         string `json:"action,omitempty"`
	// DeliveryRevision pins the approved revision the delivery card was
	// rendered for. A restart keeps the run id and bumps revision, so this is
	// what stops a button from an earlier delivery settling a later one.
	DeliveryRevision int32 `json:"delivery_revision,omitempty"`
}

// RelayB2Option is one candidate answer rendered as a button.
type RelayB2Option struct {
	ID          string
	Label       string
	Recommended bool
}

// RelayB2CardData is everything the blocked-approval card shows.
type RelayB2CardData struct {
	WorkspaceID     string
	IssueID         string
	IssueIdentifier string
	IssueTitle      string
	Round           int
	MaxTotalRounds  int
	DecisionID      string
	Title           string
	ContextSummary  string
	BlockedReason   string
	IssueURL        string
	Options         []RelayB2Option
}

// RelayB2ResolvedCardData renders the read-only card a settled decision leaves
// behind. It carries no buttons, so a duplicate click cannot settle it twice.
type RelayB2ResolvedCardData struct {
	IssueIdentifier string
	IssueTitle      string
	Title           string
	ChosenLabel     string
	ResolutionNote  string
	ResolvedBy      string
	IssueURL        string
}

// RelayDeliveryCardData is the approved delivery card.
type RelayDeliveryCardData struct {
	WorkspaceID     string
	IssueID         string
	IssueIdentifier string
	IssueTitle      string
	Branch          string
	CommitSHA       string
	DiffStat        string
	DirtyFiles      []string
	TestSummary     string
	IssueURL        string
	// DeliveryRevision is the run revision at approval, part of every button.
	DeliveryRevision int32
}

// RelayDeliveryResolvedCardData is the read-only delivery card after a person
// confirmed or dismissed it.
type RelayDeliveryResolvedCardData struct {
	IssueIdentifier string
	IssueTitle      string
	Branch          string
	CommitSHA       string
	StatusLabel     string
	ResolvedBy      string
	IssueURL        string
}

// RenderRelayB2Card renders the red blocked-approval card. Each candidate
// option is a callback button; the recommended one is primary. An extra button
// approves the work as it stands, which is what a B2 raised by an exhausted
// round budget usually wants.
func RenderRelayB2Card(d RelayB2CardData) (string, error) {
	lines := []string{
		fmt.Sprintf("**%s — %s**", d.IssueIdentifier, d.IssueTitle),
		"",
		fmt.Sprintf("Round %d/%d · B2 red line", d.Round, d.MaxTotalRounds),
	}
	if strings.TrimSpace(d.Title) != "" {
		lines = append(lines, "", "**"+d.Title+"**")
	}
	if strings.TrimSpace(d.ContextSummary) != "" {
		lines = append(lines, "", d.ContextSummary)
	}
	if strings.TrimSpace(d.BlockedReason) != "" {
		lines = append(lines, "", "**Blocked:** "+d.BlockedReason)
	}
	if d.IssueURL != "" {
		lines = append(lines, "", "[Open in Multica]("+d.IssueURL+")")
	}

	actions := make([]any, 0, len(d.Options)+1)
	for _, opt := range d.Options {
		btnType := "default"
		if opt.Recommended {
			btnType = "primary"
		}
		actions = append(actions, callbackButton(opt.Label, btnType, RelayCardActionValue{
			Kind:         RelayActionB2Resolve,
			WorkspaceID:  d.WorkspaceID,
			IssueID:      d.IssueID,
			DecisionID:   d.DecisionID,
			ChosenOption: opt.ID,
		}))
	}
	actions = append(actions, callbackButton("Accept & mark approved", "primary", RelayCardActionValue{
		Kind:           RelayActionB2Resolve,
		WorkspaceID:    d.WorkspaceID,
		IssueID:        d.IssueID,
		DecisionID:     d.DecisionID,
		ChosenOption:   RelayAcceptApprovedOption,
		AcceptApproved: true,
	}))

	return marshalCard(map[string]any{
		"schema": "2.0",
		"config": map[string]any{
			"update_multi": true,
			"summary":      map[string]any{"content": "Relay blocked: " + d.IssueIdentifier},
		},
		"header": map[string]any{
			"template": "red",
			"title":    plainText("Relay B2 approval · " + d.IssueIdentifier),
		},
		"body": map[string]any{
			"elements": []any{
				map[string]any{"tag": "markdown", "content": strings.Join(lines, "\n")},
				buttonRow(actions),
			},
		},
	})
}

// RenderRelayB2ResolvedCard renders the settled decision without buttons.
func RenderRelayB2ResolvedCard(d RelayB2ResolvedCardData) (string, error) {
	lines := []string{
		fmt.Sprintf("**%s — %s**", d.IssueIdentifier, d.IssueTitle),
		"",
		"**" + d.Title + "**",
		"",
		fmt.Sprintf("Decision: %s", d.ChosenLabel),
	}
	if d.ResolvedBy != "" {
		lines = append(lines, fmt.Sprintf("Decided by %s", d.ResolvedBy))
	}
	if strings.TrimSpace(d.ResolutionNote) != "" {
		lines = append(lines, "", d.ResolutionNote)
	}
	if d.IssueURL != "" {
		lines = append(lines, "", "[Open in Multica]("+d.IssueURL+")")
	}
	return marshalCard(map[string]any{
		"schema": "2.0",
		"config": map[string]any{
			"update_multi": true,
			"summary":      map[string]any{"content": "Relay decision settled: " + d.IssueIdentifier},
		},
		"header": map[string]any{
			"template": "green",
			"title":    plainText("Relay decision settled · " + d.IssueIdentifier),
		},
		"body": map[string]any{
			"elements": []any{
				map[string]any{"tag": "markdown", "content": strings.Join(lines, "\n")},
			},
		},
	})
}

// RenderRelayDeliveryCard renders the approved delivery card with its confirm
// and dismiss buttons.
func RenderRelayDeliveryCard(d RelayDeliveryCardData) (string, error) {
	lines := []string{
		fmt.Sprintf("**%s — %s**", d.IssueIdentifier, d.IssueTitle),
		"",
		"Relay approved. Confirm the delivery or dismiss it.",
	}
	if d.Branch != "" {
		lines = append(lines, "", "**Branch:** `"+d.Branch+"`")
	}
	if d.CommitSHA != "" {
		lines = append(lines, "**Commit:** `"+d.CommitSHA+"`")
	}
	if d.DiffStat != "" {
		lines = append(lines, "", "**Diff:**", "```", d.DiffStat, "```")
	}
	if len(d.DirtyFiles) > 0 {
		lines = append(lines, "", fmt.Sprintf("**Uncommitted files:** %d", len(d.DirtyFiles)))
	}
	if d.TestSummary != "" {
		lines = append(lines, "", "**Tests:** "+d.TestSummary)
	}
	if d.IssueURL != "" {
		lines = append(lines, "", "[Open in Multica]("+d.IssueURL+")")
	}

	actions := []any{
		callbackButton("Confirm delivery", "primary", RelayCardActionValue{
			Kind:             RelayActionDeliveryReview,
			WorkspaceID:      d.WorkspaceID,
			IssueID:          d.IssueID,
			Action:           RelayDeliveryActionConfirm,
			DeliveryRevision: d.DeliveryRevision,
		}),
		callbackButton("Dismiss", "default", RelayCardActionValue{
			Kind:             RelayActionDeliveryReview,
			WorkspaceID:      d.WorkspaceID,
			IssueID:          d.IssueID,
			Action:           RelayDeliveryActionDismiss,
			DeliveryRevision: d.DeliveryRevision,
		}),
	}
	return marshalCard(map[string]any{
		"schema": "2.0",
		"config": map[string]any{
			"update_multi": true,
			"summary":      map[string]any{"content": "Relay delivery: " + d.IssueIdentifier},
		},
		"header": map[string]any{
			"template": "green",
			"title":    plainText("Relay delivery · " + d.IssueIdentifier),
		},
		"body": map[string]any{
			"elements": []any{
				map[string]any{"tag": "markdown", "content": strings.Join(lines, "\n")},
				buttonRow(actions),
			},
		},
	})
}

// RenderRelayDeliveryResolvedCard renders the settled delivery card.
func RenderRelayDeliveryResolvedCard(d RelayDeliveryResolvedCardData) (string, error) {
	lines := []string{
		fmt.Sprintf("**%s — %s**", d.IssueIdentifier, d.IssueTitle),
		"",
		"**" + d.StatusLabel + "**",
	}
	if d.Branch != "" {
		lines = append(lines, "", "**Branch:** `"+d.Branch+"`")
	}
	if d.CommitSHA != "" {
		lines = append(lines, "**Commit:** `"+d.CommitSHA+"`")
	}
	if d.ResolvedBy != "" {
		lines = append(lines, fmt.Sprintf("By %s", d.ResolvedBy))
	}
	if d.IssueURL != "" {
		lines = append(lines, "", "[Open in Multica]("+d.IssueURL+")")
	}
	return marshalCard(map[string]any{
		"schema": "2.0",
		"config": map[string]any{
			"update_multi": true,
			"summary":      map[string]any{"content": "Relay delivery settled: " + d.IssueIdentifier},
		},
		"header": map[string]any{
			"template": "grey",
			"title":    plainText("Relay delivery settled · " + d.IssueIdentifier),
		},
		"body": map[string]any{
			"elements": []any{
				map[string]any{"tag": "markdown", "content": strings.Join(lines, "\n")},
			},
		},
	})
}

// buttonRow lays a set of buttons out with the schema-2.0 column_set container.
// Card JSON 2.0 removed the legacy `action` module, so buttons are elements of
// a column rather than actions of an action block; a bare `value` field on the
// button belongs to the legacy schema and is replaced by a callback behavior.
func callbackButton(label, btnType string, value RelayCardActionValue) map[string]any {
	return map[string]any{
		"tag":  "button",
		"text": plainText(label),
		"type": btnType,
		"behaviors": []any{
			map[string]any{"type": "callback", "value": value},
		},
	}
}

func buttonRow(buttons []any) map[string]any {
	columns := make([]any, 0, len(buttons))
	for _, button := range buttons {
		columns = append(columns, map[string]any{
			"tag":            "column",
			"width":          "auto",
			"vertical_align": "top",
			"elements":       []any{button},
		})
	}
	return map[string]any{
		"tag":                "column_set",
		"flex_mode":          "none",
		"horizontal_spacing": "medium",
		"columns":            columns,
	}
}

func plainText(content string) map[string]any {
	return map[string]any{"tag": "plain_text", "content": content}
}

func marshalCard(doc map[string]any) (string, error) {
	raw, err := json.Marshal(doc)
	if err != nil {
		return "", fmt.Errorf("lark relay card: encode: %w", err)
	}
	return string(raw), nil
}

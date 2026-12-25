package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuerelay"
)

const relayBlockedWebhookTimeout = 5 * time.Second

type relayBlockedWebhookDecision struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Context string `json:"context"`
}

type relayBlockedWebhookPayload struct {
	Event           string                       `json:"event"`
	WorkspaceID     string                       `json:"workspace_id"`
	IssueID         string                       `json:"issue_id"`
	IssueIdentifier string                       `json:"issue_identifier"`
	IssueTitle      string                       `json:"issue_title"`
	RelayRunID      string                       `json:"relay_run_id"`
	Stage           string                       `json:"stage"`
	Round           int32                        `json:"round"`
	BlockedReason   string                       `json:"blocked_reason"`
	FailureReason   string                       `json:"failure_reason"`
	Decision        *relayBlockedWebhookDecision `json:"decision,omitempty"`
}

// WorkspaceRelayGuardrails holds the validated overnight relay guardrail
// settings stored under workspace.settings.relay_guardrails.
type WorkspaceRelayGuardrails struct {
	MaxCostUSD         *float64 `json:"max_cost_usd,omitempty"`
	MaxDurationMinutes *int     `json:"max_duration_minutes,omitempty"`
	ProtectedPaths     []string `json:"protected_paths,omitempty"`
	WebhookURL         string   `json:"webhook_url,omitempty"`
}

type rawWorkspaceRelayGuardrails struct {
	MaxCostUSD         json.RawMessage `json:"max_cost_usd"`
	MaxDurationMinutes json.RawMessage `json:"max_duration_minutes"`
	ProtectedPaths     json.RawMessage `json:"protected_paths"`
	WebhookURL         json.RawMessage `json:"webhook_url"`
}

// ParseWorkspaceRelayGuardrails parses and validates the optional
// "relay_guardrails" object from a workspace settings JSON payload.
// Missing or null settings/guardrails return a zero value and nil error.
func ParseWorkspaceRelayGuardrails(settingsJSON []byte) (WorkspaceRelayGuardrails, error) {
	trimmed := bytes.TrimSpace(settingsJSON)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return WorkspaceRelayGuardrails{}, nil
	}

	var root map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &root); err != nil {
		return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid workspace settings JSON: %w", err)
	}

	rawGuardrails, ok := root["relay_guardrails"]
	if !ok {
		return WorkspaceRelayGuardrails{}, nil
	}
	rawGuardrails = bytes.TrimSpace(rawGuardrails)
	if len(rawGuardrails) == 0 || bytes.Equal(rawGuardrails, []byte("null")) {
		return WorkspaceRelayGuardrails{}, nil
	}

	var raw rawWorkspaceRelayGuardrails
	if err := json.Unmarshal(rawGuardrails, &raw); err != nil {
		return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid relay_guardrails object: %w", err)
	}

	var out WorkspaceRelayGuardrails

	if v := bytes.TrimSpace(raw.MaxCostUSD); len(v) > 0 && !bytes.Equal(v, []byte("null")) {
		var cost float64
		if err := json.Unmarshal(v, &cost); err != nil {
			return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid max_cost_usd: %w", err)
		}
		if math.IsNaN(cost) || math.IsInf(cost, 0) {
			return WorkspaceRelayGuardrails{}, errors.New("max_cost_usd must be a finite number")
		}
		if cost < 0 {
			return WorkspaceRelayGuardrails{}, errors.New("max_cost_usd must not be negative")
		}
		out.MaxCostUSD = &cost
	}

	if v := bytes.TrimSpace(raw.MaxDurationMinutes); len(v) > 0 && !bytes.Equal(v, []byte("null")) {
		var minutes int
		if err := json.Unmarshal(v, &minutes); err != nil {
			return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid max_duration_minutes: %w", err)
		}
		if minutes < 0 {
			return WorkspaceRelayGuardrails{}, errors.New("max_duration_minutes must not be negative")
		}
		out.MaxDurationMinutes = &minutes
	}

	if v := bytes.TrimSpace(raw.ProtectedPaths); len(v) > 0 && !bytes.Equal(v, []byte("null")) {
		var paths []string
		if err := json.Unmarshal(v, &paths); err != nil {
			return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid protected_paths: %w", err)
		}
		seen := make(map[string]struct{}, len(paths))
		for _, p := range paths {
			norm := strings.TrimSpace(p)
			if norm == "" {
				continue
			}
			if _, exists := seen[norm]; exists {
				continue
			}
			seen[norm] = struct{}{}
			out.ProtectedPaths = append(out.ProtectedPaths, norm)
		}
	}

	if v := bytes.TrimSpace(raw.WebhookURL); len(v) > 0 && !bytes.Equal(v, []byte("null")) {
		var webhookURL string
		if err := json.Unmarshal(v, &webhookURL); err != nil {
			return WorkspaceRelayGuardrails{}, fmt.Errorf("invalid webhook_url: %w", err)
		}
		cleaned, err := validateRelayWebhookURL(webhookURL)
		if err != nil {
			return WorkspaceRelayGuardrails{}, err
		}
		out.WebhookURL = cleaned
	}

	return out, nil
}

func validateRelayWebhookURL(raw string) (string, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "", nil
	}
	parsed, err := url.Parse(cleaned)
	if err != nil {
		return "", fmt.Errorf("invalid webhook_url: %w", err)
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", errors.New("webhook_url must include a valid host")
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "https":
		return cleaned, nil
	case "http":
		if host == "localhost" || host == "127.0.0.1" {
			return cleaned, nil
		}
		return "", errors.New("webhook_url must use https:// (or http:// only for localhost / 127.0.0.1)")
	default:
		return "", errors.New("webhook_url must use https:// (or http:// only for localhost / 127.0.0.1)")
	}
}

// loadWorkspaceRelayGuardrails reads and parses workspace.settings.relay_guardrails.
// Read or parse errors are logged and fall back to zero values so env-level
// guardrails keep applying.
func (h *Handler) loadWorkspaceRelayGuardrails(ctx context.Context, workspaceID pgtype.UUID) WorkspaceRelayGuardrails {
	ws, err := h.Queries.GetWorkspace(ctx, workspaceID)
	if err != nil {
		slog.Warn("relay guardrails: load workspace failed", "workspace_id", uuidToString(workspaceID), "error", err)
		return WorkspaceRelayGuardrails{}
	}
	cfg, err := ParseWorkspaceRelayGuardrails(ws.Settings)
	if err != nil {
		slog.Warn("relay guardrails: parse workspace settings failed", "workspace_id", uuidToString(workspaceID), "error", err)
		return WorkspaceRelayGuardrails{}
	}
	return cfg
}

// resolveRelayBudgetLimits merges workspace guardrail limits with environment
// fallbacks. A non-nil workspace pointer takes precedence (> 0 enforces that
// ceiling, 0 explicitly disables it); nil falls back to the corresponding
// MULTICA_RELAY_* environment variable.
func resolveRelayBudgetLimits(wsCfg WorkspaceRelayGuardrails, envLimits relayBudgetLimits) relayBudgetLimits {
	out := envLimits
	if wsCfg.MaxCostUSD != nil {
		if *wsCfg.MaxCostUSD > 0 {
			out.maxCostUSD = *wsCfg.MaxCostUSD
		} else {
			out.maxCostUSD = 0
		}
	}
	if wsCfg.MaxDurationMinutes != nil {
		if *wsCfg.MaxDurationMinutes > 0 {
			out.maxDurationMinutes = float64(*wsCfg.MaxDurationMinutes)
		} else {
			out.maxDurationMinutes = 0
		}
	}
	return out
}

// mergeRelayProtectedPaths returns the deduplicated union of environment and
// workspace protected path patterns so workspace rules tighten protection
// without bypassing server-level red lines.
func mergeRelayProtectedPaths(envRaw string, wsPaths []string) []string {
	envPatterns := issuerelay.ParseProtectedPathPatterns(envRaw)
	if len(wsPaths) == 0 {
		return envPatterns
	}
	wsPatterns := issuerelay.ParseProtectedPathPatterns(strings.Join(wsPaths, "\n"))
	if len(envPatterns) == 0 {
		return wsPatterns
	}
	seen := make(map[string]struct{}, len(envPatterns)+len(wsPatterns))
	out := make([]string, 0, len(envPatterns)+len(wsPatterns))
	for _, p := range envPatterns {
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	for _, p := range wsPatterns {
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	return out
}

// dispatchRelayBlockedWebhook asynchronously POSTs a B2 block event to the
// validated workspace webhook using a bounded background timeout so request
// cancellation and slow endpoints never block or cancel delivery.
func dispatchRelayBlockedWebhook(rawURL string, payload relayBlockedWebhookPayload) {
	webhookURL, err := validateRelayWebhookURL(rawURL)
	if err != nil {
		slog.Warn("relay blocked webhook: invalid URL", "relay_run_id", payload.RelayRunID, "error", err)
		return
	}
	if webhookURL == "" {
		return
	}
	body, err := json.Marshal(payload)
	if err != nil {
		slog.Warn("relay blocked webhook: marshal failed", "relay_run_id", payload.RelayRunID, "error", err)
		return
	}
	go func() {
		reqCtx, cancel := context.WithTimeout(context.Background(), relayBlockedWebhookTimeout)
		defer cancel()
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, webhookURL, bytes.NewReader(body))
		if err != nil {
			slog.Warn("relay blocked webhook: build request failed", "relay_run_id", payload.RelayRunID, "error", err)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		client := &http.Client{Timeout: relayBlockedWebhookTimeout}
		resp, err := client.Do(req)
		if err != nil {
			slog.Warn("relay blocked webhook: delivery failed", "relay_run_id", payload.RelayRunID, "error", err)
			return
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode >= 300 {
			slog.Warn("relay blocked webhook: non-2xx response", "relay_run_id", payload.RelayRunID, "status", resp.StatusCode)
		}
	}()
}

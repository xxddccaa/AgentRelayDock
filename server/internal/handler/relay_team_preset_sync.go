package handler

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/logger"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// AgentRelayPresetResponse compares a built-in 8+2 relay team agent's live
// instructions against the latest official preset from relayTeamSpecs.
type AgentRelayPresetResponse struct {
	SystemKey           string `json:"system_key"`
	PresetInstructions  string `json:"preset_instructions"`
	CurrentInstructions string `json:"current_instructions"`
	MatchesPreset       bool   `json:"matches_preset"`
}

type resetAgentRelayPresetRequest struct {
	Language string `json:"language"`
}

// lookupRelayTeamSpecBySystemKey resolves a built-in 8+2 role preset directly
// from relayTeamSpecs so prompts remain in a single source of truth.
func lookupRelayTeamSpecBySystemKey(systemKey pgtype.Text, language string) (relayTeamRoleSpec, bool) {
	if !systemKey.Valid || strings.TrimSpace(systemKey.String) == "" {
		return relayTeamRoleSpec{}, false
	}
	for _, spec := range relayTeamSpecs(language) {
		if spec.SystemKey == systemKey.String {
			return spec, true
		}
	}
	return relayTeamRoleSpec{}, false
}

func relayPresetInstructionsMatch(current, preset string) bool {
	return strings.TrimSpace(current) == strings.TrimSpace(preset)
}

// GetAgentRelayPreset returns the latest official preset instructions and
// comparison status for a built-in 8+2 relay team agent.
// Non-relay agents return 404.
func (h *Handler) GetAgentRelayPreset(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	agent, ok := h.loadAgentForUser(w, r, id)
	if !ok {
		return
	}
	workspaceID := uuidToString(agent.WorkspaceID)
	userID := requestUserID(r)
	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	if !h.canAccessPrivateAgent(r.Context(), agent, actorType, actorID, workspaceID) {
		writeError(w, http.StatusForbidden, "you do not have access to this agent")
		return
	}

	spec, isRelayRole := lookupRelayTeamSpecBySystemKey(agent.SystemKey, r.URL.Query().Get("language"))
	if !isRelayRole {
		writeError(w, http.StatusNotFound, "agent is not a built-in relay team role")
		return
	}

	writeJSON(w, http.StatusOK, AgentRelayPresetResponse{
		SystemKey:           spec.SystemKey,
		PresetInstructions:  spec.Instructions,
		CurrentInstructions: agent.Instructions,
		MatchesPreset:       relayPresetInstructionsMatch(agent.Instructions, spec.Instructions),
	})
}

// ResetAgentRelayPreset overwrites a built-in 8+2 relay team agent's
// instructions with the latest official preset from relayTeamSpecs and returns
// the updated agent.
// Restricted to human workspace owners/admins or the agent's owner.
func (h *Handler) ResetAgentRelayPreset(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	existing, ok := h.loadAgentForUser(w, r, id)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	if !h.canManageAgent(w, r, existing) {
		return
	}

	var req resetAgentRelayPresetRequest
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return
		}
	}
	language := req.Language
	if strings.TrimSpace(language) == "" {
		language = r.URL.Query().Get("language")
	}

	spec, isRelayRole := lookupRelayTeamSpecBySystemKey(existing.SystemKey, language)
	if !isRelayRole {
		writeError(w, http.StatusNotFound, "agent is not a built-in relay team role")
		return
	}

	updated, err := h.Queries.UpdateAgent(r.Context(), db.UpdateAgentParams{
		ID:           existing.ID,
		Instructions: pgtype.Text{String: spec.Instructions, Valid: true},
	})
	if err != nil {
		slog.Warn("reset agent relay preset failed", append(logger.RequestAttrs(r), "error", err, "agent_id", id)...)
		writeError(w, http.StatusInternalServerError, "failed to reset agent instructions")
		return
	}

	resp := h.agentToResponse(updated)
	if err := h.enrichAgentResponseWithTargets(r.Context(), &resp, updated.ID); err != nil {
		slog.Warn("reset agent relay preset: load invocation targets failed", append(logger.RequestAttrs(r), "error", err, "agent_id", id)...)
		writeError(w, http.StatusInternalServerError, "failed to load agent invocation targets")
		return
	}
	if err := h.attachAgentSkills(r.Context(), &resp, updated.ID); err != nil {
		slog.Warn("reset agent relay preset: load agent skills failed", append(logger.RequestAttrs(r), "error", err, "agent_id", id)...)
		writeError(w, http.StatusInternalServerError, "failed to load agent skills")
		return
	}

	slog.Info("agent relay preset reset", append(logger.RequestAttrs(r),
		"agent_id", id,
		"workspace_id", uuidToString(updated.WorkspaceID),
		"system_key", spec.SystemKey,
	)...)
	userID := requestUserID(r)
	actorType, actorID := h.resolveActor(r, userID, uuidToString(updated.WorkspaceID))
	h.publish(protocol.EventAgentStatus, uuidToString(updated.WorkspaceID), actorType, actorID, map[string]any{"agent": broadcastAgentResponse(resp)})
	h.redactAgentMutationResponse(r, updated, actorType, userID, &resp)
	if h.composioMCPAppsEnabled(r.Context()) && !h.requestIsUser(r, updated.OwnerID) {
		redactComposioToolkitAllowlist(&resp)
	}
	writeJSON(w, http.StatusOK, resp)
}

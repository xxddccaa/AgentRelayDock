package handler

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/logger"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/pkg/agent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	relayTeamTierEconomy  = "economy"
	relayTeamTierBalanced = "balanced"
	relayTeamTierFlagship = "flagship"
	relayTeamTierCustom   = "custom"
)

var relayTeamCanonicalRoles = []string{"manager", "coder", "reviewer", "lead"}

var relayTeamRoleSystemKeys = map[string]string{
	"manager":  service.RelayManagerSystemKey,
	"coder":    service.RelayCoderSystemKey,
	"reviewer": service.RelayReviewerSystemKey,
	"lead":     service.RelayLeadSystemKey,
}

type relayTeamTierRoleInput struct {
	RuntimeID          string  `json:"runtime_id"`
	Model              *string `json:"model,omitempty"`
	MaxConcurrentTasks *int    `json:"max_concurrent_tasks,omitempty"`
}

type applyRelayTeamTierRequest struct {
	TierName string                            `json:"tier_name"`
	Roles    map[string]relayTeamTierRoleInput `json:"roles"`
}

// ApplyRelayTeamTierResponse summarizes an atomic 8+2 team tier switch.
type ApplyRelayTeamTierResponse struct {
	TierName      string          `json:"tier_name"`
	UpdatedAgents []AgentResponse `json:"updated_agents"`
	Agents        []AgentResponse `json:"agents"`
}

type resolvedRelayTeamTierRole struct {
	Role               string
	SystemKey          string
	RuntimeID          pgtype.UUID
	RuntimeField       string
	Model              *string
	MaxConcurrentTasks *int32
}

func normalizeRelayTeamTierName(raw string) (string, error) {
	tier := strings.ToLower(strings.TrimSpace(raw))
	if tier == "" {
		return relayTeamTierCustom, nil
	}
	switch tier {
	case relayTeamTierEconomy, relayTeamTierBalanced, relayTeamTierFlagship, relayTeamTierCustom:
		return tier, nil
	default:
		return "", fmt.Errorf("tier_name must be one of %s, %s, %s, or %s",
			relayTeamTierEconomy, relayTeamTierBalanced, relayTeamTierFlagship, relayTeamTierCustom)
	}
}

func (h *Handler) resolveRelayTeamTierInputs(
	w http.ResponseWriter, r *http.Request, workspaceID string, member db.Member, req applyRelayTeamTierRequest,
) (string, []resolvedRelayTeamTierRole, []relayTeamRuntimeLock, bool) {
	tierName, err := normalizeRelayTeamTierName(req.TierName)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return "", nil, nil, false
	}
	if len(req.Roles) == 0 {
		writeError(w, http.StatusBadRequest, "roles must include at least one relay team role")
		return "", nil, nil, false
	}
	for role := range req.Roles {
		if _, ok := relayTeamRoleSystemKeys[role]; !ok {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("unknown relay team role %q", role))
			return "", nil, nil, false
		}
	}

	resolved := make([]resolvedRelayTeamTierRole, 0, len(req.Roles))
	lockFields := make(map[pgtype.UUID]string, len(req.Roles))
	runtimeCache := make(map[pgtype.UUID]db.AgentRuntime, len(req.Roles))

	for _, role := range relayTeamCanonicalRoles {
		input, included := req.Roles[role]
		if !included {
			continue
		}
		field := fmt.Sprintf("roles.%s.runtime_id", role)
		runtimeID, ok := parseUUIDOrBadRequest(w, input.RuntimeID, field)
		if !ok {
			return "", nil, nil, false
		}

		var maxConc *int32
		if input.MaxConcurrentTasks != nil {
			val := *input.MaxConcurrentTasks
			if val < relayTeamMinConcurrency || val > relayTeamMaxConcurrency {
				writeError(w, http.StatusBadRequest, fmt.Sprintf(
					"roles.%s.max_concurrent_tasks must be between %d and %d",
					role, relayTeamMinConcurrency, relayTeamMaxConcurrency,
				))
				return "", nil, nil, false
			}
			v32 := int32(val)
			maxConc = &v32
		}

		var model *string
		if input.Model != nil {
			trimmed := strings.TrimSpace(*input.Model)
			model = &trimmed
		}

		runtime, cached := runtimeCache[runtimeID]
		if !cached {
			var ok bool
			runtime, ok = h.resolveRelayTeamRuntime(w, r, workspaceID, member, field, runtimeID)
			if !ok {
				return "", nil, nil, false
			}
			runtimeCache[runtimeID] = runtime
		}
		if model != nil {
			if err := h.validateAgentModel(runtime.Provider, *model); err != nil {
				writeError(w, http.StatusBadRequest, fmt.Sprintf("roles.%s.model: %v", role, err))
				return "", nil, nil, false
			}
		}

		if _, seen := lockFields[runtimeID]; !seen {
			lockFields[runtimeID] = field
		}
		resolved = append(resolved, resolvedRelayTeamTierRole{
			Role:               role,
			SystemKey:          relayTeamRoleSystemKeys[role],
			RuntimeID:          runtimeID,
			RuntimeField:       field,
			Model:              model,
			MaxConcurrentTasks: maxConc,
		})
	}

	locks := make([]relayTeamRuntimeLock, 0, len(lockFields))
	for id, field := range lockFields {
		locks = append(locks, relayTeamRuntimeLock{ID: id, Field: field})
	}
	slices.SortFunc(locks, func(a, b relayTeamRuntimeLock) int {
		return bytes.Compare(a.ID.Bytes[:], b.ID.Bytes[:])
	})

	return tierName, resolved, locks, true
}

// ApplyRelayTeamTier atomically updates runtime, model, and optional
// concurrency bindings across the workspace's built-in 8+2 relay team roles.
// Restricted to human workspace owners/admins. Any validation failure rolls
// back the entire transaction so no half-switched team state is left behind.
func (h *Handler) ApplyRelayTeamTier(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())

	var req applyRelayTeamTierRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	member, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin")
	if !ok {
		return
	}
	tierName, roleUpdates, runtimeLocks, ok := h.resolveRelayTeamTierInputs(w, r, workspaceID, member, req)
	if !ok {
		return
	}

	wsUUID := parseUUID(workspaceID)
	ctx := r.Context()

	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start relay team tier transaction")
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	// Serialize with BootstrapRelayTeam and other tier switches in this workspace.
	if _, err := tx.Exec(ctx,
		"SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
		"relay-team:"+workspaceID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to lock the workspace relay team")
		return
	}

	// Lock distinct runtimes in ascending ID order before touching any agent
	// row, preserving the runtime -> agent lock order required by teardown and
	// access revocation.
	lockedRuntimes := make(map[pgtype.UUID]db.AgentRuntime, len(runtimeLocks))
	for _, lock := range runtimeLocks {
		runtime, err := qtx.LockAgentRuntimeForAccessChange(ctx, lock.ID)
		if err != nil {
			writeError(w, http.StatusBadRequest, lock.Field+": runtime not found in this workspace")
			return
		}
		if !h.acceptRelayTeamRuntime(w, r, member, workspaceID, lock.Field, runtime) {
			return
		}
		lockedRuntimes[lock.ID] = runtime
	}

	updatedRows := make([]db.Agent, 0, len(roleUpdates))
	updatedBySystemKey := make(map[string]db.Agent, len(roleUpdates))
	runtimeChangedIDs := make(map[pgtype.UUID]bool, len(roleUpdates))

	for _, upd := range roleUpdates {
		existing, err := qtx.GetAgentBySystemKey(ctx, db.GetAgentBySystemKeyParams{
			WorkspaceID: wsUUID,
			SystemKey:   pgtype.Text{String: upd.SystemKey, Valid: true},
		})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && existing.ArchivedAt.Valid) {
			writeError(w, http.StatusNotFound, fmt.Sprintf("relay team role %q is not provisioned in this workspace", upd.Role))
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load relay team role")
			return
		}

		targetRuntime := lockedRuntimes[upd.RuntimeID]
		params := db.UpdateAgentParams{
			ID:        existing.ID,
			RuntimeID: upd.RuntimeID,
		}
		if upd.Model != nil {
			if err := h.validateAgentModel(targetRuntime.Provider, *upd.Model); err != nil {
				writeError(w, http.StatusBadRequest, fmt.Sprintf("roles.%s.model: %v", upd.Role, err))
				return
			}
			params.Model = pgtype.Text{String: *upd.Model, Valid: true}
		} else if existing.RuntimeID != upd.RuntimeID &&
			existing.Model.Valid &&
			agent.ModelKnownIncompatibleWithProvider(targetRuntime.Provider, existing.Model.String) {
			// Clear an incompatible foreign model when switching runtimes without
			// specifying a replacement, matching UpdateAgent semantics.
			params.Model = pgtype.Text{String: "", Valid: true}
		}
		if upd.MaxConcurrentTasks != nil {
			params.MaxConcurrentTasks = pgtype.Int4{Int32: *upd.MaxConcurrentTasks, Valid: true}
		}

		modelChanged := params.Model.Valid && params.Model.String != existing.Model.String
		if modelChanged {
			if _, err := qtx.ClearAgentChatSessionResumePointers(ctx, existing.ID); err != nil {
				slog.Warn("apply relay team tier: clear chat resume pointers failed",
					append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(existing.ID), "role", upd.Role)...)
				writeError(w, http.StatusInternalServerError, "failed to clear the agent's previous chat sessions")
				return
			}
		}

		updated, err := qtx.UpdateAgent(ctx, params)
		if err != nil {
			slog.Warn("apply relay team tier: update agent failed",
				append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(existing.ID), "role", upd.Role)...)
			writeError(w, http.StatusInternalServerError, "failed to update relay team role")
			return
		}
		if existing.RuntimeID != updated.RuntimeID {
			runtimeChangedIDs[updated.ID] = true
		}
		updatedRows = append(updatedRows, updated)
		updatedBySystemKey[upd.SystemKey] = updated
	}

	// Collect all live relay team roles in canonical order so callers always
	// receive a consistent snapshot of the 4-role team.
	teamRows := make([]db.Agent, 0, len(relayTeamCanonicalRoles))
	for _, role := range relayTeamCanonicalRoles {
		sysKey := relayTeamRoleSystemKeys[role]
		if updated, ok := updatedBySystemKey[sysKey]; ok {
			teamRows = append(teamRows, updated)
			continue
		}
		row, err := qtx.GetAgentBySystemKey(ctx, db.GetAgentBySystemKeyParams{
			WorkspaceID: wsUUID,
			SystemKey:   pgtype.Text{String: sysKey, Valid: true},
		})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && row.ArchivedAt.Valid) {
			continue
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load relay team")
			return
		}
		teamRows = append(teamRows, row)
	}

	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit relay team tier update")
		return
	}

	for i, row := range updatedRows {
		if !runtimeChangedIDs[row.ID] {
			continue
		}
		h.TaskService.ReconcileAgentStatus(ctx, row.ID)
		if refreshed, err := h.Queries.GetAgent(ctx, row.ID); err == nil {
			updatedRows[i] = refreshed
			updatedBySystemKey[refreshed.SystemKey.String] = refreshed
		}
	}
	for i, row := range teamRows {
		if refreshed, ok := updatedBySystemKey[row.SystemKey.String]; ok {
			teamRows[i] = refreshed
		}
	}

	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	updatedResponses := make([]AgentResponse, 0, len(updatedRows))
	for _, row := range updatedRows {
		resp := h.agentToResponse(row)
		if err := h.enrichAgentResponseWithTargets(ctx, &resp, row.ID); err != nil {
			slog.Warn("apply relay team tier: load invocation targets failed",
				append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(row.ID))...)
			writeError(w, http.StatusInternalServerError, "failed to load agent invocation targets")
			return
		}
		if err := h.attachAgentSkills(ctx, &resp, row.ID); err != nil {
			slog.Warn("apply relay team tier: load agent skills failed",
				append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(row.ID))...)
			writeError(w, http.StatusInternalServerError, "failed to load agent skills")
			return
		}
		h.publish(protocol.EventAgentStatus, workspaceID, actorType, actorID, map[string]any{
			"agent": broadcastAgentResponse(resp),
		})
		h.redactAgentMutationResponse(r, row, actorType, userID, &resp)
		if h.composioMCPAppsEnabled(ctx) && !h.requestIsUser(r, row.OwnerID) {
			redactComposioToolkitAllowlist(&resp)
		}
		updatedResponses = append(updatedResponses, resp)
	}

	teamResponses := make([]AgentResponse, 0, len(teamRows))
	updatedRespByID := make(map[string]AgentResponse, len(updatedResponses))
	for _, resp := range updatedResponses {
		updatedRespByID[resp.ID] = resp
	}
	for _, row := range teamRows {
		if existing, ok := updatedRespByID[uuidToString(row.ID)]; ok {
			teamResponses = append(teamResponses, existing)
			continue
		}
		resp := h.agentToResponse(row)
		h.redactAgentMutationResponse(r, row, actorType, userID, &resp)
		if h.composioMCPAppsEnabled(ctx) && !h.requestIsUser(r, row.OwnerID) {
			redactComposioToolkitAllowlist(&resp)
		}
		teamResponses = append(teamResponses, resp)
	}

	slog.Info("relay team tier applied", append(logger.RequestAttrs(r),
		"workspace_id", workspaceID,
		"tier_name", tierName,
		"updated_count", len(updatedResponses),
	)...)

	writeJSON(w, http.StatusOK, ApplyRelayTeamTierResponse{
		TierName:      tierName,
		UpdatedAgents: updatedResponses,
		Agents:        teamResponses,
	})
}

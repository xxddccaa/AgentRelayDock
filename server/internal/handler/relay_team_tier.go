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

type preparedRelayTeamTierUpdate struct {
	Update        resolvedRelayTeamTierRole
	Existing      db.Agent
	TargetRuntime db.AgentRuntime
	ModelParam    pgtype.Text
	ModelChanged  bool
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

func resolveTierModelParam(
	existing db.Agent, targetRuntime db.AgentRuntime, requested *string,
) (pgtype.Text, bool, error) {
	if requested != nil {
		if agent.ModelKnownIncompatibleWithProvider(targetRuntime.Provider, *requested) {
			return pgtype.Text{}, false, fmt.Errorf("model %q is not valid for a %q runtime", *requested, targetRuntime.Provider)
		}
		param := pgtype.Text{String: *requested, Valid: true}
		return param, param.String != existing.Model.String, nil
	}
	if existing.RuntimeID != targetRuntime.ID &&
		existing.Model.Valid &&
		agent.ModelKnownIncompatibleWithProvider(targetRuntime.Provider, existing.Model.String) {
		// Clear an incompatible foreign model when switching runtimes without
		// specifying a replacement, matching UpdateAgent semantics.
		param := pgtype.Text{String: "", Valid: true}
		return param, param.String != existing.Model.String, nil
	}
	return pgtype.Text{}, false, nil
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

	// Lock order across the batch:
	//   1. runtimes (FOR NO KEY UPDATE, ascending ID)
	//   2. chat_session rows for affected agents (FOR UPDATE, ascending agent ID, ORDER BY id)
	//   3. agent rows (FOR UPDATE, ascending agent ID)
	//   4. task / session writes via ReassignPendingAgentTasksToRuntime / RetireAgentSessionsForModelChange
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

	prepared := make([]preparedRelayTeamTierUpdate, 0, len(roleUpdates))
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
		if targetRuntime.Visibility == "private" && !service.RuntimeAllowsUser(targetRuntime, existing.OwnerID) {
			writeError(w, http.StatusForbidden, "the agent owner does not have access to this runtime")
			return
		}

		modelParam, modelChanged, err := resolveTierModelParam(existing, targetRuntime, upd.Model)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("roles.%s.model: %v", upd.Role, err))
			return
		}

		prepared = append(prepared, preparedRelayTeamTierUpdate{
			Update:        upd,
			Existing:      existing,
			TargetRuntime: targetRuntime,
			ModelParam:    modelParam,
			ModelChanged:  modelChanged,
		})
	}

	// Sort affected roles by ascending agent ID before locking chat sessions and
	// agent rows so concurrent multi-role updates never invert row lock order.
	sortedPrepared := slices.Clone(prepared)
	slices.SortFunc(sortedPrepared, func(a, b preparedRelayTeamTierUpdate) int {
		return bytes.Compare(a.Existing.ID.Bytes[:], b.Existing.ID.Bytes[:])
	})

	chatSessionsLocked := make(map[pgtype.UUID]bool, len(sortedPrepared))
	for _, item := range sortedPrepared {
		if !item.ModelChanged {
			continue
		}
		if _, err := qtx.LockChatSessionsByAgent(ctx, item.Existing.ID); err != nil {
			slog.Warn("apply relay team tier: lock agent chat sessions failed",
				append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(item.Existing.ID), "role", item.Update.Role)...)
			writeError(w, http.StatusInternalServerError, "failed to lock the agent's previous sessions")
			return
		}
		chatSessionsLocked[item.Existing.ID] = true
	}

	lockedAgents := make(map[pgtype.UUID]db.Agent, len(sortedPrepared))
	for _, item := range sortedPrepared {
		locked, err := qtx.GetAgentForUpdate(ctx, item.Existing.ID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to lock relay team role")
			return
		}
		if locked.ArchivedAt.Valid {
			writeError(w, http.StatusNotFound, fmt.Sprintf("relay team role %q is not provisioned in this workspace", item.Update.Role))
			return
		}
		if item.TargetRuntime.Visibility == "private" && !service.RuntimeAllowsUser(item.TargetRuntime, locked.OwnerID) {
			writeError(w, http.StatusForbidden, "the agent owner does not have access to this runtime")
			return
		}
		lockedAgents[item.Existing.ID] = locked
	}

	updatedBySystemKey := make(map[string]db.Agent, len(prepared))
	runtimeChangedIDs := make(map[pgtype.UUID]bool, len(prepared))
	pendingMovedTo := make(map[pgtype.UUID]bool, len(prepared))
	capChangedRuntimes := make(map[pgtype.UUID]bool, len(prepared))

	for _, item := range prepared {
		upd := item.Update
		locked := lockedAgents[item.Existing.ID]
		targetRuntime := item.TargetRuntime

		modelParam, modelChanged, err := resolveTierModelParam(locked, targetRuntime, upd.Model)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("roles.%s.model: %v", upd.Role, err))
			return
		}
		// Never clear chat resume pointers unless chat_session rows were locked
		// before agent rows above.
		if modelChanged && !chatSessionsLocked[locked.ID] {
			writeError(w, http.StatusConflict, "the agent changed while switching tiers; please retry")
			return
		}

		runtimeChanged := locked.RuntimeID != upd.RuntimeID
		if runtimeChanged {
			reassignment, err := qtx.ReassignPendingAgentTasksToRuntime(ctx, db.ReassignPendingAgentTasksToRuntimeParams{
				AgentID:      locked.ID,
				NewRuntimeID: upd.RuntimeID,
			})
			if err != nil {
				slog.Warn("apply relay team tier: reassign pending tasks failed",
					append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(locked.ID), "role", upd.Role)...)
				writeError(w, http.StatusInternalServerError, "failed to move queued tasks to the new runtime")
				return
			}
			if !reassignment.FenceOk {
				writeError(w, http.StatusConflict, "the agent or runtime was removed while switching runtimes")
				return
			}
			pendingMovedTo[upd.RuntimeID] = true
		}

		bindsModel := modelChanged || runtimeChanged
		if bindsModel {
			if _, err := qtx.RetireAgentSessionsForModelChange(ctx, db.RetireAgentSessionsForModelChangeParams{
				AgentID:       locked.ID,
				IncludeActive: modelChanged,
			}); err != nil {
				slog.Warn("apply relay team tier: retire agent sessions failed",
					append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(locked.ID), "role", upd.Role)...)
				writeError(w, http.StatusInternalServerError, "failed to retire the agent's previous sessions")
				return
			}
			if modelChanged {
				if _, err := qtx.ClearAgentChatSessionResumePointers(ctx, locked.ID); err != nil {
					slog.Warn("apply relay team tier: clear chat resume pointers failed",
						append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(locked.ID), "role", upd.Role)...)
					writeError(w, http.StatusInternalServerError, "failed to clear the agent's previous chat sessions")
					return
				}
			}
		}

		params := db.UpdateAgentParams{
			ID:          locked.ID,
			RuntimeID:   upd.RuntimeID,
			RuntimeMode: pgtype.Text{String: targetRuntime.RuntimeMode, Valid: true},
			Model:       modelParam,
		}
		if upd.MaxConcurrentTasks != nil {
			params.MaxConcurrentTasks = pgtype.Int4{Int32: *upd.MaxConcurrentTasks, Valid: true}
		}

		updated, err := qtx.UpdateAgent(ctx, params)
		if err != nil {
			slog.Warn("apply relay team tier: update agent failed",
				append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(locked.ID), "role", upd.Role)...)
			writeError(w, http.StatusInternalServerError, "failed to update relay team role")
			return
		}
		if runtimeChanged {
			runtimeChangedIDs[updated.ID] = true
		}
		if upd.MaxConcurrentTasks != nil && int32(*upd.MaxConcurrentTasks) != locked.MaxConcurrentTasks && updated.RuntimeID.Valid {
			capChangedRuntimes[updated.RuntimeID] = true
		}
		updatedBySystemKey[upd.SystemKey] = updated
	}

	// Build updatedRows in canonical role order for deterministic responses.
	updatedRows := make([]db.Agent, 0, len(roleUpdates))
	for _, upd := range roleUpdates {
		updatedRows = append(updatedRows, updatedBySystemKey[upd.SystemKey])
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

	if h.TaskService != nil {
		for rtID := range pendingMovedTo {
			h.TaskService.NotifyRuntimeMayHaveWork(rtID)
		}
		for rtID := range capChangedRuntimes {
			if !pendingMovedTo[rtID] {
				h.TaskService.NotifyRuntimeCapacityChanged(rtID)
			}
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
	}
	for i, row := range teamRows {
		if refreshed, ok := updatedBySystemKey[row.SystemKey.String]; ok {
			teamRows[i] = refreshed
		}
	}

	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	updatedResponses := make([]AgentResponse, 0, len(updatedRows))
	for _, row := range updatedRows {
		resp, ok := h.buildEnrichedRelayTierAgentResponse(w, r, row)
		if !ok {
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
		resp, ok := h.buildEnrichedRelayTierAgentResponse(w, r, row)
		if !ok {
			return
		}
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

func (h *Handler) buildEnrichedRelayTierAgentResponse(
	w http.ResponseWriter, r *http.Request, row db.Agent,
) (AgentResponse, bool) {
	ctx := r.Context()
	resp := h.agentToResponse(row)
	if err := h.enrichAgentResponseWithTargets(ctx, &resp, row.ID); err != nil {
		slog.Warn("apply relay team tier: load invocation targets failed",
			append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(row.ID))...)
		writeError(w, http.StatusInternalServerError, "failed to load agent invocation targets")
		return AgentResponse{}, false
	}
	if err := h.attachAgentSkills(ctx, &resp, row.ID); err != nil {
		slog.Warn("apply relay team tier: load agent skills failed",
			append(logger.RequestAttrs(r), "error", err, "agent_id", uuidToString(row.ID))...)
		writeError(w, http.StatusInternalServerError, "failed to load agent skills")
		return AgentResponse{}, false
	}
	return resp, true
}

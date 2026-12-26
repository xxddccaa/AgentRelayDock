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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/agentconfig"
	"github.com/multica-ai/multica/server/internal/logger"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/pkg/agent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// Product-owned fields of a relay team member. The prompt itself lives on the
// row (there is no system instruction layer for these agents), so a workspace
// may edit it and the bootstrap never writes it back over a live agent.
const (
	relayTeamAgentVisibility     = "private"
	relayTeamAgentPermissionMode = "private"
	relayTeamAgentRuntimeMode    = "local"
	relayTeamAgentMaxConcurrency = 1
	relayTeamMinConcurrency      = int(agentconfig.MinMaxConcurrentTasks)
	relayTeamMaxConcurrency      = int(agentconfig.MaxMaxConcurrentTasks)
)

type relayTeamBootstrapRequest struct {
	CoderRuntimeID      string `json:"coder_runtime_id"`
	ReviewerRuntimeID   string `json:"reviewer_runtime_id"`
	LeadRuntimeID       string `json:"lead_runtime_id"`
	ManagerRuntimeID    string `json:"manager_runtime_id"`
	CoderModel          string `json:"coder_model"`
	ReviewerModel       string `json:"reviewer_model"`
	LeadModel           string `json:"lead_model"`
	ManagerModel        string `json:"manager_model"`
	CoderConcurrency    int    `json:"coder_concurrency"`
	ReviewerConcurrency int    `json:"reviewer_concurrency"`
	Language            string `json:"language"`
}

type relayTeamBootstrapResponse struct {
	CreatedAgents  []AgentResponse `json:"created_agents"`
	ExistingAgents []AgentResponse `json:"existing_agents"`
	Squad          SquadResponse   `json:"squad"`
	SquadCreated   bool            `json:"squad_created"`
}

// relayTeamRoleBinding is the runtime and model one preset role is bound to.
type relayTeamRoleBinding struct {
	Runtime            db.AgentRuntime
	Model              string
	MaxConcurrentTasks int32
	// Field names the request field the runtime came from, so a refusal points
	// at the one the caller sent.
	Field string
}

// GetRelayTeamPresets returns the role presets the manual agent creation page
// offers, so the prompts exist in exactly one place.
func (h *Handler) GetRelayTeamPresets(w http.ResponseWriter, r *http.Request) {
	workspaceID := ctxWorkspaceID(r.Context())
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"presets": relayTeamSpecs(r.URL.Query().Get("language")),
	})
}

// BootstrapRelayTeam provisions the built-in 8+2 relay team and its default
// squad, filling only the slots that are missing.
//
// Every role is keyed by system_key, so the call is idempotent per workspace:
// a live member is returned untouched, with whatever instructions, runtime and
// model its workspace gave it. An archived member is re-created from the
// preset — unlike Mika, whose bootstrap refuses to provision past an archived
// row.
func (h *Handler) BootstrapRelayTeam(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())

	var req relayTeamBootstrapRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	// The team carries a management_enabled agent, and every other writer of
	// that flag is owner/admin-only. The management MCP requires the agent's
	// owner to be a workspace owner/admin, so a member's Management AI would
	// answer 403 to every tool call.
	member, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin")
	if !ok {
		return
	}
	bindings, ok := h.resolveRelayTeamBindings(w, r, workspaceID, member, req)
	if !ok {
		return
	}

	wsUUID := parseUUID(workspaceID)
	ownerUUID := parseUUID(userID)
	ctx := r.Context()

	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start relay team transaction")
		return
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	// Serialize provisioning per workspace. The slot check below is not
	// protected by a unique index — agent_system_identity_unique keys on
	// (workspace_id, owner_id, runtime_id, system_key) — so two members
	// bootstrapping at the same moment would both insert every role.
	if _, err := tx.Exec(ctx,
		"SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
		"relay-team:"+workspaceID,
	); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to lock the workspace relay team")
		return
	}
	if !h.lockRelayTeamRuntimes(w, r, qtx, workspaceID, member, relayTeamSpecs(req.Language), bindings) {
		return
	}

	var created, existing []db.Agent
	byRole := make(map[string]db.Agent, 4)
	for _, spec := range relayTeamSpecs(req.Language) {
		binding, known := bindings[spec.Role]
		if !known {
			// The preset table gained a role this handler has no request
			// fields for; binding it to a zero UUID would fail the insert
			// with a foreign key error instead of naming the cause.
			writeError(w, http.StatusInternalServerError, "relay team role "+spec.Role+" has no runtime binding")
			return
		}
		row, wasCreated, ok := h.resolveRelayTeamRole(w, r, qtx, wsUUID, ownerUUID, spec, binding)
		if !ok {
			return
		}
		byRole[spec.Role] = row
		if wasCreated {
			created = append(created, row)
		} else {
			existing = append(existing, row)
		}
	}

	squad, squadCreated, ok := h.ensureRelayTeamSquad(w, r, qtx, wsUUID, ownerUUID, req.Language, byRole)
	if !ok {
		return
	}

	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit relay team")
		return
	}
	slog.Info("relay team bootstrapped", append(logger.RequestAttrs(r),
		"workspace_id", workspaceID,
		"created_agents", len(created),
		"squad_created", squadCreated,
	)...)

	// A new row starts at 'offline'. Every runtime was online under its lock a
	// moment ago, so each member is reconciled to 'idle' as CreateAgent and the
	// Mika bootstrap do, and the response and broadcast report that instead of
	// the column default.
	for i, row := range created {
		h.TaskService.ReconcileAgentStatus(ctx, row.ID)
		if refreshed, err := h.Queries.GetAgent(ctx, row.ID); err == nil {
			created[i] = refreshed
		}
	}

	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	resp := relayTeamBootstrapResponse{
		CreatedAgents:  h.relayTeamAgentResponses(r, created, actorType, userID),
		ExistingAgents: h.relayTeamAgentResponses(r, existing, actorType, userID),
		SquadCreated:   squadCreated,
	}
	squadResp, err := h.squadToResponseWithPreview(ctx, squad)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load squad member preview")
		return
	}
	resp.Squad = squadResp

	// Announced only after the commit: every client-visible agent list is
	// stale until it hears about the new rows, and a rolled-back attempt must
	// not leave subscribers holding agents that do not exist.
	for _, row := range created {
		h.publish(protocol.EventAgentCreated, workspaceID, actorType, actorID, map[string]any{
			"agent": broadcastAgentResponse(h.agentToResponse(row)),
		})
	}
	if squadCreated {
		h.publish(protocol.EventSquadCreated, workspaceID, actorType, actorID, map[string]any{"squad": squadResp})
	}
	writeJSON(w, http.StatusOK, resp)
}

// resolveRelayTeamConcurrency validates an optional role concurrency override.
// Zero (omitted) keeps the default concurrency of 1; values outside 1..100 are rejected.
func resolveRelayTeamConcurrency(field string, value int) (int32, error) {
	if value == 0 {
		return relayTeamAgentMaxConcurrency, nil
	}
	if value < relayTeamMinConcurrency || value > relayTeamMaxConcurrency {
		return 0, fmt.Errorf("%s must be between %d and %d", field, relayTeamMinConcurrency, relayTeamMaxConcurrency)
	}
	return int32(value), nil
}

// resolveRelayTeamBindings turns the request into one validated runtime and
// model per preset role. The coder runtime is the only required one; the other
// roles run on it unless the caller names another.
func (h *Handler) resolveRelayTeamBindings(
	w http.ResponseWriter, r *http.Request, workspaceID string, member db.Member, req relayTeamBootstrapRequest,
) (map[string]relayTeamRoleBinding, bool) {
	coderRuntimeID, ok := parseUUIDOrBadRequest(w, req.CoderRuntimeID, "coder_runtime_id")
	if !ok {
		return nil, false
	}
	coderConcurrency, err := resolveRelayTeamConcurrency("coder_concurrency", req.CoderConcurrency)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, false
	}
	reviewerConcurrency, err := resolveRelayTeamConcurrency("reviewer_concurrency", req.ReviewerConcurrency)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return nil, false
	}
	inputs := []struct {
		role               string
		field              string
		runtimeID          string
		model              string
		maxConcurrentTasks int32
	}{
		{"manager", "manager_runtime_id", req.ManagerRuntimeID, req.ManagerModel, relayTeamAgentMaxConcurrency},
		{"coder", "coder_runtime_id", req.CoderRuntimeID, req.CoderModel, coderConcurrency},
		{"reviewer", "reviewer_runtime_id", req.ReviewerRuntimeID, req.ReviewerModel, reviewerConcurrency},
		{"lead", "lead_runtime_id", req.LeadRuntimeID, req.LeadModel, relayTeamAgentMaxConcurrency},
	}

	bindings := make(map[string]relayTeamRoleBinding, len(inputs))
	runtimes := make(map[pgtype.UUID]db.AgentRuntime, len(inputs))
	for _, in := range inputs {
		runtimeID, field := coderRuntimeID, "coder_runtime_id"
		if strings.TrimSpace(in.runtimeID) != "" {
			field = in.field
			if runtimeID, ok = parseUUIDOrBadRequest(w, in.runtimeID, in.field); !ok {
				return nil, false
			}
		}
		runtime, cached := runtimes[runtimeID]
		if !cached {
			var ok bool
			if runtime, ok = h.resolveRelayTeamRuntime(w, r, workspaceID, member, field, runtimeID); !ok {
				return nil, false
			}
			runtimes[runtimeID] = runtime
		}
		model := strings.TrimSpace(in.model)
		if err := h.validateAgentModel(runtime.Provider, model); err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("%s_model: %v", in.role, err))
			return nil, false
		}
		bindings[in.role] = relayTeamRoleBinding{
			Runtime:            runtime,
			Model:              model,
			MaxConcurrentTasks: in.maxConcurrentTasks,
			Field:              field,
		}
	}
	return bindings, true
}

// resolveRelayTeamRuntime reads one runtime outside the transaction, to reject
// a bad request before any lock is taken. The authoritative check is
// lockRelayTeamRuntimes.
func (h *Handler) resolveRelayTeamRuntime(
	w http.ResponseWriter, r *http.Request, workspaceID string, member db.Member, field string, runtimeID pgtype.UUID,
) (db.AgentRuntime, bool) {
	runtime, err := h.getAgentRuntime(r.Context(), obsmetrics.RuntimeLookupSourceRuntimeAPI, runtimeID)
	if err != nil {
		writeError(w, http.StatusBadRequest, field+": runtime not found in this workspace")
		return db.AgentRuntime{}, false
	}
	if !h.acceptRelayTeamRuntime(w, r, member, workspaceID, field, runtime) {
		return db.AgentRuntime{}, false
	}
	return runtime, true
}

// acceptRelayTeamRuntime writes the refusal and reports false when this runtime
// cannot carry a relay team member for the caller.
func (h *Handler) acceptRelayTeamRuntime(
	w http.ResponseWriter, r *http.Request, member db.Member, workspaceID, field string, runtime db.AgentRuntime,
) bool {
	if uuidToString(runtime.WorkspaceID) != workspaceID {
		writeError(w, http.StatusBadRequest, field+": runtime not found in this workspace")
		return false
	}
	// The Qoder bridge takes the agent to run from
	// runtime_config.qoder_agent_id, and a bootstrap always writes an empty
	// runtime_config, so every member created here would fail its first run.
	if runtime.Provider == "qoder_cloud" {
		writeError(w, http.StatusBadRequest, field+": qoder_cloud runtimes require a qoder_agent_id and cannot be used to bootstrap the relay team")
		return false
	}
	if !h.canUseRuntimeForAgent(r, member, runtime) {
		writeError(w, http.StatusForbidden, field+": you cannot bind an agent to this runtime")
		return false
	}
	// A team provisioned on an offline machine looks provisioned and then
	// silently never runs, so the caller is told now rather than at the first
	// relay hand-off.
	if runtime.Status != "online" {
		writeError(w, http.StatusBadRequest, field+": runtime is offline")
		return false
	}
	return true
}

// relayTeamRuntimeLock is one distinct runtime to lock, with the request field
// that named it.
type relayTeamRuntimeLock struct {
	ID    pgtype.UUID
	Field string
}

// relayTeamRuntimeLocks lists the distinct runtimes the team will bind to, in
// ascending ID order.
//
// The order is the one a profile delete locks its runtimes in
// (ListAgentRuntimeIDsByProfile, ORDER BY id). Taking two runtimes of one
// profile in preset order instead let a bootstrap hold the higher ID while a
// profile delete held the lower one, and Postgres killed one with 40P01.
func relayTeamRuntimeLocks(specs []relayTeamRoleSpec, bindings map[string]relayTeamRoleBinding) []relayTeamRuntimeLock {
	fields := make(map[pgtype.UUID]string, len(bindings))
	for _, spec := range specs {
		binding, known := bindings[spec.Role]
		if !known {
			continue
		}
		if _, seen := fields[binding.Runtime.ID]; !seen {
			fields[binding.Runtime.ID] = binding.Field
		}
	}
	locks := make([]relayTeamRuntimeLock, 0, len(fields))
	for id, field := range fields {
		locks = append(locks, relayTeamRuntimeLock{ID: id, Field: field})
	}
	slices.SortFunc(locks, func(a, b relayTeamRuntimeLock) int {
		return bytes.Compare(a.ID.Bytes[:], b.ID.Bytes[:])
	})
	return locks
}

// lockRelayTeamRuntimes takes the access-change lock on every distinct runtime
// the team will bind to and re-checks it under that lock, before any agent row
// is read or written.
//
// Access revocation takes the same lock and teardown takes it as FOR UPDATE, so
// holding it here means a revocation either lands before this read or waits and
// then finds the new agents in its expected-ID check. Locking the runtimes
// before the agents also keeps the order runtime -> agent that teardown and
// revocation use; reviving in the other order deadlocked with a teardown of the
// runtime the member was being moved onto. FOR NO KEY UPDATE lets the KEY SHARE
// of a concurrent task insert through.
func (h *Handler) lockRelayTeamRuntimes(
	w http.ResponseWriter, r *http.Request, qtx *db.Queries,
	workspaceID string, member db.Member, specs []relayTeamRoleSpec, bindings map[string]relayTeamRoleBinding,
) bool {
	for _, lock := range relayTeamRuntimeLocks(specs, bindings) {
		runtime, err := qtx.LockAgentRuntimeForAccessChange(r.Context(), lock.ID)
		if err != nil {
			writeError(w, http.StatusBadRequest, lock.Field+": runtime not found in this workspace")
			return false
		}
		if !h.acceptRelayTeamRuntime(w, r, member, workspaceID, lock.Field, runtime) {
			return false
		}
	}
	return true
}

// validateAgentModel rejects a pinned model that belongs to another provider
// family than the runtime it would run on. It is the same check UpdateAgent
// applies when an agent moves between runtimes; unknown and custom model
// strings are left alone.
func (h *Handler) validateAgentModel(provider, model string) error {
	if !agent.ModelKnownIncompatibleWithProvider(provider, model) {
		return nil
	}
	return fmt.Errorf("model %q is not valid for a %q runtime", model, provider)
}

// resolveRelayTeamRole returns the workspace's agent for one role: the live
// one if it exists, otherwise the preset written into the slot — a new row, or
// the archived row revived and reset. The bool pair is (created, ok); when ok
// is false the error response is already written.
func (h *Handler) resolveRelayTeamRole(
	w http.ResponseWriter, r *http.Request, qtx *db.Queries,
	workspaceID, ownerID pgtype.UUID, spec relayTeamRoleSpec, binding relayTeamRoleBinding,
) (db.Agent, bool, bool) {
	ctx := r.Context()
	model := pgtype.Text{String: binding.Model, Valid: binding.Model != ""}

	existing, err := qtx.GetAgentBySystemKey(ctx, db.GetAgentBySystemKeyParams{
		WorkspaceID: workspaceID,
		SystemKey:   pgtype.Text{String: spec.SystemKey, Valid: true},
	})
	switch {
	case err == nil && !existing.ArchivedAt.Valid:
		return existing, false, true
	case err != nil && !errors.Is(err, pgx.ErrNoRows):
		writeError(w, http.StatusInternalServerError, "failed to look up the workspace relay team")
		return db.Agent{}, false, false
	}

	var row db.Agent
	if err == nil {
		modelChanged := strings.TrimSpace(existing.Model.String) != strings.TrimSpace(model.String)
		runtimeChanged := existing.RuntimeID != binding.Runtime.ID
		bindsModel := modelChanged || runtimeChanged
		if modelChanged {
			// Sessions before the agent row: the normal chat order is
			// chat_session -> agent/task, so taking them after the revive UPDATE
			// would deadlock a concurrent send holding one.
			if _, err := qtx.LockChatSessionsByAgent(ctx, existing.ID); err != nil {
				slog.Warn("revive relay team agent: lock chat sessions failed", append(logger.RequestAttrs(r),
					"error", err, "workspace_id", uuidToString(workspaceID), "system_key", spec.SystemKey)...)
				writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
				return db.Agent{}, false, false
			}
		}
		row, err = qtx.ReviveRelayTeamAgent(ctx, db.ReviveRelayTeamAgentParams{
			Name:               spec.Name,
			Description:        spec.Description,
			Instructions:       spec.Instructions,
			RuntimeMode:        relayTeamAgentRuntimeMode,
			RuntimeID:          binding.Runtime.ID,
			Model:              model,
			Visibility:         relayTeamAgentVisibility,
			PermissionMode:     relayTeamAgentPermissionMode,
			MaxConcurrentTasks: binding.MaxConcurrentTasks,
			OwnerID:            ownerID,
			ManagementEnabled:  spec.ManagementEnabled,
			ID:                 existing.ID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return h.relayTeamRoleAfterLostRevive(w, r, qtx, workspaceID, spec.SystemKey)
		}
		if err == nil {
			if bindsModel {
				if _, err := qtx.RetireAgentSessionsForModelChange(ctx, db.RetireAgentSessionsForModelChangeParams{
					AgentID:       existing.ID,
					IncludeActive: modelChanged,
				}); err != nil {
					slog.Warn("revive relay team agent: retire sessions failed", append(logger.RequestAttrs(r),
						"error", err, "workspace_id", uuidToString(workspaceID), "system_key", spec.SystemKey)...)
					writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
					return db.Agent{}, false, false
				}
			}
			if modelChanged {
				if _, err := qtx.ClearAgentChatSessionResumePointers(ctx, existing.ID); err != nil {
					slog.Warn("revive relay team agent: clear chat resume pointers failed", append(logger.RequestAttrs(r),
						"error", err, "workspace_id", uuidToString(workspaceID), "system_key", spec.SystemKey)...)
					writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
					return db.Agent{}, false, false
				}
			}
			// Attachments are rows, not columns, so the revive cannot reset
			// them. Left in place, the previous owner's skills and MCP servers
			// would run under the new owner, and their connected-app grant
			// would apply to the new owner's accounts.
			for _, clear := range []func() error{
				func() error { return qtx.RemoveAllAgentSkills(ctx, existing.ID) },
				func() error {
					return qtx.DeleteAgentAppsExcept(ctx, db.DeleteAgentAppsExceptParams{AgentID: existing.ID, Keep: []string{}})
				},
				func() error { return qtx.RemoveAllAgentMcpServers(ctx, existing.ID) },
			} {
				if err := clear(); err != nil {
					slog.Warn("clear relay team agent attachments failed", append(logger.RequestAttrs(r),
						"error", err, "workspace_id", uuidToString(workspaceID), "system_key", spec.SystemKey)...)
					writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
					return db.Agent{}, false, false
				}
			}
		}
	} else {
		row, err = qtx.CreateRelayTeamAgent(ctx, db.CreateRelayTeamAgentParams{
			WorkspaceID:        workspaceID,
			Name:               spec.Name,
			Description:        spec.Description,
			RuntimeMode:        relayTeamAgentRuntimeMode,
			RuntimeID:          binding.Runtime.ID,
			Model:              model,
			Visibility:         relayTeamAgentVisibility,
			PermissionMode:     relayTeamAgentPermissionMode,
			MaxConcurrentTasks: binding.MaxConcurrentTasks,
			OwnerID:            ownerID,
			Instructions:       spec.Instructions,
			SystemKey:          pgtype.Text{String: spec.SystemKey, Valid: true},
			ManagementEnabled:  spec.ManagementEnabled,
		})
	}
	if err != nil {
		// The role names are product-owned, so a collision means a workspace
		// agent already holds the name; say which one instead of failing with
		// a bare constraint error.
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "agent_workspace_name_unique" {
			writeError(w, http.StatusConflict, fmt.Sprintf("an agent named %q already exists in this workspace", spec.Name))
			return db.Agent{}, false, false
		}
		slog.Warn("create relay team agent failed", append(logger.RequestAttrs(r),
			"error", err, "workspace_id", uuidToString(workspaceID), "system_key", spec.SystemKey)...)
		writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
		return db.Agent{}, false, false
	}
	return row, true, true
}

// relayTeamRoleAfterLostRevive resolves a slot whose guarded revive matched no
// row. That is what a RestoreAgent committed between the lookup and the revive
// leaves behind: the member is live again, so it is returned like any other
// live member instead of failing a bootstrap that did nothing wrong.
func (h *Handler) relayTeamRoleAfterLostRevive(
	w http.ResponseWriter, r *http.Request, qtx *db.Queries, workspaceID pgtype.UUID, systemKey string,
) (db.Agent, bool, bool) {
	row, err := qtx.GetAgentBySystemKey(r.Context(), db.GetAgentBySystemKeyParams{
		WorkspaceID: workspaceID,
		SystemKey:   pgtype.Text{String: systemKey, Valid: true},
	})
	if err != nil || row.ArchivedAt.Valid {
		slog.Warn("relay team slot changed during revive", append(logger.RequestAttrs(r),
			"error", err, "workspace_id", uuidToString(workspaceID), "system_key", systemKey)...)
		writeError(w, http.StatusInternalServerError, "failed to create the relay team agent")
		return db.Agent{}, false, false
	}
	return row, false, true
}

// ensureRelayTeamSquad returns the unarchived squad led by the team's lead,
// creating it with the coder and reviewer as members when there is none.
func (h *Handler) ensureRelayTeamSquad(
	w http.ResponseWriter, r *http.Request, qtx *db.Queries,
	workspaceID, creatorID pgtype.UUID, language string, byRole map[string]db.Agent,
) (db.Squad, bool, bool) {
	ctx := r.Context()
	lead := byRole["lead"]

	squads, err := qtx.ListSquads(ctx, workspaceID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list squads")
		return db.Squad{}, false, false
	}
	for _, squad := range squads {
		if squad.LeaderID == lead.ID {
			return squad, false, true
		}
	}

	squad, err := qtx.CreateSquad(ctx, db.CreateSquadParams{
		WorkspaceID: workspaceID,
		Name:        relayTeamSquadName(language),
		Description: relayTeamSquadDescription(language),
		LeaderID:    lead.ID,
		CreatorID:   creatorID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create the relay team squad")
		return db.Squad{}, false, false
	}
	for _, member := range []struct {
		role  string
		agent db.Agent
	}{
		{"leader", lead},
		{"coder", byRole["coder"]},
		{"reviewer", byRole["reviewer"]},
	} {
		_, err := qtx.AddSquadMember(ctx, db.AddSquadMemberParams{
			SquadID:    squad.ID,
			MemberType: "agent",
			MemberID:   member.agent.ID,
			Role:       member.role,
		})
		// A membership that is already there is the state this call wants.
		if err != nil && !isUniqueViolation(err) {
			writeError(w, http.StatusInternalServerError, "failed to add the relay team squad member")
			return db.Squad{}, false, false
		}
	}
	return squad, true, true
}

func (h *Handler) relayTeamAgentResponses(r *http.Request, rows []db.Agent, actorType, userID string) []AgentResponse {
	out := make([]AgentResponse, 0, len(rows))
	for _, row := range rows {
		resp := h.agentToResponse(row)
		// A live member may belong to another member, so the response carries
		// the same read rules as GET /api/agents/{id}.
		h.redactAgentMutationResponse(r, row, actorType, userID, &resp)
		out = append(out, resp)
	}
	return out
}

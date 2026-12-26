package handler

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

const (
	modelProfileMaxModelLen     = 256
	modelProfileMaxSpeedNoteLen = 200
	modelProfileMaxTextLen      = 1000
	modelProfileMaxQuotaNoteLen = 500
	modelProfileMinPriority     = -100
	modelProfileMaxPriority     = 100
	modelProfileMinSteer        = 1
	modelProfileMaxSteer        = 1000
	modelProfileMinEscalate     = 1
	modelProfileMaxEscalate     = 2000
)

var (
	modelProfileSpeedTiers     = map[string]bool{"": true, "fast": true, "balanced": true, "slow": true}
	modelProfileReasoningTiers = map[string]bool{"": true, "light": true, "standard": true, "deep": true}
	modelProfileBestRoles      = map[string]bool{
		"coding": true, "review": true, "lead": true, "management": true, "research": true, "audit": true,
	}
)

// ModelProfileResponse is the model personality profile clients render.
// QuotaNote is blanked for plain members and machine credentials because it
// may carry private quota policy notes.
type ModelProfileResponse struct {
	ID                     string   `json:"id"`
	WorkspaceID            string   `json:"workspace_id"`
	RuntimeID              *string  `json:"runtime_id"`
	Model                  string   `json:"model"`
	SpeedTier              string   `json:"speed_tier"`
	SpeedNote              string   `json:"speed_note"`
	ReasoningTier          string   `json:"reasoning_tier"`
	BestRoles              []string `json:"best_roles"`
	Personality            string   `json:"personality"`
	Strengths              string   `json:"strengths"`
	Weaknesses             string   `json:"weaknesses"`
	QuotaNote              string   `json:"quota_note"`
	AvoidByDefault         bool     `json:"avoid_by_default"`
	Priority               int32    `json:"priority"`
	SteerAfterToolCalls    *int32   `json:"steer_after_tool_calls"`
	EscalateAfterToolCalls *int32   `json:"escalate_after_tool_calls"`
	UpdatedByActorType     *string  `json:"updated_by_actor_type"`
	UpdatedByActorID       *string  `json:"updated_by_actor_id"`
	CreatedAt              string   `json:"created_at"`
	UpdatedAt              string   `json:"updated_at"`
}

type modelProfileUpsertRequest struct {
	RuntimeID              json.RawMessage `json:"runtime_id"`
	Model                  string          `json:"model"`
	SpeedTier              string          `json:"speed_tier"`
	SpeedNote              string          `json:"speed_note"`
	ReasoningTier          string          `json:"reasoning_tier"`
	BestRoles              []string        `json:"best_roles"`
	Personality            string          `json:"personality"`
	Strengths              string          `json:"strengths"`
	Weaknesses             string          `json:"weaknesses"`
	QuotaNote              string          `json:"quota_note"`
	AvoidByDefault         bool            `json:"avoid_by_default"`
	Priority               *int32          `json:"priority"`
	SteerAfterToolCalls    *int32          `json:"steer_after_tool_calls"`
	EscalateAfterToolCalls *int32          `json:"escalate_after_tool_calls"`
}

type modelProfileValues struct {
	model                  string
	speedTier              string
	speedNote              string
	reasoningTier          string
	bestRoles              []string
	personality            string
	strengths              string
	weaknesses             string
	quotaNote              string
	avoidByDefault         bool
	priority               int32
	steerAfterToolCalls    pgtype.Int4
	escalateAfterToolCalls pgtype.Int4
}

func modelProfileToResponse(row db.WorkspaceModelProfile, hideQuotaNote bool) ModelProfileResponse {
	roles := row.BestRoles
	if roles == nil {
		roles = []string{}
	}
	quotaNote := row.QuotaNote
	if hideQuotaNote {
		quotaNote = ""
	}
	return ModelProfileResponse{
		ID:                     uuidToString(row.ID),
		WorkspaceID:            uuidToString(row.WorkspaceID),
		RuntimeID:              uuidToPtr(row.RuntimeID),
		Model:                  row.Model,
		SpeedTier:              row.SpeedTier,
		SpeedNote:              row.SpeedNote,
		ReasoningTier:          row.ReasoningTier,
		BestRoles:              roles,
		Personality:            row.Personality,
		Strengths:              row.Strengths,
		Weaknesses:             row.Weaknesses,
		QuotaNote:              quotaNote,
		AvoidByDefault:         row.AvoidByDefault,
		Priority:               row.Priority,
		SteerAfterToolCalls:    int4ToPtr(row.SteerAfterToolCalls),
		EscalateAfterToolCalls: int4ToPtr(row.EscalateAfterToolCalls),
		UpdatedByActorType:     textToPtr(row.UpdatedByActorType),
		UpdatedByActorID:       uuidToPtr(row.UpdatedByActorID),
		CreatedAt:              timestampToString(row.CreatedAt),
		UpdatedAt:              timestampToString(row.UpdatedAt),
	}
}

func validModelProfileModelID(model string) bool {
	return model != "" &&
		strings.TrimSpace(model) == model &&
		!strings.ContainsRune(model, 0) &&
		utf8.ValidString(model) &&
		utf8.RuneCountInString(model) <= modelProfileMaxModelLen
}

func validateModelProfileText(field, value string, maxLen int) string {
	if strings.ContainsRune(value, 0) {
		return field + " must not contain NUL characters"
	}
	if utf8.RuneCountInString(value) > maxLen {
		return field + " must be at most " + strconv.Itoa(maxLen) + " characters"
	}
	return ""
}

func normalizeModelProfileBestRoles(roles []string) ([]string, string) {
	out := make([]string, 0, len(roles))
	seen := make(map[string]bool, len(roles))
	for _, role := range roles {
		if !modelProfileBestRoles[role] {
			return nil, "best_roles must contain only coding, review, lead, management, research, or audit"
		}
		if seen[role] {
			continue
		}
		seen[role] = true
		out = append(out, role)
	}
	return out, ""
}

func parseModelProfileRuntimeID(raw string) (pgtype.UUID, string) {
	parsed, err := util.ParseUUID(strings.TrimSpace(raw))
	if err != nil {
		return pgtype.UUID{}, "invalid runtime_id"
	}
	return parsed, ""
}

func parseModelProfileModelJSON(raw json.RawMessage) (string, bool) {
	if !utf8.Valid(raw) {
		return "", false
	}
	var model string
	if err := json.Unmarshal(raw, &model); err != nil || !validModelProfileModelID(model) {
		return "", false
	}
	return model, true
}

func validateModelProfileFields(req modelProfileUpsertRequest) (modelProfileValues, string) {
	var out modelProfileValues
	if !validModelProfileModelID(req.Model) {
		return out, "invalid model ID"
	}
	if !modelProfileSpeedTiers[req.SpeedTier] {
		return out, "speed_tier must be fast, balanced, slow, or empty"
	}
	if !modelProfileReasoningTiers[req.ReasoningTier] {
		return out, "reasoning_tier must be light, standard, deep, or empty"
	}
	roles, roleErr := normalizeModelProfileBestRoles(req.BestRoles)
	if roleErr != "" {
		return out, roleErr
	}
	if err := validateModelProfileText("speed_note", req.SpeedNote, modelProfileMaxSpeedNoteLen); err != "" {
		return out, err
	}
	if err := validateModelProfileText("personality", req.Personality, modelProfileMaxTextLen); err != "" {
		return out, err
	}
	if err := validateModelProfileText("strengths", req.Strengths, modelProfileMaxTextLen); err != "" {
		return out, err
	}
	if err := validateModelProfileText("weaknesses", req.Weaknesses, modelProfileMaxTextLen); err != "" {
		return out, err
	}
	if err := validateModelProfileText("quota_note", req.QuotaNote, modelProfileMaxQuotaNoteLen); err != "" {
		return out, err
	}
	priority := int32(0)
	if req.Priority != nil {
		priority = *req.Priority
	}
	if priority < modelProfileMinPriority || priority > modelProfileMaxPriority {
		return out, "priority must be between -100 and 100"
	}
	var steer pgtype.Int4
	if req.SteerAfterToolCalls != nil {
		if *req.SteerAfterToolCalls < modelProfileMinSteer || *req.SteerAfterToolCalls > modelProfileMaxSteer {
			return out, "steer_after_tool_calls must be between 1 and 1000"
		}
		steer = pgtype.Int4{Int32: *req.SteerAfterToolCalls, Valid: true}
	}
	var escalate pgtype.Int4
	if req.EscalateAfterToolCalls != nil {
		if *req.EscalateAfterToolCalls < modelProfileMinEscalate || *req.EscalateAfterToolCalls > modelProfileMaxEscalate {
			return out, "escalate_after_tool_calls must be between 1 and 2000"
		}
		escalate = pgtype.Int4{Int32: *req.EscalateAfterToolCalls, Valid: true}
	}
	if steer.Valid && escalate.Valid && escalate.Int32 <= steer.Int32 {
		return out, "escalate_after_tool_calls must be greater than steer_after_tool_calls"
	}
	out.model = req.Model
	out.speedTier = req.SpeedTier
	out.speedNote = req.SpeedNote
	out.reasoningTier = req.ReasoningTier
	out.bestRoles = roles
	out.personality = req.Personality
	out.strengths = req.Strengths
	out.weaknesses = req.Weaknesses
	out.quotaNote = req.QuotaNote
	out.avoidByDefault = req.AvoidByDefault
	out.priority = priority
	out.steerAfterToolCalls = steer
	out.escalateAfterToolCalls = escalate
	return out, ""
}

// ListWorkspaceModelProfiles returns the workspace model personality profiles
// ordered by priority, model, and runtime (workspace-wide profiles first).
func (h *Handler) ListWorkspaceModelProfiles(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	member, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin", "member")
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid query string")
		return
	}
	params := db.ListWorkspaceModelProfilesParams{WorkspaceID: wsUUID}
	if runtimeValues, found := query["runtime_id"]; found {
		if len(runtimeValues) != 1 {
			writeError(w, http.StatusBadRequest, "invalid runtime_id")
			return
		}
		if rawRuntimeID := strings.TrimSpace(runtimeValues[0]); rawRuntimeID != "" {
			runtimeUUID, ok := parseUUIDOrBadRequest(w, rawRuntimeID, "runtime_id")
			if !ok {
				return
			}
			params.RuntimeID = runtimeUUID
		}
	}
	if modelValues, found := query["model"]; found {
		if len(modelValues) != 1 {
			writeError(w, http.StatusBadRequest, "invalid model ID")
			return
		}
		if model := modelValues[0]; model != "" {
			if !validModelProfileModelID(model) {
				writeError(w, http.StatusBadRequest, "invalid model ID")
				return
			}
			params.Model = pgtype.Text{String: model, Valid: true}
		}
	}
	rows, err := h.Queries.ListWorkspaceModelProfiles(r.Context(), params)
	if err != nil {
		slog.Warn("list workspace model profiles failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list model profiles")
		return
	}
	actorType, _ := h.resolveActor(r, requestUserID(r), workspaceID)
	hideQuotaNote := member.Role != "owner" && member.Role != "admin" || actsAsAgent(r, actorType)
	out := make([]ModelProfileResponse, 0, len(rows))
	for _, row := range rows {
		out = append(out, modelProfileToResponse(row, hideQuotaNote))
	}
	writeJSON(w, http.StatusOK, out)
}

// UpsertWorkspaceModelProfile creates or replaces the profile for one
// (workspace, runtime, model) scope. A NULL runtime_id targets the
// workspace-wide profile.
func (h *Handler) UpsertWorkspaceModelProfile(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin"); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	req, bodyErr := parseModelProfileUpsertRequest(r)
	if bodyErr != "" {
		writeError(w, http.StatusBadRequest, bodyErr)
		return
	}
	var runtimeUUID pgtype.UUID
	if len(req.RuntimeID) > 0 {
		var rawRuntimeID string
		if json.Unmarshal(req.RuntimeID, &rawRuntimeID) != nil {
			writeError(w, http.StatusBadRequest, "invalid runtime_id")
			return
		}
		parsed, runtimeErr := parseModelProfileRuntimeID(rawRuntimeID)
		if runtimeErr != "" {
			writeError(w, http.StatusBadRequest, runtimeErr)
			return
		}
		runtimeUUID = parsed
	}
	values, validationErr := validateModelProfileFields(req)
	if validationErr != "" {
		writeError(w, http.StatusBadRequest, validationErr)
		return
	}
	actorType, actorID := h.resolveActor(r, requestUserID(r), workspaceID)
	actorUUID := pgtype.UUID{}
	if parsed, err := util.ParseUUID(actorID); err == nil {
		actorUUID = parsed
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)
	if _, err := qtx.LockWorkspaceForModelProfileUpsert(r.Context(), wsUUID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "workspace not found")
			return
		}
		slog.Warn("lock workspace for model profile upsert failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to lock workspace")
		return
	}
	if runtimeUUID.Valid {
		if _, err := qtx.LockAgentRuntimeForModelProfileUpsert(r.Context(), db.LockAgentRuntimeForModelProfileUpsertParams{
			ID: runtimeUUID, WorkspaceID: wsUUID,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				writeError(w, http.StatusNotFound, "runtime not found")
				return
			}
			slog.Warn("lock runtime for model profile upsert failed", "workspace_id", workspaceID, "runtime_id", uuidToString(runtimeUUID), "error", err)
			writeError(w, http.StatusInternalServerError, "failed to lock runtime")
			return
		}
	}
	row, err := qtx.UpsertWorkspaceModelProfile(r.Context(), db.UpsertWorkspaceModelProfileParams{
		ID:                     dbid.NewV7(),
		WorkspaceID:            wsUUID,
		RuntimeID:              runtimeUUID,
		Model:                  values.model,
		SpeedTier:              values.speedTier,
		SpeedNote:              values.speedNote,
		ReasoningTier:          values.reasoningTier,
		BestRoles:              values.bestRoles,
		Personality:            values.personality,
		Strengths:              values.strengths,
		Weaknesses:             values.weaknesses,
		QuotaNote:              values.quotaNote,
		AvoidByDefault:         values.avoidByDefault,
		Priority:               values.priority,
		SteerAfterToolCalls:    values.steerAfterToolCalls,
		EscalateAfterToolCalls: values.escalateAfterToolCalls,
		UpdatedByActorType:     strToText(actorType),
		UpdatedByActorID:       actorUUID,
	})
	if err != nil {
		slog.Warn("upsert workspace model profile failed", "workspace_id", workspaceID, "model", values.model, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to save model profile")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		slog.Warn("commit workspace model profile upsert failed", "workspace_id", workspaceID, "model", values.model, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to save model profile")
		return
	}
	writeJSON(w, http.StatusOK, modelProfileToResponse(row, actsAsAgent(r, actorType)))
}

func parseModelProfileUpsertRequest(r *http.Request) (modelProfileUpsertRequest, string) {
	var req modelProfileUpsertRequest
	if r.Body == nil {
		return req, "invalid request body"
	}
	dec := json.NewDecoder(r.Body)
	token, err := dec.Token()
	if err != nil {
		return req, "invalid request body"
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return req, "invalid request body"
	}
	seen := map[string]bool{}
	for dec.More() {
		keyToken, err := dec.Token()
		if err != nil {
			return req, "invalid request body"
		}
		key, ok := keyToken.(string)
		if !ok || seen[key] {
			return req, "invalid request body"
		}
		seen[key] = true
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return req, "invalid request body"
		}
		if key == "runtime_id" {
			req.RuntimeID = raw
			continue
		}
		if key == "model" {
			model, ok := parseModelProfileModelJSON(raw)
			if !ok {
				return req, "invalid model ID"
			}
			req.Model = model
			continue
		}
		var dest any
		switch key {
		case "speed_tier":
			dest = &req.SpeedTier
		case "speed_note":
			dest = &req.SpeedNote
		case "reasoning_tier":
			dest = &req.ReasoningTier
		case "best_roles":
			dest = &req.BestRoles
		case "personality":
			dest = &req.Personality
		case "strengths":
			dest = &req.Strengths
		case "weaknesses":
			dest = &req.Weaknesses
		case "quota_note":
			dest = &req.QuotaNote
		case "avoid_by_default":
			dest = &req.AvoidByDefault
		case "priority":
			dest = &req.Priority
		case "steer_after_tool_calls":
			dest = &req.SteerAfterToolCalls
		case "escalate_after_tool_calls":
			dest = &req.EscalateAfterToolCalls
		default:
			return req, "invalid request body"
		}
		if err := json.Unmarshal(raw, dest); err != nil {
			return req, "invalid request body"
		}
	}
	closing, err := dec.Token()
	if err != nil {
		return req, "invalid request body"
	}
	if delim, ok := closing.(json.Delim); !ok || delim != '}' {
		return req, "invalid request body"
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return req, "invalid request body"
	}
	return req, ""
}

func parseModelProfileDeleteQuery(r *http.Request) (model string, hasModel bool, runtimeUUID pgtype.UUID, hasRuntime bool, errMsg string) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return "", false, pgtype.UUID{}, false, "invalid query string"
	}
	for key := range query {
		// workspace_id and workspace_slug are workspace selectors handled by
		// middleware, not model-profile scope fields.
		if key != "model" && key != "runtime_id" && key != "workspace_id" && key != "workspace_slug" {
			return "", false, pgtype.UUID{}, false, "invalid query string"
		}
	}
	models, hasModelKey := query["model"]
	runtimes, hasRuntimeKey := query["runtime_id"]
	if !hasModelKey && !hasRuntimeKey {
		return "", false, pgtype.UUID{}, false, ""
	}
	if !hasModelKey {
		return "", false, pgtype.UUID{}, false, "invalid model ID"
	}
	if len(models) != 1 || !validModelProfileModelID(models[0]) {
		return "", false, pgtype.UUID{}, false, "invalid model ID"
	}
	model, hasModel = models[0], true
	if hasRuntimeKey {
		if len(runtimes) != 1 {
			return "", false, pgtype.UUID{}, false, "invalid runtime_id"
		}
		parsed, runtimeErr := parseModelProfileRuntimeID(runtimes[0])
		if runtimeErr != "" || !parsed.Valid {
			return "", false, pgtype.UUID{}, false, "invalid runtime_id"
		}
		runtimeUUID, hasRuntime = parsed, true
	}
	return model, hasModel, runtimeUUID, hasRuntime, ""
}

func parseModelProfileDeleteBody(r *http.Request) (model string, hasModel bool, runtimeUUID pgtype.UUID, hasRuntime bool, errMsg string) {
	if r.Body == nil {
		return "", false, pgtype.UUID{}, false, ""
	}
	dec := json.NewDecoder(r.Body)
	token, err := dec.Token()
	if errors.Is(err, io.EOF) {
		return "", false, pgtype.UUID{}, false, ""
	}
	if err != nil {
		return "", false, pgtype.UUID{}, false, "invalid request body"
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return "", false, pgtype.UUID{}, false, "invalid request body"
	}
	seen := map[string]bool{}
	for dec.More() {
		keyToken, err := dec.Token()
		if err != nil {
			return "", false, pgtype.UUID{}, false, "invalid request body"
		}
		key, ok := keyToken.(string)
		if !ok || (key != "model" && key != "runtime_id") || seen[key] {
			return "", false, pgtype.UUID{}, false, "invalid request body"
		}
		seen[key] = true
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return "", false, pgtype.UUID{}, false, "invalid request body"
		}
		switch key {
		case "model":
			value, ok := parseModelProfileModelJSON(raw)
			if !ok {
				return "", false, pgtype.UUID{}, false, "invalid model ID"
			}
			model, hasModel = value, true
		case "runtime_id":
			var value string
			if json.Unmarshal(raw, &value) != nil {
				return "", false, pgtype.UUID{}, false, "invalid runtime_id"
			}
			parsed, runtimeErr := parseModelProfileRuntimeID(value)
			if runtimeErr != "" {
				return "", false, pgtype.UUID{}, false, runtimeErr
			}
			runtimeUUID, hasRuntime = parsed, true
		}
	}
	closing, err := dec.Token()
	if err != nil {
		return "", false, pgtype.UUID{}, false, "invalid request body"
	}
	if delim, ok := closing.(json.Delim); !ok || delim != '}' {
		return "", false, pgtype.UUID{}, false, "invalid request body"
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return "", false, pgtype.UUID{}, false, "invalid request body"
	}
	return model, hasModel, runtimeUUID, hasRuntime, ""
}

// DeleteWorkspaceModelProfile removes the profile matching the exact scope.
// The scope may arrive as query parameters or a JSON body.
func (h *Handler) DeleteWorkspaceModelProfile(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin"); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	queryModel, queryHasModel, queryRuntime, queryHasRuntime, queryErr := parseModelProfileDeleteQuery(r)
	if queryErr != "" {
		writeError(w, http.StatusBadRequest, queryErr)
		return
	}
	bodyModel, bodyHasModel, bodyRuntime, bodyHasRuntime, bodyErr := parseModelProfileDeleteBody(r)
	if bodyErr != "" {
		writeError(w, http.StatusBadRequest, bodyErr)
		return
	}
	var model string
	runtimeUUID := pgtype.UUID{}
	if queryHasModel {
		if bodyHasModel {
			if bodyModel != queryModel {
				writeError(w, http.StatusBadRequest, "conflicting model scope")
				return
			}
			if bodyHasRuntime != queryHasRuntime || (bodyHasRuntime && bodyRuntime != queryRuntime) {
				writeError(w, http.StatusBadRequest, "conflicting runtime_id scope")
				return
			}
		} else if bodyHasRuntime && (!queryHasRuntime || bodyRuntime != queryRuntime) {
			writeError(w, http.StatusBadRequest, "conflicting runtime_id scope")
			return
		}
		model = queryModel
		runtimeUUID = queryRuntime
	} else {
		if !bodyHasModel {
			writeError(w, http.StatusBadRequest, "invalid model ID")
			return
		}
		model = bodyModel
		if bodyHasRuntime {
			runtimeUUID = bodyRuntime
		}
	}
	deleted, err := h.Queries.DeleteWorkspaceModelProfile(r.Context(), db.DeleteWorkspaceModelProfileParams{
		WorkspaceID: wsUUID,
		RuntimeID:   runtimeUUID,
		Model:       model,
	})
	if err != nil {
		slog.Warn("delete workspace model profile failed", "workspace_id", workspaceID, "model", model, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to delete model profile")
		return
	}
	if deleted == 0 {
		writeError(w, http.StatusNotFound, "model profile not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"deleted":    true,
		"model":      model,
		"runtime_id": uuidToPtr(runtimeUUID),
	})
}

// manageWorkspaceModelProfile adapts the management MCP model_profile_* tools
// to the REST handlers above.
func (h *Handler) manageWorkspaceModelProfile(w http.ResponseWriter, r *http.Request, tool string, args map[string]json.RawMessage) {
	switch tool {
	case "model_profile_list":
		query := r.URL.Query()
		for _, key := range []string{"runtime_id", "model"} {
			if _, found := args[key]; found {
				query.Set(key, managementString(args, key))
			}
		}
		r.URL.RawQuery = query.Encode()
		h.ListWorkspaceModelProfiles(w, r)
	case "model_profile_upsert":
		h.UpsertWorkspaceModelProfile(w, r)
	case "model_profile_delete":
		h.DeleteWorkspaceModelProfile(w, r)
	default:
		writeError(w, http.StatusNotFound, "unknown model profile tool")
	}
}

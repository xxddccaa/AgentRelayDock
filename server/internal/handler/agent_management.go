package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) SetAgentManagement(w http.ResponseWriter, r *http.Request) {
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin"); !ok {
		return
	}
	agentID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "agent id")
	if !ok {
		return
	}
	var request struct {
		Enabled *bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Enabled == nil {
		writeError(w, http.StatusBadRequest, "enabled must be a boolean")
		return
	}
	updated, err := h.Queries.SetAgentManagementEnabled(r.Context(), db.SetAgentManagementEnabledParams{
		ID: agentID, WorkspaceID: parseUUID(workspaceID), Enabled: *request.Enabled,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not update agent management access")
		return
	}
	if updated == 0 {
		writeError(w, http.StatusNotFound, "agent not found")
		return
	}
	writeJSON(w, http.StatusOK, request)
}

type managementTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
	properties  map[string]string
	required    []string
}

func newManagementTool(name, description string, properties map[string]string, required ...string) managementTool {
	schema := map[string]any{"type": "object", "additionalProperties": false}
	fields := map[string]any{}
	for field, kind := range properties {
		schemaType := kind
		if schemaType == "signed_integer" {
			schemaType = "integer"
		}
		fields[field] = map[string]string{"type": schemaType}
	}
	schema["properties"] = fields
	if len(required) != 0 {
		schema["required"] = required
	}
	return managementTool{name, description, schema, properties, required}
}

var managementTools = []managementTool{
	newManagementTool("project_list", "List projects you can see in the current workspace.", map[string]string{"limit": "integer", "offset": "integer"}),
	newManagementTool("issue_create", "Create an issue with the project's default status. blocked_by is a JSON array of prerequisite issue UUIDs encoded as a string, for example '[\"<uuid>\"]'; parent_issue_id nests the issue under a parent.", map[string]string{"title": "string", "description": "string", "project_id": "string", "parent_issue_id": "string", "blocked_by": "string"}, "title"),
	newManagementTool("project_resources", "List the local directories and repositories bound to a project.", map[string]string{"project_id": "string"}, "project_id"),
	newManagementTool("project_resource_add", `Bind a local directory or repository to a project. resource_ref is a JSON object encoded as a string: {"url":"https://github.com/owner/repo"} for github_repo, or {"local_path":"/absolute/path","daemon_id":"<daemon_id from runtime_list>","execution_mode":"in_place"} for local_directory.`, map[string]string{"project_id": "string", "resource_type": "string", "resource_ref": "string", "label": "string", "position": "integer"}, "project_id", "resource_type", "resource_ref"),
	newManagementTool("project_resource_remove", "Unbind a resource from a project using the resource UUID from project_resources.", map[string]string{"project_id": "string", "resource_id": "string"}, "project_id", "resource_id"),
	newManagementTool("issue_list", "List visible issues. Filter by project UUID or status.", map[string]string{"project_id": "string", "status": "string", "limit": "integer", "offset": "integer"}),
	newManagementTool("issue_get", "Read one issue with its description, status and assignee.", map[string]string{"issue_id": "string"}, "issue_id"),
	newManagementTool("issue_update", "Update an issue's title, description, status, priority, project, parent, or prerequisites. Send only the fields to change. blocked_by is a JSON array of prerequisite issue UUIDs encoded as a string, for example '[\"<uuid>\"]'. Never starts a run; use run_trigger for that.", map[string]string{"issue_id": "string", "title": "string", "description": "string", "status": "string", "priority": "string", "project_id": "string", "parent_issue_id": "string", "blocked_by": "string"}, "issue_id"),
	newManagementTool("comment_list", "List an issue's comments, oldest first. Use limit and offset to page through them.", map[string]string{"issue_id": "string", "limit": "integer", "offset": "integer"}, "issue_id"),
	newManagementTool("issue_assign", "Assign an issue without starting a run. Use a UUID for the assignee and a type of agent, member, or squad.", map[string]string{"issue_id": "string", "assignee_id": "string", "assignee_type": "string"}, "issue_id", "assignee_id", "assignee_type"),
	newManagementTool("comment_post", "Post a comment as this agent. Existing issue mention and notification rules apply.", map[string]string{"issue_id": "string", "content": "string"}, "issue_id", "content"),
	newManagementTool("agent_list", "List available agents and their runtime IDs.", nil),
	newManagementTool("agent_create", "Create a workspace agent on an existing runtime UUID. Optional model, thinking_level, and max_concurrent_tasks configure the new agent in the same call.", map[string]string{"name": "string", "description": "string", "instructions": "string", "runtime_id": "string", "model": "string", "thinking_level": "string", "max_concurrent_tasks": "integer"}, "name", "runtime_id"),
	newManagementTool("agent_update", "Update an agent's name, description, instructions, runtime UUID, model, thinking level, or max concurrent tasks (1-100). An empty model or thinking level clears it.", map[string]string{"agent_id": "string", "name": "string", "description": "string", "instructions": "string", "runtime_id": "string", "model": "string", "thinking_level": "string", "max_concurrent_tasks": "integer"}, "agent_id"),
	newManagementTool("agent_archive", "Soft-archive an agent: it leaves active agent lists while its historical tasks and billing are kept. Refuses to archive yourself, a management-enabled agent, a built-in system role, or an agent with active tasks or a non-terminal 8+2 relay; stop or finish that work first.", map[string]string{"agent_id": "string"}, "agent_id"),
	newManagementTool("squad_list", "List squads in the current workspace and their UUIDs.", nil),
	newManagementTool("squad_bind_roles", "Bind one agent to a role in an existing squad. Call separately for each agent.", map[string]string{"squad_id": "string", "agent_id": "string", "role": "string"}, "squad_id", "agent_id", "role"),
	newManagementTool("run_trigger", "Start a run for the issue's current agent or squad assignee.", map[string]string{"issue_id": "string"}, "issue_id"),
	newManagementTool("run_status", "Read the status of a run for an issue using the Run UUID.", map[string]string{"issue_id": "string", "run_id": "string"}, "issue_id", "run_id"),
	newManagementTool("run_cancel", "Cancel a run for an issue using the Run UUID.", map[string]string{"issue_id": "string", "run_id": "string"}, "issue_id", "run_id"),
	newManagementTool("task_list", "List the runs on an issue, newest first. Use limit and offset to page through them.", map[string]string{"issue_id": "string", "limit": "integer", "offset": "integer"}, "issue_id"),
	newManagementTool("task_messages", "Read a run's transcript using the Run UUID, oldest first. Pass since to read only messages after that sequence number, and limit to cap how many are returned.", map[string]string{"run_id": "string", "since": "integer", "limit": "integer"}, "run_id"),
	newManagementTool("runtime_list", "List workspace runtimes and their UUIDs.", nil),
	newManagementTool("runtime_update", "Update a workspace runtime's max concurrent tasks (1-100). Pass 0 to clear the limit (unlimited).", map[string]string{"runtime_id": "string", "max_concurrent_tasks": "integer"}, "runtime_id"),
	newManagementTool("runtime_model_pricing_list", "Read saved USD-per-million-token model estimates and their sources for a runtime.", map[string]string{"runtime_id": "string"}, "runtime_id"),
	newManagementTool("runtime_model_pricing_set", "Save estimate rates for the exact model ID reported by a runtime. Use USD per million tokens. Verify rates for the actual gateway against the source before writing. Supply zero only when the source confirms no charge, or use the input rate for cache writes when the source bills them as input. This affects the runtime's usage estimates.", map[string]string{
		"runtime_id": "string", "model": "string", "input": "number", "output": "number", "cache_read": "number", "cache_write": "number", "source_url": "string",
	}, "runtime_id", "model", "input", "output", "cache_read", "cache_write", "source_url"),
	newManagementTool("runtime_model_pricing_remove", "Clear a runtime model's estimate override and restore the default estimate.", map[string]string{"runtime_id": "string", "model": "string"}, "runtime_id", "model"),
	newManagementTool("model_profile_list", "Read the workspace model personality profile library used to pick models for agents and schedules. Optional runtime_id shows one runtime's overrides; optional model filters by exact model ID.", map[string]string{"runtime_id": "string", "model": "string"}),
	newManagementTool("model_profile_upsert", "Create or replace a model personality profile. Omit runtime_id for the workspace-wide profile or set it for a single runtime override. best_roles is a JSON array of roles encoded as a string, for example '[\"coding\",\"audit\"]' (allowed: coding, review, lead, management, research, audit). speed_tier is fast, balanced, slow, or empty; reasoning_tier is light, standard, deep, or empty; priority is -100 to 100. steer_after_tool_calls (1-1000) and escalate_after_tool_calls (1-2000) are optional tool-call thresholds, and when both are set escalate must exceed steer.", map[string]string{
		"runtime_id": "string", "model": "string", "speed_tier": "string", "speed_note": "string",
		"reasoning_tier": "string", "best_roles": "string", "personality": "string", "strengths": "string",
		"weaknesses": "string", "quota_note": "string", "avoid_by_default": "boolean", "priority": "signed_integer",
		"steer_after_tool_calls": "integer", "escalate_after_tool_calls": "integer",
	}, "model"),
	newManagementTool("model_profile_delete", "Delete one model personality profile by exact scope. Omit runtime_id for the workspace-wide profile or set it for a single runtime override.", map[string]string{"model": "string", "runtime_id": "string"}, "model"),
	newManagementTool("relay_list", "List 8+2 relays in the current workspace, ordered with B2-blocked issues first. Optional stage filter.", map[string]string{"stage": "string"}),
	newManagementTool("relay_metrics", "Read aggregate 8+2 relay observability for the current workspace: run stages, first-pass and round-9 outcomes, B1/B2 decisions, structured submissions, task duration, and token/cost totals. Private projects you cannot see are excluded.", nil),
	newManagementTool("relay_get", "Read the 8+2 relay run and B1/B2 decisions for an issue.", map[string]string{"issue_id": "string"}, "issue_id"),
	newManagementTool("relay_start", "Start or reconfigure an 8+2 relay on an issue with coder, reviewer, optional lead, and test commands. Set wait_for_blockers to queue the relay until every prerequisite issue is closed or approved instead of dispatching coding now. Omit a test command when restarting to keep the stored one; a restart is refused while a human B2 decision is pending.", map[string]string{"issue_id": "string", "coder_agent_id": "string", "reviewer_agent_id": "string", "lead_agent_id": "string", "focused_test_cmd": "string", "full_test_cmd": "string", "wait_for_blockers": "boolean"}, "issue_id", "coder_agent_id", "reviewer_agent_id"),
	newManagementTool("relay_pause", "Pause an active 8+2 relay on an issue. Set cancel_active_task to true to cancel the running task immediately and stop token burn.", map[string]string{"issue_id": "string", "cancel_active_task": "boolean"}, "issue_id"),
	newManagementTool("relay_resume", "Resume a paused or unblocked 8+2 relay on an issue (refuses while a B2 human redline decision is pending).", map[string]string{"issue_id": "string"}, "issue_id"),
	newManagementTool("relay_batch_action", "Pause or resume multiple 8+2 relays in the current workspace. issue_ids is a JSON array of issue UUIDs encoded as a string, for example '[\"<uuid1>\",\"<uuid2>\"]'. action must be pause or resume. Set cancel_active_task to true to cancel live tasks when pausing. Never resolves pending B2 human redline decisions.", map[string]string{"issue_ids": "string", "action": "string", "cancel_active_task": "boolean", "reason": "string"}, "issue_ids", "action"),
	newManagementTool("relay_update_commands", "Change an 8+2 relay's test commands without restarting it, keeping its round and stage. Omit a command to keep the stored one; send an empty string to clear it. Refused once the relay is approved, while a full test is running, or while a human B2 decision is pending.", map[string]string{"issue_id": "string", "focused_test_cmd": "string", "full_test_cmd": "string"}, "issue_id"),
	newManagementTool("relay_queue_list", "List the ordered 8+2 relay queue in the current workspace (active running heads followed by queued, paused, failed, or blocked runs in dependency order). Optional project_id filter.", map[string]string{"project_id": "string"}),
	newManagementTool("relay_queue_reorder", "Reorder queued, paused, or failed 8+2 relay issues by atomically rewriting their linear blocked_by chain without disturbing active heads. issue_ids is a JSON array of issue UUIDs encoded as a string, for example '[\"<uuid1>\",\"<uuid2>\"]'.", map[string]string{"issue_ids": "string"}, "issue_ids"),
	newManagementTool("relay_queue_skip", "Pause a queued, paused, failed, or B2-blocked 8+2 relay issue and reconnect its direct downstream queued relays to its predecessors, immediately releasing ready downstream relays. Never resolves pending B2 decisions.", map[string]string{"issue_id": "string"}, "issue_id"),
	newManagementTool("autopilot_list", "List visible autopilots (scheduled tasks) in the current workspace. Optional status filter (active, paused, archived).", map[string]string{"status": "string"}),
	newManagementTool("autopilot_get", "Read one autopilot with its triggers and collaborators.", map[string]string{"autopilot_id": "string"}, "autopilot_id"),
	newManagementTool("autopilot_create", "Create an autopilot (scheduled task) in the current workspace. execution_mode must be create_issue or run_only.", map[string]string{"title": "string", "description": "string", "assignee_id": "string", "execution_mode": "string", "project_id": "string"}, "title", "assignee_id", "execution_mode"),
	newManagementTool("autopilot_update", "Update an autopilot's title, description, or status (active or paused). Send only the fields to change.", map[string]string{"autopilot_id": "string", "title": "string", "description": "string", "status": "string"}, "autopilot_id"),
	newManagementTool("autopilot_trigger", "Trigger one manual run of an active autopilot.", map[string]string{"autopilot_id": "string"}, "autopilot_id"),
	newManagementTool("autopilot_runs", "List recent runs for an autopilot, newest first. Use limit and offset to page through them.", map[string]string{"autopilot_id": "string", "limit": "integer", "offset": "integer"}, "autopilot_id"),
	newManagementTool("usage_summary", "Read workspace-wide token and cost totals across all tasks (including Management AI and non-relay runs), with per-agent and per-project cost breakdowns (private projects you cannot see are excluded from by_project). Optional days defaults to 30 (max 371).", map[string]string{"days": "integer"}),
}

// Page sizes for the run tools. An issue's run history and a run's transcript
// grow with the work, so a call that names no page still answers with a bounded
// one.
const (
	managementTaskListDefaultLimit     = 50
	managementTaskListMaxLimit         = 200
	managementTaskMessagesDefaultLimit = 100
	managementTaskMessagesMaxLimit     = 500
)

func (tool managementTool) validArguments(args map[string]json.RawMessage) bool {
	for field, value := range args {
		if bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			return false
		}
		switch tool.properties[field] {
		case "string":
			var text string
			if json.Unmarshal(value, &text) != nil {
				return false
			}
		case "integer":
			var number int32
			if json.Unmarshal(value, &number) != nil || number < 0 {
				return false
			}
		case "signed_integer":
			var number int32
			if json.Unmarshal(value, &number) != nil {
				return false
			}
		case "number":
			var number float64
			if json.Unmarshal(value, &number) != nil || number < 0 {
				return false
			}
		case "boolean":
			var flag bool
			if json.Unmarshal(value, &flag) != nil {
				return false
			}
		default:
			return false
		}
	}
	for _, field := range tool.required {
		if _, found := args[field]; !found || (tool.properties[field] == "string" && managementString(args, field) == "") {
			return false
		}
	}
	return true
}

func managementString(args map[string]json.RawMessage, field string) string {
	var value string
	_ = json.Unmarshal(args[field], &value)
	return value
}

type managementRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (h *Handler) AgentManagementMCP(w http.ResponseWriter, r *http.Request) {
	if !isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "a management agent run token is required")
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	if _, ok := h.requireWorkspaceRole(w, r, workspaceID, "workspace not found", "owner", "admin"); !ok {
		return
	}
	agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{
		ID: parseUUID(r.Header.Get("X-Agent-ID")), WorkspaceID: parseUUID(workspaceID),
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusServiceUnavailable, "agent management access unavailable")
		return
	}
	if err != nil || !agent.ManagementEnabled || agent.ArchivedAt.Valid {
		writeError(w, http.StatusForbidden, "management access is disabled for this agent")
		return
	}
	if r.Header.Get("Origin") != "" {
		writeError(w, http.StatusForbidden, "browser origins are not allowed")
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	var request struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	response := struct {
		JSONRPC string              `json:"jsonrpc"`
		ID      json.RawMessage     `json:"id"`
		Result  any                 `json:"result,omitempty"`
		Error   *managementRPCError `json:"error,omitempty"`
	}{JSONRPC: "2.0", ID: json.RawMessage("null")}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	if err := decoder.Decode(&request); err != nil || decoder.Decode(new(any)) != io.EOF {
		response.Error = &managementRPCError{-32700, "invalid JSON"}
	} else if request.JSONRPC != "2.0" || request.Method == "" {
		response.Error = &managementRPCError{-32600, "invalid request"}
	} else if len(request.ID) == 0 {
		w.WriteHeader(http.StatusAccepted)
		return
	} else {
		response.ID = request.ID
		response.Result, response.Error = h.dispatchManagementRPC(r, request.Method, request.Params)
	}
	writeJSON(w, http.StatusOK, response)
}

func (h *Handler) dispatchManagementRPC(r *http.Request, method string, params json.RawMessage) (any, *managementRPCError) {
	switch method {
	case "initialize":
		var request struct {
			Version string `json:"protocolVersion"`
		}
		if json.Unmarshal(params, &request) != nil || request.Version == "" {
			return nil, &managementRPCError{-32602, "protocolVersion is required"}
		}
		switch request.Version {
		case "2025-03-26", "2025-06-18", "2025-11-25":
		default:
			request.Version = "2025-03-26"
		}
		return map[string]any{
			"protocolVersion": request.Version,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]string{"name": "multica-management", "version": "1"},
		}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		return map[string]any{"tools": managementTools}, nil
	case "tools/call":
		var call struct {
			Name string                     `json:"name"`
			Args map[string]json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(params, &call) != nil {
			return nil, &managementRPCError{-32602, "invalid tool call"}
		}
		for _, tool := range managementTools {
			if tool.Name == call.Name {
				if !tool.validArguments(call.Args) {
					return nil, &managementRPCError{-32602, "arguments do not match the tool schema"}
				}
				return h.callManagementTool(r, call.Name, call.Args), nil
			}
		}
		return nil, &managementRPCError{-32602, "unknown management tool"}
	default:
		return nil, &managementRPCError{-32601, "method not found"}
	}
}

type managementToolResponse struct {
	headers http.Header
	body    bytes.Buffer
	status  int
}

func (w *managementToolResponse) Header() http.Header            { return w.headers }
func (w *managementToolResponse) WriteHeader(status int)         { w.status = status }
func (w *managementToolResponse) Write(data []byte) (int, error) { return w.body.Write(data) }

func (h *Handler) callManagementTool(r *http.Request, name string, args map[string]json.RawMessage) any {
	request := r.Clone(r.Context())
	params := chi.NewRouteContext()
	request = request.WithContext(context.WithValue(request.Context(), chi.RouteCtxKey, params))
	query := url.Values{}
	body := make(map[string]json.RawMessage, len(args))
	for key, value := range args {
		switch key {
		case "issue_id", "squad_id", "agent_id", "autopilot_id":
			if key == "agent_id" && name == "squad_bind_roles" {
				body["member_id"] = value
			} else if key == "issue_id" && name == "relay_queue_skip" {
				body["issue_id"] = value
			} else {
				params.URLParams.Add("id", managementString(args, key))
			}
		case "project_id":
			switch name {
			case "project_resources", "project_resource_add", "project_resource_remove":
				params.URLParams.Add("id", managementString(args, key))
			default:
				body[key] = value
			}
		case "resource_id":
			params.URLParams.Add("resourceId", managementString(args, key))
		case "runtime_id":
			if name == "runtime_update" {
				params.URLParams.Add("runtimeId", managementString(args, key))
			} else {
				body[key] = value
			}
		case "run_id":
			params.URLParams.Add("taskId", managementString(args, key))
		default:
			body[key] = value
		}
	}
	switch name {
	case "project_list", "issue_list", "relay_list", "relay_queue_list":
		for key, value := range body {
			if key == "limit" || key == "offset" {
				query.Set(key, string(value))
			} else {
				query.Set(key, managementString(body, key))
			}
		}
	case "comment_list", "autopilot_runs":
		for _, key := range []string{"limit", "offset"} {
			if value, found := body[key]; found {
				query.Set(key, string(value))
			}
		}
	case "autopilot_list":
		if _, found := body["status"]; found {
			query.Set("status", managementString(body, "status"))
		}
	case "usage_summary":
		if value, found := body["days"]; found {
			query.Set("days", string(value))
		}
	case "task_messages":
		if value, found := body["since"]; found {
			query.Set("since", string(value))
		}
	}
	if name == "relay_list" || name == "relay_metrics" || name == "relay_queue_list" || name == "relay_queue_reorder" || name == "relay_queue_skip" || name == "relay_batch_action" {
		params.URLParams.Add("id", h.resolveWorkspaceID(r))
	}
	if name == "relay_queue_reorder" || name == "relay_batch_action" {
		var ids []string
		if json.Unmarshal([]byte(managementString(args, "issue_ids")), &ids) != nil {
			return managementToolRefusal(`issue_ids must be a JSON array of issue UUIDs encoded as a string, for example ["<uuid1>","<uuid2>"]`)
		}
		raw, err := json.Marshal(ids)
		if err != nil {
			return managementToolRefusal("issue_ids could not be encoded")
		}
		body["issue_ids"] = raw
	}
	if name == "issue_assign" {
		body["suppress_run"] = json.RawMessage("true")
	}
	if name == "issue_create" || name == "issue_update" {
		if _, found := body["blocked_by"]; found {
			// The tool schema types blocked_by as a string, so the array arrives
			// JSON-encoded; the issue handlers read a real JSON array.
			var ids []string
			if json.Unmarshal([]byte(managementString(args, "blocked_by")), &ids) != nil {
				return managementToolRefusal(`blocked_by must be a JSON array of issue UUIDs encoded as a string, for example ["<uuid>"]`)
			}
			raw, err := json.Marshal(ids)
			if err != nil {
				return managementToolRefusal("blocked_by could not be encoded")
			}
			body["blocked_by"] = raw
		}
	}
	if name == "model_profile_upsert" {
		if _, found := body["best_roles"]; found {
			// The tool schema types best_roles as a string, so the array arrives
			// JSON-encoded; the handler reads a real JSON array.
			var roles []string
			if json.Unmarshal([]byte(managementString(args, "best_roles")), &roles) != nil || roles == nil {
				return managementToolRefusal(`best_roles must be a JSON array of role names encoded as a string, for example ["coding","audit"]`)
			}
			raw, err := json.Marshal(roles)
			if err != nil {
				return managementToolRefusal("best_roles could not be encoded")
			}
			body["best_roles"] = raw
		}
	}
	if name == "issue_update" {
		// Every other argument of this tool goes into the body, so an empty body
		// is a call that names no field to change. UpdateIssue would still write
		// the unchanged row and broadcast an update for it.
		if len(body) == 0 {
			return managementToolRefusal("issue_update needs at least one of title, description, status, priority, project_id, parent_issue_id, blocked_by")
		}
		// An edit that happens to move an issue out of backlog, or into a
		// workflow step with a handler, would otherwise start that assignee's
		// run. Starting runs stays an explicit run_trigger call.
		body["suppress_run"] = json.RawMessage("true")
	}
	if name == "autopilot_update" {
		if len(body) == 0 {
			return managementToolRefusal("autopilot_update needs at least one of title, description, status")
		}
		if _, found := body["status"]; found {
			status := managementString(body, "status")
			if status != "active" && status != "paused" {
				return managementToolRefusal("status must be active or paused")
			}
		}
	}
	if name == "squad_bind_roles" {
		params.URLParams.Add("workspaceId", h.resolveWorkspaceID(r))
		body["member_type"] = json.RawMessage(`"agent"`)
	}
	if name == "squad_list" {
		params.URLParams.Add("workspaceId", h.resolveWorkspaceID(r))
	}
	if name == "project_resource_add" {
		// The handler reads resource_ref as a JSON object while the tool schema
		// types it as a string, so the object arrives JSON-encoded and is
		// embedded as raw JSON here. A string that is not an object would
		// otherwise reach the handler as a body it cannot parse.
		ref := json.RawMessage(managementString(args, "resource_ref"))
		var fields map[string]json.RawMessage
		if json.Unmarshal(ref, &fields) != nil || fields == nil {
			return managementToolRefusal(`resource_ref must be a JSON object encoded as a string, for example {"url":"https://github.com/owner/repo"}`)
		}
		body["resource_ref"] = ref
	}
	if name == "runtime_update" {
		rawLimit, hasLimit := body["max_concurrent_tasks"]
		if !hasLimit {
			return managementToolRefusal("runtime_update requires max_concurrent_tasks (1-100, or 0 to clear)")
		}
		var limit int32
		if err := json.Unmarshal(rawLimit, &limit); err != nil {
			return managementToolRefusal("max_concurrent_tasks must be an integer")
		}
		if limit == 0 {
			body["max_concurrent_tasks"] = json.RawMessage("null")
		}
	}
	request.URL.RawQuery = query.Encode()
	payload, _ := json.Marshal(body)
	resetManagementBody(request, payload)
	result := &managementToolResponse{headers: make(http.Header), status: http.StatusOK}
	switch name {
	case "project_list":
		h.ListProjects(result, request)
	case "project_resources":
		h.ListProjectResources(result, request)
	case "project_resource_add":
		h.CreateProjectResource(result, request)
	case "project_resource_remove":
		h.DeleteProjectResource(result, request)
	case "issue_create":
		h.CreateIssue(result, request)
	case "issue_list":
		h.ListIssues(result, request)
	case "issue_get":
		h.GetIssue(result, request)
	case "issue_update":
		h.UpdateIssue(result, request)
	case "comment_list":
		h.ListComments(result, request)
		windowManagementList(result, args, 0, 0)
	case "issue_assign":
		h.UpdateIssue(result, request)
	case "comment_post":
		h.CreateComment(result, request)
	case "agent_list":
		h.ListAgents(result, request)
	case "agent_create":
		h.CreateAgent(result, request)
	case "agent_update":
		h.UpdateAgent(result, request)
	case "agent_archive":
		h.managementArchiveAgent(result, request)
	case "squad_list":
		h.ListSquads(result, request)
	case "squad_bind_roles":
		h.AddSquadMember(result, request)
		if result.status == http.StatusConflict {
			resetManagementBody(request, payload)
			result = &managementToolResponse{headers: make(http.Header), status: http.StatusOK}
			h.UpdateSquadMemberRole(result, request)
		}
	case "run_trigger":
		h.RerunIssue(result, request)
	case "run_status":
		h.managementRunStatus(result, request)
	case "run_cancel":
		if _, ok := parseUUIDOrBadRequest(result, chi.URLParam(request, "taskId"), "run id"); ok {
			h.CancelTask(result, request)
		}
	case "task_list":
		h.ListTasksByIssue(result, request)
		windowManagementList(result, args, managementTaskListDefaultLimit, managementTaskListMaxLimit)
	case "task_messages":
		h.ListTaskMessagesByUser(result, request)
		windowManagementList(result, args, managementTaskMessagesDefaultLimit, managementTaskMessagesMaxLimit)
	case "runtime_list":
		h.ListAgentRuntimes(result, request)
	case "runtime_update":
		h.UpdateAgentRuntime(result, request)
	case "runtime_model_pricing_list", "runtime_model_pricing_set", "runtime_model_pricing_remove":
		h.manageRuntimeModelPricing(result, request, name, args)
	case "model_profile_list", "model_profile_upsert", "model_profile_delete":
		h.manageWorkspaceModelProfile(result, request, name, args)
	case "relay_list":
		h.ListWorkspaceRelays(result, request)
	case "relay_metrics":
		h.GetWorkspaceRelayMetrics(result, request)
	case "relay_get":
		h.GetIssueRelay(result, request)
	case "relay_start":
		h.StartIssueRelay(result, request)
	case "relay_pause":
		h.PauseIssueRelay(result, request)
	case "relay_resume":
		h.ResumeIssueRelay(result, request)
	case "relay_batch_action":
		h.BatchActionWorkspaceRelays(result, request)
	case "relay_update_commands":
		h.UpdateIssueRelayCommands(result, request)
	case "relay_queue_list":
		h.GetWorkspaceRelayQueue(result, request)
	case "relay_queue_reorder":
		h.ReorderWorkspaceRelayQueue(result, request)
	case "relay_queue_skip":
		h.SkipWorkspaceRelayQueueItem(result, request)
	case "autopilot_list":
		h.ListAutopilots(result, request)
	case "autopilot_get":
		h.GetAutopilot(result, request)
	case "autopilot_create":
		h.CreateAutopilot(result, request)
	case "autopilot_update":
		h.UpdateAutopilot(result, request)
	case "autopilot_trigger":
		h.TriggerAutopilot(result, request)
	case "autopilot_runs":
		h.ListAutopilotRuns(result, request)
	case "usage_summary":
		h.managementUsageSummary(result, request)
	}
	return managementToolResult(result)
}

// managementToolResult is the tools/call result a routed handler's response
// becomes.
func managementToolResult(result *managementToolResponse) any {
	return map[string]any{
		"content": []map[string]string{{"type": "text", "text": result.body.String()}},
		"isError": result.status >= 400,
	}
}

// managementToolRefusal answers a call whose arguments match the tool schema
// but leave the routed handler nothing to act on, or a body it cannot parse.
// It answers in the shape a handler's own 400 has, so a caller reads one error
// format.
func managementToolRefusal(message string) any {
	result := &managementToolResponse{headers: make(http.Header), status: http.StatusBadRequest}
	writeError(result, http.StatusBadRequest, message)
	return managementToolResult(result)
}

// windowManagementList applies a tool's limit and offset to the JSON array a
// list handler returned. Handlers such as ListComments and ListTasksByIssue
// take no such parameters, and a tool that accepted them without acting on
// them would answer a request for a short page with everything the issue has.
// A zero defaultLimit leaves an absent limit unlimited; a zero maxLimit leaves
// an oversized one alone.
func windowManagementList(result *managementToolResponse, args map[string]json.RawMessage, defaultLimit, maxLimit int) {
	limit, hasLimit := args["limit"]
	offset, hasOffset := args["offset"]
	if result.status != http.StatusOK || (!hasLimit && !hasOffset && defaultLimit == 0) {
		return
	}
	var rows []json.RawMessage
	if json.Unmarshal(result.body.Bytes(), &rows) != nil {
		return
	}
	start := 0
	if hasOffset {
		if json.Unmarshal(offset, &start) != nil || start < 0 {
			return
		}
	}
	if start > len(rows) {
		start = len(rows)
	}
	end := len(rows)
	if hasLimit || defaultLimit > 0 {
		count := defaultLimit
		if hasLimit {
			if json.Unmarshal(limit, &count) != nil || count < 0 {
				return
			}
		}
		if maxLimit > 0 && count > maxLimit {
			count = maxLimit
		}
		if start+count < end {
			end = start + count
		}
	}
	page, err := json.Marshal(rows[start:end])
	if err != nil {
		return
	}
	result.body.Reset()
	result.body.Write(page)
}

func resetManagementBody(r *http.Request, payload []byte) {
	r.Body = io.NopCloser(bytes.NewReader(payload))
	r.ContentLength = int64(len(payload))
}

func (h *Handler) managementRunStatus(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	taskID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "taskId"), "run id")
	if !ok {
		return
	}
	task, err := h.Queries.GetAgentTaskInWorkspace(r.Context(), db.GetAgentTaskInWorkspaceParams{ID: taskID, WorkspaceID: issue.WorkspaceID})
	if err != nil || task.IssueID != issue.ID {
		writeError(w, http.StatusNotFound, "run not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"id": uuidToString(task.ID), "status": task.Status})
}

func (h *Handler) managementArchiveAgent(w http.ResponseWriter, r *http.Request) {
	target, ok := h.loadAgentForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if uuidToString(target.ID) == strings.TrimSpace(r.Header.Get("X-Agent-ID")) {
		writeError(w, http.StatusForbidden, "a management agent cannot archive itself")
		return
	}
	if target.ManagementEnabled {
		writeError(w, http.StatusForbidden, "cannot archive an agent with management access")
		return
	}
	if target.SystemKey.Valid && strings.TrimSpace(target.SystemKey.String) != "" {
		writeError(w, http.StatusForbidden, "cannot archive a built-in system agent")
		return
	}

	// agent_task_queue carries no workspace_id; target.ID was just loaded from
	// this workspace, so the agent-scoped lookup cannot cross workspaces.
	var hasActiveTasks bool
	if err := h.DB.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM agent_task_queue
			WHERE agent_id = $1
			  AND status IN ('queued', 'dispatched', 'running', 'waiting_local_directory', 'deferred')
		)
	`, target.ID).Scan(&hasActiveTasks); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to check active tasks for agent")
		return
	}
	if hasActiveTasks {
		writeError(w, http.StatusConflict, "agent has active tasks; cancel or wait for them to finish before archiving")
		return
	}

	var hasActiveRelay bool
	if err := h.DB.QueryRow(r.Context(), `
		SELECT EXISTS(
			SELECT 1 FROM issue_relay_run
			WHERE workspace_id = $1
			  AND (coder_agent_id = $2 OR reviewer_agent_id = $2 OR lead_agent_id = $2)
			  AND stage NOT IN ('approved', 'failed')
		)
	`, target.WorkspaceID, target.ID).Scan(&hasActiveRelay); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to check active relays for agent")
		return
	}
	if hasActiveRelay {
		writeError(w, http.StatusConflict, "agent belongs to an active 8+2 relay; finish or stop the relay before archiving")
		return
	}

	h.ArchiveAgent(w, r)
}

const managementUSDTicksPerDollar = 1e10

type managementUsageAgentSummary struct {
	AgentID                  string  `json:"agent_id"`
	AgentName                string  `json:"agent_name,omitempty"`
	InputTokens              int64   `json:"input_tokens"`
	OutputTokens             int64   `json:"output_tokens"`
	CacheReadTokens          int64   `json:"cache_read_tokens"`
	CacheWriteTokens         int64   `json:"cache_write_tokens"`
	TotalTokens              int64   `json:"total_tokens"`
	CostUSDTicks             int64   `json:"cost_usd_ticks"`
	CostUSD                  float64 `json:"cost_usd"`
	UncostedInputTokens      int64   `json:"uncosted_input_tokens"`
	UncostedOutputTokens     int64   `json:"uncosted_output_tokens"`
	UncostedCacheReadTokens  int64   `json:"uncosted_cache_read_tokens"`
	UncostedCacheWriteTokens int64   `json:"uncosted_cache_write_tokens"`
}

type managementUsageProjectSummary struct {
	ProjectID                string  `json:"project_id"`
	ProjectTitle             string  `json:"project_title,omitempty"`
	InputTokens              int64   `json:"input_tokens"`
	OutputTokens             int64   `json:"output_tokens"`
	CacheReadTokens          int64   `json:"cache_read_tokens"`
	CacheWriteTokens         int64   `json:"cache_write_tokens"`
	TotalTokens              int64   `json:"total_tokens"`
	CostUSDTicks             int64   `json:"cost_usd_ticks"`
	CostUSD                  float64 `json:"cost_usd"`
	UncostedInputTokens      int64   `json:"uncosted_input_tokens"`
	UncostedOutputTokens     int64   `json:"uncosted_output_tokens"`
	UncostedCacheReadTokens  int64   `json:"uncosted_cache_read_tokens"`
	UncostedCacheWriteTokens int64   `json:"uncosted_cache_write_tokens"`
	TaskCount                int32   `json:"task_count"`
}

type managementUsageSummaryResponse struct {
	Days                     int                             `json:"days"`
	WindowStart              string                          `json:"window_start"`
	InputTokens              int64                           `json:"input_tokens"`
	OutputTokens             int64                           `json:"output_tokens"`
	CacheReadTokens          int64                           `json:"cache_read_tokens"`
	CacheWriteTokens         int64                           `json:"cache_write_tokens"`
	TotalTokens              int64                           `json:"total_tokens"`
	CostUSDTicks             int64                           `json:"cost_usd_ticks"`
	TotalCostUSD             float64                         `json:"total_cost_usd"`
	UncostedInputTokens      int64                           `json:"uncosted_input_tokens"`
	UncostedOutputTokens     int64                           `json:"uncosted_output_tokens"`
	UncostedCacheReadTokens  int64                           `json:"uncosted_cache_read_tokens"`
	UncostedCacheWriteTokens int64                           `json:"uncosted_cache_write_tokens"`
	ByAgent                  []managementUsageAgentSummary   `json:"by_agent"`
	ByProject                []managementUsageProjectSummary `json:"by_project"`
}

func (h *Handler) managementUsageSummary(w http.ResponseWriter, r *http.Request) {
	workspaceID := h.resolveWorkspaceID(r)
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return
	}
	restricted, ok := h.dashboardRestrictedAgents(w, r, workspaceID, member.Role)
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	tz := h.resolveViewingTZ(r)
	window := h.dashboardCutoff(w, r, workspaceID, tz, 1)

	rows, err := h.listDashboardUsageByAgent(r.Context(), parseUUID(workspaceID), window.since, pgtype.UUID{}, "", pgtype.UUID{})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load usage summary")
		return
	}
	projectRows, err := h.listDashboardUsageByProject(r.Context(), parseUUID(workspaceID), window.since, pgtype.UUID{}, "", pgtype.UUID{}, hidden.Param())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load usage summary")
		return
	}
	folded := foldRestrictedUsageByAgent(rows, restricted)

	agentNames := map[string]string{}
	if agents, err := h.Queries.ListAgents(r.Context(), parseUUID(workspaceID)); err == nil {
		for _, a := range agents {
			id := uuidToString(a.ID)
			if _, hidden := restricted[id]; !hidden {
				agentNames[id] = a.Name
			}
		}
	}

	summary := managementUsageSummaryResponse{
		Days:        window.returnedDays(),
		WindowStart: window.since.Time.UTC().Format(time.RFC3339),
	}
	byAgentMap := make(map[string]*managementUsageAgentSummary)
	for _, row := range folded {
		summary.InputTokens += row.InputTokens
		summary.OutputTokens += row.OutputTokens
		summary.CacheReadTokens += row.CacheReadTokens
		summary.CacheWriteTokens += row.CacheWriteTokens
		summary.CostUSDTicks += row.CostUSDTicks
		summary.UncostedInputTokens += row.UncostedInputTokens
		summary.UncostedOutputTokens += row.UncostedOutputTokens
		summary.UncostedCacheReadTokens += row.UncostedCacheReadTokens
		summary.UncostedCacheWriteTokens += row.UncostedCacheWriteTokens

		entry, exists := byAgentMap[row.AgentID]
		if !exists {
			entry = &managementUsageAgentSummary{
				AgentID:   row.AgentID,
				AgentName: agentNames[row.AgentID],
			}
			byAgentMap[row.AgentID] = entry
		}
		entry.InputTokens += row.InputTokens
		entry.OutputTokens += row.OutputTokens
		entry.CacheReadTokens += row.CacheReadTokens
		entry.CacheWriteTokens += row.CacheWriteTokens
		entry.CostUSDTicks += row.CostUSDTicks
		entry.UncostedInputTokens += row.UncostedInputTokens
		entry.UncostedOutputTokens += row.UncostedOutputTokens
		entry.UncostedCacheReadTokens += row.UncostedCacheReadTokens
		entry.UncostedCacheWriteTokens += row.UncostedCacheWriteTokens
	}
	summary.TotalTokens = summary.InputTokens + summary.OutputTokens + summary.CacheReadTokens + summary.CacheWriteTokens
	summary.TotalCostUSD = float64(summary.CostUSDTicks) / managementUSDTicksPerDollar

	byAgent := make([]managementUsageAgentSummary, 0, len(byAgentMap))
	for _, entry := range byAgentMap {
		entry.TotalTokens = entry.InputTokens + entry.OutputTokens + entry.CacheReadTokens + entry.CacheWriteTokens
		entry.CostUSD = float64(entry.CostUSDTicks) / managementUSDTicksPerDollar
		byAgent = append(byAgent, *entry)
	}
	sort.Slice(byAgent, func(i, j int) bool {
		if byAgent[i].CostUSDTicks != byAgent[j].CostUSDTicks {
			return byAgent[i].CostUSDTicks > byAgent[j].CostUSDTicks
		}
		if byAgent[i].TotalTokens != byAgent[j].TotalTokens {
			return byAgent[i].TotalTokens > byAgent[j].TotalTokens
		}
		return byAgent[i].AgentID < byAgent[j].AgentID
	})
	summary.ByAgent = byAgent

	byProjectMap := make(map[string]*managementUsageProjectSummary)
	for _, row := range projectRows {
		entry, exists := byProjectMap[row.ProjectID]
		if !exists {
			entry = &managementUsageProjectSummary{
				ProjectID:    row.ProjectID,
				ProjectTitle: row.ProjectTitle,
			}
			byProjectMap[row.ProjectID] = entry
		}
		entry.InputTokens += row.InputTokens
		entry.OutputTokens += row.OutputTokens
		entry.CacheReadTokens += row.CacheReadTokens
		entry.CacheWriteTokens += row.CacheWriteTokens
		entry.CostUSDTicks += row.CostUSDTicks
		entry.UncostedInputTokens += row.UncostedInputTokens
		entry.UncostedOutputTokens += row.UncostedOutputTokens
		entry.UncostedCacheReadTokens += row.UncostedCacheReadTokens
		entry.UncostedCacheWriteTokens += row.UncostedCacheWriteTokens
		entry.TaskCount += row.TaskCount
	}
	byProject := make([]managementUsageProjectSummary, 0, len(byProjectMap))
	for _, entry := range byProjectMap {
		entry.TotalTokens = entry.InputTokens + entry.OutputTokens + entry.CacheReadTokens + entry.CacheWriteTokens
		entry.CostUSD = float64(entry.CostUSDTicks) / managementUSDTicksPerDollar
		byProject = append(byProject, *entry)
	}
	sort.Slice(byProject, func(i, j int) bool {
		if byProject[i].CostUSDTicks != byProject[j].CostUSDTicks {
			return byProject[i].CostUSDTicks > byProject[j].CostUSDTicks
		}
		if byProject[i].TotalTokens != byProject[j].TotalTokens {
			return byProject[i].TotalTokens > byProject[j].TotalTokens
		}
		return byProject[i].ProjectID < byProject[j].ProjectID
	})
	summary.ByProject = byProject
	writeJSON(w, http.StatusOK, summary)
}

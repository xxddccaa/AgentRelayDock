package handler

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

// relayMCPTool is one structured relay submission tool. Unlike the management
// tools, these take nested arrays and objects, so the schema is written out
// rather than derived from a flat field list.
type relayMCPTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

var relayMCPTools = []relayMCPTool{
	{
		Name:        issuerelay.ToolSubmitReview,
		Description: "Submit the round's review. Use APPROVE only when no item is A, B1 or B2; a B2 item requires BLOCKED. Items carry category A, B1, B2 or D, text (or title), optional options {a,b}, and an optional recommended A or B.",
		InputSchema: map[string]any{
			"type":                 "object",
			"additionalProperties": false,
			"properties": map[string]any{
				"verdict": map[string]any{"type": "string", "enum": []string{"APPROVE", "REVISE", "BLOCKED"}},
				"summary": map[string]any{"type": "string"},
				"items": map[string]any{
					"type": "array",
					"items": map[string]any{
						"type":                 "object",
						"additionalProperties": false,
						"properties": map[string]any{
							"category": map[string]any{"type": "string", "enum": []string{"A", "B1", "B2", "D"}},
							"title":    map[string]any{"type": "string"},
							"text":     map[string]any{"type": "string"},
							"options": map[string]any{
								"type":                 "object",
								"additionalProperties": false,
								"properties": map[string]any{
									"a": map[string]any{"type": "string"},
									"b": map[string]any{"type": "string"},
								},
							},
							"recommended": map[string]any{"type": "string", "enum": []string{"A", "B"}},
						},
						"required": []string{"category"},
					},
				},
			},
			"required": []string{"verdict"},
		},
	},
	{
		Name:        issuerelay.ToolSubmitLeadDecision,
		Description: "Submit the Lead Agent's B1 decision. UPDATE_FULL_TEST requires full_test_cmd naming the replacement command; APPROVE_AS_IS settles a full test the host could not run; ESCALATE_B2 sends the matter to a person.",
		InputSchema: map[string]any{
			"type":                 "object",
			"additionalProperties": false,
			"properties": map[string]any{
				"decision":      map[string]any{"type": "string", "enum": []string{"A", "B", "ESCALATE_B2", "UPDATE_FULL_TEST", "APPROVE_AS_IS"}},
				"rationale":     map[string]any{"type": "string"},
				"full_test_cmd": map[string]any{"type": "string"},
			},
			"required": []string{"decision"},
		},
	},
	{
		Name:        issuerelay.ToolSubmitFullTest,
		Description: "Submit the full acceptance result. Use FIXED_FOR_REVIEW only when the fix needs another review; FAIL when the failure still needs a coding round; ENV_BLOCKED when missing host dependencies prevented the suite from running. On PASS, pass the real commit_sha, branch, diff_stat, dirty_files and test_summary of the local commit so the approved run carries a delivery card.",
		InputSchema: map[string]any{
			"type":                 "object",
			"additionalProperties": false,
			"properties": map[string]any{
				"status":       map[string]any{"type": "string", "enum": []string{"PASS", "FAIL", "ENV_BLOCKED", "FIXED_FOR_REVIEW"}},
				"summary":      map[string]any{"type": "string"},
				"commit_sha":   map[string]any{"type": "string"},
				"branch":       map[string]any{"type": "string"},
				"diff_stat":    map[string]any{"type": "string"},
				"diff_preview": map[string]any{"type": "string"},
				"dirty_files":  map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
				"test_summary": map[string]any{"type": "string"},
			},
			"required": []string{"status"},
		},
	},
}

// RelayMCP serves the task-level MCP server for a relay stage. It is reachable
// only through the daemon's loopback broker with the task's own scoped token,
// so it never exposes the workspace management tools to a coder, reviewer or
// lead.
func (h *Handler) RelayMCP(w http.ResponseWriter, r *http.Request) {
	if !isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "a relay task token is required")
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
		response.Result, response.Error = h.dispatchRelayRPC(r, request.Method, request.Params)
	}
	writeJSON(w, http.StatusOK, response)
}

func (h *Handler) dispatchRelayRPC(r *http.Request, method string, params json.RawMessage) (any, *managementRPCError) {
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
			"serverInfo":      map[string]string{"name": "multica-relay", "version": "1"},
		}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		return map[string]any{"tools": relayMCPTools}, nil
	case "tools/call":
		var call struct {
			Name string          `json:"name"`
			Args json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(params, &call) != nil {
			return nil, &managementRPCError{-32602, "invalid tool call"}
		}
		if _, ok := issuerelay.SubmissionStageForTool(call.Name); !ok {
			return nil, &managementRPCError{-32602, "unknown relay tool"}
		}
		message, err := h.storeRelaySubmission(r, call.Name, call.Args)
		if err != nil {
			return map[string]any{
				"content": []map[string]string{{"type": "text", "text": err.Error()}},
				"isError": true,
			}, nil
		}
		return map[string]any{
			"content": []map[string]string{{"type": "text", "text": message}},
			"isError": false,
		}, nil
	default:
		return nil, &managementRPCError{-32601, "method not found"}
	}
}

// storeRelaySubmission validates one tool's arguments, checks that the calling
// task is the relay's active task for the matching stage, and persists the
// canonical payload. A repeat call from the same task overwrites the row.
func (h *Handler) storeRelaySubmission(r *http.Request, tool string, args json.RawMessage) (string, error) {
	task, run, err := h.relaySubmissionTarget(r, tool)
	if err != nil {
		return "", err
	}
	canonical, stage, err := validateRelaySubmission(tool, args)
	if err != nil {
		return "", err
	}
	if _, err := h.Queries.UpsertIssueRelaySubmission(r.Context(), db.UpsertIssueRelaySubmissionParams{
		ID:          dbid.NewV7(),
		WorkspaceID: run.WorkspaceID,
		IssueID:     run.IssueID,
		RelayRunID:  run.ID,
		TaskID:      task.ID,
		Stage:       stage,
		Tool:        tool,
		PayloadJson: canonical,
	}); err != nil {
		return "", fmt.Errorf("could not store the submission; retry the tool call")
	}
	return fmt.Sprintf("Stored this %s submission for the relay's %s stage.", tool, stage), nil
}

// relaySubmissionTarget resolves the caller's task and the relay run that
// dispatched it, rejecting a task that is no longer active and a tool that does
// not match the waiting stage.
func (h *Handler) relaySubmissionTarget(r *http.Request, tool string) (db.AgentTaskQueue, db.IssueRelayRun, error) {
	taskID, err := util.ParseUUID(r.Header.Get("X-Task-ID"))
	if err != nil {
		return db.AgentTaskQueue{}, db.IssueRelayRun{}, errors.New("the request carries no task identity")
	}
	task, err := h.Queries.GetAgentTask(r.Context(), taskID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return db.AgentTaskQueue{}, db.IssueRelayRun{}, errors.New("this task no longer exists")
		}
		return db.AgentTaskQueue{}, db.IssueRelayRun{}, errors.New("could not load this task; retry the tool call")
	}
	run, err := h.Queries.GetIssueRelayRunByActiveTask(r.Context(), task.ID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return db.AgentTaskQueue{}, db.IssueRelayRun{}, errors.New("this task is not the relay's active task")
		}
		return db.AgentTaskQueue{}, db.IssueRelayRun{}, errors.New("could not load the relay run; retry the tool call")
	}
	expected, ok := issuerelay.SubmissionStageForTool(tool)
	if !ok || run.Stage != expected {
		return db.AgentTaskQueue{}, db.IssueRelayRun{}, fmt.Errorf("%s is accepted only at the %s stage, but the relay is at %s", tool, expected, run.Stage)
	}
	return task, run, nil
}

// validateRelaySubmission decodes one tool's arguments strictly and returns
// the canonical JSON to persist with the stage it belongs to.
func validateRelaySubmission(tool string, args json.RawMessage) ([]byte, string, error) {
	strict := func(target any) error {
		decoder := json.NewDecoder(strings.NewReader(string(args)))
		decoder.DisallowUnknownFields()
		return decoder.Decode(target)
	}
	switch tool {
	case issuerelay.ToolSubmitReview:
		var submission issuerelay.ReviewSubmission
		if err := strict(&submission); err != nil {
			return nil, "", fmt.Errorf("invalid relay_submit_review arguments: %v", err)
		}
		normalized, err := submission.Normalize()
		if err != nil {
			return nil, "", err
		}
		payload, err := json.Marshal(normalized)
		if err != nil {
			return nil, "", errors.New("could not encode the review submission")
		}
		return payload, issuerelay.StageReviewing, nil
	case issuerelay.ToolSubmitLeadDecision:
		var submission issuerelay.LeadDecisionSubmission
		if err := strict(&submission); err != nil {
			return nil, "", fmt.Errorf("invalid relay_submit_lead_decision arguments: %v", err)
		}
		normalized, err := submission.Normalize()
		if err != nil {
			return nil, "", err
		}
		payload, err := json.Marshal(normalized)
		if err != nil {
			return nil, "", errors.New("could not encode the lead decision submission")
		}
		return payload, issuerelay.StageB1Pending, nil
	case issuerelay.ToolSubmitFullTest:
		var submission issuerelay.FullTestSubmission
		if err := strict(&submission); err != nil {
			return nil, "", fmt.Errorf("invalid relay_submit_full_test arguments: %v", err)
		}
		normalized, err := submission.Normalize()
		if err != nil {
			return nil, "", err
		}
		payload, err := json.Marshal(normalized)
		if err != nil {
			return nil, "", errors.New("could not encode the full-test submission")
		}
		return payload, issuerelay.StageFullTesting, nil
	}
	return nil, "", errors.New("unknown relay tool")
}

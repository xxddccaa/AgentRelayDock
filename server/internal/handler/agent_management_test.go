package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type managementTestResponse struct {
	Error  *managementRPCError `json:"error"`
	Result struct {
		Tools   []managementTool        `json:"tools"`
		IsError bool                    `json:"isError"`
		Content []struct{ Text string } `json:"content"`
	} `json:"result"`
}

func TestManagementRunPermissionsAndToolCalls(t *testing.T) {
	manager := createHandlerTestAgent(t, "Management test agent", nil)
	worker := createHandlerTestAgent(t, "Management test worker", nil)
	privateWorkspace := dbfx.Workspace(t, "Management foreign workspace", "management-foreign")
	privateIssue := dbfx.Issue(t, "Management foreign issue", testutil.Cols{"workspace_id": privateWorkspace})
	project := dbfx.Project(t, "Management test project")
	issue := dbfx.Issue(t, "Management test task", testutil.Cols{"project_id": project})
	squad := dbfx.Squad(t, "Management test squad", manager)
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	workerToken := managementTaskToken(t, worker, issue, testUserID)
	outsider := dbfx.User(t, "Management test member", "manager-member@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")
	memberToken := managementTaskToken(t, manager, issue, outsider)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.HandleFunc("/api/management/mcp", testHandler.AgentManagementMCP)
	router.With(RequireHumanActor).Put("/api/agents/{id}/management", testHandler.SetAgentManagement)
	request := func(token, method string, params any) *http.Request {
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		req.Header.Set("Authorization", "Bearer "+token)
		return req
	}
	setManagement := func(enabled bool) *http.Request {
		return testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": enabled}), "id", manager)
	}
	testutil.Call(t, router.ServeHTTP, request(managerToken, "tools/list", nil)).Want(http.StatusForbidden)
	grant := setManagement(true)
	grant.Header.Set("Authorization", "Bearer "+workerToken)
	testutil.Call(t, router.ServeHTTP, grant).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.SetAgentManagement, setManagement(true)).Want(http.StatusOK)
	workerRequest := request(workerToken, "tools/list", nil)
	workerRequest.Header.Set("X-Agent-ID", manager)
	testutil.Call(t, router.ServeHTTP, workerRequest).Want(http.StatusForbidden)
	testutil.Call(t, router.ServeHTTP, request(memberToken, "tools/list", nil)).Want(http.StatusForbidden)
	wrongWorkspace := request(managerToken, "tools/list", nil)
	wrongWorkspace.Header.Set("X-Workspace-ID", privateWorkspace)
	testutil.Call(t, router.ServeHTTP, wrongWorkspace).Want(http.StatusForbidden)
	var listed managementTestResponse
	testutil.Call(t, router.ServeHTTP, request(managerToken, "tools/list", nil)).Want(http.StatusOK).JSON(&listed)
	if len(listed.Result.Tools) != 48 {
		t.Fatalf("got %d management tools, want 48", len(listed.Result.Tools))
	}
	listedNames := make(map[string]bool, len(listed.Result.Tools))
	for _, tool := range listed.Result.Tools {
		listedNames[tool.Name] = true
	}
	for _, name := range []string{
		"project_resources", "project_resource_add", "project_resource_remove", "issue_get", "issue_update",
		"comment_list", "squad_list", "task_list", "task_messages", "runtime_update", "agent_archive", "relay_update_commands", "relay_metrics",
		"relay_queue_list", "relay_queue_reorder", "relay_queue_skip", "relay_batch_action",
		"autopilot_list", "autopilot_get", "autopilot_create", "autopilot_update", "autopilot_trigger", "autopilot_runs",
		"model_profile_list", "model_profile_upsert", "model_profile_delete", "usage_summary",
	} {
		if !listedNames[name] {
			t.Fatalf("management tool %s is not listed", name)
		}
	}

	call := func(tool string, args map[string]string) managementTestResponse {
		t.Helper()
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request(managerToken, "tools/call", map[string]any{"name": tool, "arguments": args})).Want(http.StatusOK).JSON(&result)
		return result
	}
	success := func(tool string, args map[string]string) string {
		t.Helper()
		result := call(tool, args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("%s failed: %+v", tool, result)
		}
		return result.Result.Content[0].Text
	}
	if got := success("project_list", nil); !strings.Contains(got, project) {
		t.Fatalf("expected project in %s", got)
	}
	if got := success("issue_list", map[string]string{"project_id": project}); !strings.Contains(got, issue) || strings.Contains(got, privateIssue) {
		t.Fatalf("unexpected issue list %s", got)
	}
	if result := call("issue_assign", map[string]string{"issue_id": privateIssue, "assignee_type": "agent", "assignee_id": worker}); !result.Result.IsError {
		t.Fatal("management must not assign an issue in another workspace")
	}
	for _, tool := range []string{"review_approve", "approval_grant", "set_agent_management", "relay_decision_resolve", "autopilot_delete"} {
		if result := call(tool, nil); result.Error == nil {
			t.Fatalf("management tool %s must not exist", tool)
		}
	}
	if result := call("issue_create", map[string]string{"title": "Management test create", "status": "approved"}); result.Error == nil {
		t.Fatal("issue creation must not set an approval status")
	}
	if result := call("agent_update", map[string]string{"agent_id": manager, "instructions": "Overwrite management agent"}); !result.Result.IsError {
		t.Fatal("management agent configuration changes must be human-only")
	}
	created := success("issue_create", map[string]string{"title": "Created by management test", "project_id": project})
	var createdIssue struct{ ID string }
	if err := json.Unmarshal([]byte(created), &createdIssue); err != nil || createdIssue.ID == "" {
		t.Fatalf("invalid created issue %s", created)
	}
	dbfx.Cleanup(t, `DELETE FROM issue WHERE id = $1`, createdIssue.ID)
	dbfx.Cleanup(t, `DELETE FROM comment WHERE issue_id = $1`, createdIssue.ID)
	dbfx.Cleanup(t, `DELETE FROM agent_task_queue WHERE issue_id = $1`, createdIssue.ID)
	workerReply := success("agent_create", map[string]string{"name": "Created management worker", "runtime_id": handlerTestRuntimeID(t)})
	var createdWorker struct{ ID string }
	if err := json.Unmarshal([]byte(workerReply), &createdWorker); err != nil || createdWorker.ID == "" {
		t.Fatalf("invalid created agent %s", workerReply)
	}
	dbfx.Cleanup(t, `DELETE FROM agent WHERE id = $1`, createdWorker.ID)
	dbfx.Cleanup(t, `DELETE FROM squad_member WHERE squad_id = $1 AND member_id = $2`, squad, createdWorker.ID)
	if got := success("agent_update", map[string]string{"agent_id": createdWorker.ID, "description": "Updated by management test"}); !strings.Contains(got, "Updated by management test") {
		t.Fatalf("agent update was not stored: %s", got)
	}
	success("squad_bind_roles", map[string]string{"squad_id": squad, "agent_id": createdWorker.ID, "role": "implementation"})
	success("squad_bind_roles", map[string]string{"squad_id": squad, "agent_id": createdWorker.ID, "role": "planning"})
	success("issue_assign", map[string]string{"issue_id": createdIssue.ID, "assignee_type": "agent", "assignee_id": worker})
	if got := success("comment_post", map[string]string{"issue_id": createdIssue.ID, "content": "Management test comment"}); !strings.Contains(got, manager) {
		t.Fatalf("comment must be attributed to the manager: %s", got)
	}
	runReply := success("run_trigger", map[string]string{"issue_id": createdIssue.ID})
	var run struct{ ID string }
	if err := json.Unmarshal([]byte(runReply), &run); err != nil || run.ID == "" {
		t.Fatalf("invalid run %s", runReply)
	}
	runArgs := map[string]string{"issue_id": createdIssue.ID, "run_id": run.ID}
	success("run_status", runArgs)
	success("run_cancel", runArgs)
	if got := success("run_status", runArgs); !strings.Contains(got, `"cancelled"`) {
		t.Fatalf("expected a cancelled run, got %s", got)
	}
	testutil.Call(t, testHandler.SetAgentManagement, setManagement(false)).Want(http.StatusOK)
	testutil.Call(t, router.ServeHTTP, request(managerToken, "tools/list", nil)).Want(http.StatusForbidden)
}

// agent_create accepts the agent's run settings in the same call, and the
// runtime's thinking-level validation still applies.
func TestManagementAgentCreateOptions(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Create options management agent", nil)
	tokenIssue := dbfx.Issue(t, "Create options management token issue")
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))
	runtimeID := createClaudeProviderRuntime(t)

	var created AgentResponse
	if err := json.Unmarshal([]byte(tools.success("agent_create", map[string]any{
		"name":                 "Create options target",
		"runtime_id":           runtimeID,
		"model":                "claude-opus-5-5",
		"thinking_level":       "high",
		"max_concurrent_tasks": 7,
	})), &created); err != nil {
		t.Fatalf("decode agent_create: %v", err)
	}
	dbfx.Cleanup(t, `DELETE FROM agent WHERE id = $1`, created.ID)
	if created.ID == "" || created.Model != "claude-opus-5-5" || created.ThinkingLevel != "high" || created.MaxConcurrentTasks != 7 {
		t.Fatalf("agent_create returned id=%q model=%q thinking_level=%q max_concurrent_tasks=%d",
			created.ID, created.Model, created.ThinkingLevel, created.MaxConcurrentTasks)
	}
	var stored struct {
		Model              pgtype.Text
		ThinkingLevel      pgtype.Text
		MaxConcurrentTasks int32
	}
	dbfx.QueryRow(t, `SELECT model, thinking_level, max_concurrent_tasks FROM agent WHERE id = $1`, created.ID).Scan(
		&stored.Model, &stored.ThinkingLevel, &stored.MaxConcurrentTasks,
	)
	if !stored.Model.Valid || stored.Model.String != "claude-opus-5-5" ||
		!stored.ThinkingLevel.Valid || stored.ThinkingLevel.String != "high" ||
		stored.MaxConcurrentTasks != 7 {
		t.Fatalf("agent_create stored model=%+v thinking_level=%+v max_concurrent_tasks=%d",
			stored.Model, stored.ThinkingLevel, stored.MaxConcurrentTasks)
	}

	tools.refusedWith("agent_create", map[string]any{
		"name": "Create options invalid thinking", "runtime_id": runtimeID,
		"model": "claude-opus-5-5", "thinking_level": "warp-speed",
	}, "thinking_level")
}

// A management agent may soft-archive ordinary temporary agents, but never
// itself, another management-enabled agent, a built-in system role, or an
// agent that still has active work.
func TestManagementAgentArchive(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Archive management agent", nil)
	tokenIssue := dbfx.Issue(t, "Archive management token issue")
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))
	runtimeID := handlerTestRuntimeID(t)

	archivedAt := func(id string) pgtype.Timestamptz {
		t.Helper()
		var value pgtype.Timestamptz
		dbfx.QueryRow(t, `SELECT archived_at FROM agent WHERE id = $1`, id).Scan(&value)
		return value
	}
	agentListed := func(id string) bool {
		t.Helper()
		var agents []struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal([]byte(tools.success("agent_list", nil)), &agents); err != nil {
			t.Fatalf("decode agent_list: %v", err)
		}
		for _, agent := range agents {
			if agent.ID == id {
				return true
			}
		}
		return false
	}
	directArchive := func(id string) *httptest.ResponseRecorder {
		t.Helper()
		req := withURLParam(newRequest(http.MethodPost, "/api/agents/"+id, nil), "id", id)
		req.Header.Set("X-Agent-ID", manager)
		recorder := httptest.NewRecorder()
		testHandler.managementArchiveAgent(recorder, req)
		return recorder
	}
	// The MCP result collapses every >=400 status into isError, so the direct
	// handler call pins the status code the guard or ArchiveAgent answered.
	wantArchiveStatus := func(id string, want int, body string) {
		t.Helper()
		recorder := directArchive(id)
		if recorder.Code != want {
			t.Fatalf("managementArchiveAgent(%s) status = %d, want %d: %s", id, recorder.Code, want, recorder.Body.String())
		}
		if body != "" && !strings.Contains(recorder.Body.String(), body) {
			t.Fatalf("managementArchiveAgent(%s) body %q does not name %q", id, recorder.Body.String(), body)
		}
	}

	target := dbfx.Agent(t, "Archive plain target", runtimeID)
	if !agentListed(target) {
		t.Fatal("plain target was not in agent_list before archiving")
	}
	var archived AgentResponse
	if err := json.Unmarshal([]byte(tools.success("agent_archive", map[string]string{"agent_id": target})), &archived); err != nil {
		t.Fatalf("decode agent_archive: %v", err)
	}
	if archived.ID != target || archived.ArchivedAt == nil || *archived.ArchivedAt == "" {
		t.Fatalf("agent_archive returned id=%q archived_at=%v, want the archived target", archived.ID, archived.ArchivedAt)
	}
	if !archivedAt(target).Valid {
		t.Fatal("agent_archive left archived_at NULL")
	}
	if agentListed(target) {
		t.Fatal("agent_list still returned an archived agent")
	}
	tools.refusedWith("agent_archive", map[string]string{"agent_id": target}, "already archived")
	wantArchiveStatus(target, http.StatusConflict, "already archived")

	tools.refusedWith("agent_archive", map[string]string{"agent_id": manager}, "itself")
	wantArchiveStatus(manager, http.StatusForbidden, "itself")
	if archivedAt(manager).Valid {
		t.Fatal("management agent archived itself")
	}

	managementPeer := dbfx.Agent(t, "Archive management peer", runtimeID, testutil.Cols{"management_enabled": true})
	tools.refusedWith("agent_archive", map[string]string{"agent_id": managementPeer}, "management")
	wantArchiveStatus(managementPeer, http.StatusForbidden, "management")
	if archivedAt(managementPeer).Valid {
		t.Fatal("archive guard let a management-enabled agent through")
	}

	systemRole := dbfx.Agent(t, "Archive relay coder", runtimeID, testutil.Cols{"system_key": "relay_coder"})
	tools.refusedWith("agent_archive", map[string]string{"agent_id": systemRole}, "system")
	wantArchiveStatus(systemRole, http.StatusForbidden, "system")
	if archivedAt(systemRole).Valid {
		t.Fatal("archive guard let a built-in system role through")
	}

	foreignWorkspace := dbfx.Workspace(t, "Archive foreign workspace", "archive-management-foreign")
	foreignRuntime := dbfx.Runtime(t, "Archive foreign runtime", testutil.Cols{"workspace_id": foreignWorkspace})
	foreignAgent := dbfx.Agent(t, "Archive foreign agent", foreignRuntime, testutil.Cols{"workspace_id": foreignWorkspace})
	tools.refusedWith("agent_archive", map[string]string{"agent_id": foreignAgent}, "agent not found")
	wantArchiveStatus(foreignAgent, http.StatusNotFound, "agent not found")
	if archivedAt(foreignAgent).Valid {
		t.Fatal("archive guard reached an agent in another workspace")
	}

	for _, status := range []string{"queued", "dispatched", "running", "waiting_local_directory", "deferred"} {
		busy := dbfx.Agent(t, "Archive busy task "+status, runtimeID)
		task := dbfx.Task(t, busy, testutil.Cols{"runtime_id": runtimeID, "status": status})
		tools.refusedWith("agent_archive", map[string]string{"agent_id": busy}, "active tasks")
		wantArchiveStatus(busy, http.StatusConflict, "active tasks")
		if archivedAt(busy).Valid {
			t.Fatalf("archive guard archived an agent with a %s task", status)
		}
		var gotStatus string
		dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, task).Scan(&gotStatus)
		if gotStatus != status {
			t.Fatalf("refused archive changed task status %q -> %q", status, gotStatus)
		}
	}

	for _, tc := range []struct{ stage, role string }{
		{"coding", "coder"},
		{"paused", "reviewer"},
		{"b2_blocked", "lead"},
		{"queued_dependency", "coder"},
	} {
		relayAgent := dbfx.Agent(t, "Archive relay "+tc.stage+" "+tc.role, runtimeID)
		otherCoder := dbfx.Agent(t, "Archive relay other coder "+tc.stage+tc.role, runtimeID)
		otherReviewer := dbfx.Agent(t, "Archive relay other reviewer "+tc.stage+tc.role, runtimeID)
		relayIssue := dbfx.Issue(t, "Archive relay issue "+tc.stage+" "+tc.role)
		cols := testutil.Cols{
			"id":                 uuid.NewString(),
			"workspace_id":       testWorkspaceID,
			"issue_id":           relayIssue,
			"coder_agent_id":     otherCoder,
			"reviewer_agent_id":  otherReviewer,
			"stage":              tc.stage,
			"round":              1,
			"created_by_user_id": testUserID,
		}
		switch tc.role {
		case "coder":
			cols["coder_agent_id"] = relayAgent
		case "reviewer":
			cols["reviewer_agent_id"] = relayAgent
		case "lead":
			cols["lead_agent_id"] = relayAgent
		}
		dbfx.Insert(t, "issue_relay_run", cols)
		tools.refusedWith("agent_archive", map[string]string{"agent_id": relayAgent}, "relay")
		wantArchiveStatus(relayAgent, http.StatusConflict, "relay")
		if archivedAt(relayAgent).Valid {
			t.Fatalf("archive guard archived an agent in a %s relay", tc.stage)
		}
	}

	done := dbfx.Agent(t, "Archive finished target", runtimeID)
	partner := dbfx.Agent(t, "Archive finished partner", runtimeID)
	doneTask := dbfx.Task(t, done, testutil.Cols{"runtime_id": runtimeID, "status": "completed", "completed_at": testutil.Raw("now()")})
	for _, stage := range []string{"approved", "failed"} {
		terminalIssue := dbfx.Issue(t, "Archive terminal relay issue "+stage)
		dbfx.Insert(t, "issue_relay_run", testutil.Cols{
			"id":                 uuid.NewString(),
			"workspace_id":       testWorkspaceID,
			"issue_id":           terminalIssue,
			"coder_agent_id":     done,
			"reviewer_agent_id":  partner,
			"lead_agent_id":      done,
			"stage":              stage,
			"round":              1,
			"created_by_user_id": testUserID,
		})
	}
	var finished AgentResponse
	if err := json.Unmarshal([]byte(tools.success("agent_archive", map[string]string{"agent_id": done})), &finished); err != nil {
		t.Fatalf("decode terminal agent_archive: %v", err)
	}
	if finished.ArchivedAt == nil || *finished.ArchivedAt == "" || !archivedAt(done).Valid {
		t.Fatal("agent_archive refused an agent whose only tasks and relays are terminal")
	}
	var doneTaskStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, doneTask).Scan(&doneTaskStatus)
	if doneTaskStatus != "completed" {
		t.Fatalf("archive changed a completed task status to %q", doneTaskStatus)
	}
}

func TestManagementRelayTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	manager := createHandlerTestAgent(t, "Relay management agent", nil)
	worker := createHandlerTestAgent(t, "Relay management worker", nil)
	tokenIssue := dbfx.Issue(t, "Relay management token issue")
	foreignWorkspace := dbfx.Workspace(t, "Relay management foreign workspace", "relay-management-foreign")
	foreignIssue := dbfx.Issue(t, "Relay management foreign issue", testutil.Cols{"workspace_id": foreignWorkspace})
	managerToken := managementTaskToken(t, manager, tokenIssue, testUserID)
	workerToken := managementTaskToken(t, worker, tokenIssue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.HandleFunc("/api/management/mcp", testHandler.AgentManagementMCP)
	request := func(token, method string, params any) *http.Request {
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		req.Header.Set("Authorization", "Bearer "+token)
		return req
	}
	call := func(token, tool string, args any) managementTestResponse {
		t.Helper()
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request(token, "tools/call", map[string]any{"name": tool, "arguments": args})).Want(http.StatusOK).JSON(&result)
		return result
	}
	success := func(tool string, args any) string {
		t.Helper()
		result := call(managerToken, tool, args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("%s failed: %+v", tool, result)
		}
		if strings.TrimSpace(result.Result.Content[0].Text) == "" {
			t.Fatalf("%s returned an empty body", tool)
		}
		return result.Result.Content[0].Text
	}

	startArgs := map[string]string{
		"issue_id":          f.issueID,
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"lead_agent_id":     f.leadID,
		"focused_test_cmd":  "go test ./internal/issuerelay/...",
		"full_test_cmd":     "make check",
	}
	var started relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_start", startArgs)), &started); err != nil {
		t.Fatalf("decode relay_start: %v", err)
	}
	if started.Run.Stage != "coding" || started.Run.Round != 1 {
		t.Fatalf("started relay = stage %q round %d, want coding round 1", started.Run.Stage, started.Run.Round)
	}
	if started.Run.CreatedByUserID != testUserID {
		t.Fatalf("relay creator = %q, want the management token's user %q", started.Run.CreatedByUserID, testUserID)
	}

	var current relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_get", map[string]string{"issue_id": f.issueID})), &current); err != nil {
		t.Fatalf("decode relay_get: %v", err)
	}
	if current.Run.Stage != "coding" || len(current.Decisions) != 0 {
		t.Fatalf("relay_get returned stage %q with %d decisions", current.Run.Stage, len(current.Decisions))
	}

	for _, stage := range []string{"", "coding"} {
		args := map[string]string{}
		if stage != "" {
			args["stage"] = stage
		}
		if got := success("relay_list", args); !strings.Contains(got, f.issueID) {
			t.Fatalf("relay_list stage %q did not return the workspace relay: %s", stage, got)
		}
	}
	if got := success("relay_list", map[string]string{"stage": "approved"}); strings.Contains(got, f.issueID) {
		t.Fatalf("relay_list approved filter returned a coding relay: %s", got)
	}
	if got := success("relay_metrics", nil); !strings.Contains(got, `"total_runs"`) || !strings.Contains(got, `"total_cost_usd_ticks"`) {
		t.Fatalf("relay_metrics returned unexpected body: %s", got)
	}
	if result := call(managerToken, "relay_list", map[string]string{"stage": "not-a-stage"}); !result.Result.IsError {
		t.Fatal("relay_list must reject an unknown stage")
	}

	var paused relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_pause", map[string]string{"issue_id": f.issueID})), &paused); err != nil {
		t.Fatalf("decode relay_pause: %v", err)
	}
	if paused.Run.Stage != "paused" {
		t.Fatalf("paused relay stage = %q, want paused", paused.Run.Stage)
	}

	// A management restart that omits the optional commands must keep the
	// stored ones: an omission cannot silently drop the full-test safety gate.
	if paused.Run.ActiveTaskID == nil {
		t.Fatal("paused relay lost its active task")
	}
	dbfx.Exec(t, `UPDATE agent_task_queue SET status = 'cancelled', completed_at = now() WHERE id = $1`, *paused.Run.ActiveTaskID)
	restartArgs := map[string]string{
		"issue_id":          f.issueID,
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
		"lead_agent_id":     f.leadID,
	}
	var restarted relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_start", restartArgs)), &restarted); err != nil {
		t.Fatalf("decode relay_start restart: %v", err)
	}
	if restarted.Run.Stage != "coding" {
		t.Fatalf("restarted relay stage = %q, want coding", restarted.Run.Stage)
	}
	if restarted.Run.FocusedTestCmd == nil || *restarted.Run.FocusedTestCmd != startArgs["focused_test_cmd"] {
		t.Fatalf("restart dropped focused_test_cmd: %v", restarted.Run.FocusedTestCmd)
	}
	if restarted.Run.FullTestCmd == nil || *restarted.Run.FullTestCmd != startArgs["full_test_cmd"] {
		t.Fatalf("restart dropped full_test_cmd: %v", restarted.Run.FullTestCmd)
	}
	if stored := f.run(t); stored.FocusedTestCmd.String != startArgs["focused_test_cmd"] || stored.FullTestCmd.String != startArgs["full_test_cmd"] {
		t.Fatalf("stored commands = %q / %q, want %q / %q",
			stored.FocusedTestCmd.String, stored.FullTestCmd.String,
			startArgs["focused_test_cmd"], startArgs["full_test_cmd"])
	}

	// Pause and resume still work after the restart.
	var pausedAgain relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_pause", map[string]string{"issue_id": f.issueID})), &pausedAgain); err != nil {
		t.Fatalf("decode second relay_pause: %v", err)
	}
	if pausedAgain.Run.Stage != "paused" {
		t.Fatalf("second pause stage = %q, want paused", pausedAgain.Run.Stage)
	}
	var resumed relayCallResponse
	if err := json.Unmarshal([]byte(success("relay_resume", map[string]string{"issue_id": f.issueID})), &resumed); err != nil {
		t.Fatalf("decode relay_resume: %v", err)
	}
	if resumed.Run.Stage != "coding" {
		t.Fatalf("resumed relay stage = %q, want coding", resumed.Run.Stage)
	}

	// A failed coding task blocks the run on a pending B2 red line; neither
	// resume nor a restart may let a management agent past it.
	failRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "coder failed")
	if run := f.run(t); run.Stage != "b2_blocked" {
		t.Fatalf("failed relay stage = %q, want b2_blocked", run.Stage)
	}
	if result := call(managerToken, "relay_resume", map[string]string{"issue_id": f.issueID}); !result.Result.IsError {
		t.Fatal("relay_resume must refuse while a B2 decision is pending")
	}
	if result := call(managerToken, "relay_start", startArgs); !result.Result.IsError {
		t.Fatal("relay_start must refuse while a B2 decision is pending")
	}
	blocked := f.run(t)
	if blocked.Stage != "b2_blocked" {
		t.Fatalf("relay_start changed the blocked stage to %q", blocked.Stage)
	}
	pending := 0
	for _, decision := range f.decisions(t, uuidToString(blocked.ID)) {
		if decision.Category == "b2" && decision.Status == "pending" {
			pending++
		}
	}
	if pending == 0 {
		t.Fatal("relay_start settled the pending B2 decision")
	}

	if result := call(managerToken, "relay_get", map[string]string{"issue_id": foreignIssue}); !result.Result.IsError {
		t.Fatal("relay_get must not read another workspace's issue")
	}
	foreignStart := map[string]string{
		"issue_id":          foreignIssue,
		"coder_agent_id":    f.coderID,
		"reviewer_agent_id": f.reviewerID,
	}
	if result := call(managerToken, "relay_start", foreignStart); !result.Result.IsError {
		t.Fatal("relay_start must not start a relay on another workspace's issue")
	}

	// A private project neither the run's originator nor the agent's owner
	// belongs to stays hidden: its relay must vanish from the list and its
	// issue must read as missing.
	totalRuns := func() int {
		t.Helper()
		var body struct {
			Metrics struct {
				TotalRuns int `json:"total_runs"`
			} `json:"metrics"`
		}
		if err := json.Unmarshal([]byte(success("relay_metrics", nil)), &body); err != nil {
			t.Fatalf("relay_metrics body is not JSON: %v", err)
		}
		return body.Metrics.TotalRuns
	}
	runsBeforePrivate := totalRuns()
	privateProject := dbfx.Project(t, "Relay management private project", testutil.Cols{"visibility": "private"})
	privateIssue := dbfx.Issue(t, "Relay management private issue", testutil.Cols{"project_id": privateProject})
	dbfx.Insert(t, "issue_relay_run", testutil.Cols{
		"id":                 uuid.NewString(),
		"workspace_id":       testWorkspaceID,
		"issue_id":           privateIssue,
		"coder_agent_id":     f.coderID,
		"reviewer_agent_id":  f.reviewerID,
		"stage":              "coding",
		"round":              1,
		"created_by_user_id": testUserID,
	})
	if got := success("relay_list", map[string]string{}); strings.Contains(got, privateIssue) {
		t.Fatalf("relay_list exposed a private project's relay: %s", got)
	}
	if after := totalRuns(); after != runsBeforePrivate {
		t.Fatalf("relay_metrics counted a hidden private relay: total_runs %d -> %d", runsBeforePrivate, after)
	}
	if result := call(managerToken, "relay_get", map[string]string{"issue_id": privateIssue}); !result.Result.IsError {
		t.Fatal("relay_get must not read an issue in a hidden private project")
	}

	testutil.Call(t, router.ServeHTTP, request(workerToken, "tools/call", map[string]any{
		"name": "relay_list", "arguments": map[string]string{},
	})).Want(http.StatusForbidden)
}

// The management agent has to see what it is managing: a project's bindings,
// an issue, its comments, its runs and a run's transcript, and it has to be
// able to set an agent's model. Everything outside the run's workspace, inside
// a hidden private project, or owned by another person stays unreadable.
func TestManagementContextTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Context management agent", nil)
	worker := createHandlerTestAgent(t, "Context management worker", nil)
	outsider := dbfx.User(t, "Context management outsider", "context-management-outsider@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")
	project := dbfx.Project(t, "Context management project")
	issue := dbfx.Issue(t, "Context management issue", testutil.Cols{"project_id": project})
	foreignWorkspace := dbfx.Workspace(t, "Context foreign workspace", "context-management-foreign")
	foreignProject := dbfx.Project(t, "Context foreign project", testutil.Cols{"workspace_id": foreignWorkspace})
	foreignIssue := dbfx.Issue(t, "Context foreign issue", testutil.Cols{"workspace_id": foreignWorkspace, "project_id": foreignProject})
	privateProject := dbfx.Project(t, "Context private project", testutil.Cols{"visibility": "private"})
	privateIssue := dbfx.Issue(t, "Context private issue", testutil.Cols{"project_id": privateProject})
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	call := func(tool string, args any) managementTestResponse {
		t.Helper()
		request := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
		})
		request.Header.Set("Authorization", "Bearer "+managerToken)
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request).Want(http.StatusOK).JSON(&result)
		return result
	}
	success := func(tool string, args any) string {
		t.Helper()
		result := call(tool, args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("%s failed: %+v", tool, result)
		}
		return result.Result.Content[0].Text
	}
	refused := func(tool string, args any) {
		t.Helper()
		if result := call(tool, args); result.Error != nil || !result.Result.IsError {
			t.Fatalf("%s accepted %v", tool, args)
		}
	}

	dbfx.Insert(t, "project_resource", testutil.Cols{
		"project_id": project, "workspace_id": testWorkspaceID,
		"resource_type": "local_directory", "resource_ref": `{"local_path":"/srv/context-management","daemon_id":"daemon-1","execution_mode":"in_place"}`, "position": 0,
	})
	if got := success("project_resources", map[string]string{"project_id": project}); !strings.Contains(got, "/srv/context-management") {
		t.Fatalf("project_resources did not return the bound directory: %s", got)
	}
	for _, hidden := range []string{foreignProject, privateProject} {
		refused("project_resources", map[string]string{"project_id": hidden})
	}

	if got := success("issue_get", map[string]string{"issue_id": issue}); !strings.Contains(got, "Context management issue") {
		t.Fatalf("issue_get did not return the issue: %s", got)
	}
	for _, hidden := range []string{foreignIssue, privateIssue} {
		refused("issue_get", map[string]string{"issue_id": hidden})
	}

	dbfx.Comment(t, issue, "first comment", testutil.Cols{"created_at": testutil.Raw("now() - interval '3 minutes'")})
	dbfx.Comment(t, issue, "second comment", testutil.Cols{"created_at": testutil.Raw("now() - interval '2 minutes'")})
	dbfx.Comment(t, issue, "third comment", testutil.Cols{"created_at": testutil.Raw("now() - interval '1 minute'")})
	comments := func(args any) []string {
		t.Helper()
		var rows []struct {
			Content string `json:"content"`
		}
		if err := json.Unmarshal([]byte(success("comment_list", args)), &rows); err != nil {
			t.Fatalf("decode comment_list: %v", err)
		}
		out := make([]string, len(rows))
		for i, row := range rows {
			out[i] = row.Content
		}
		return out
	}
	if got := comments(map[string]string{"issue_id": issue}); len(got) != 3 || got[0] != "first comment" || got[2] != "third comment" {
		t.Fatalf("comment_list = %v, want the three comments oldest first", got)
	}
	if got := comments(map[string]any{"issue_id": issue, "limit": 1, "offset": 1}); len(got) != 1 || got[0] != "second comment" {
		t.Fatalf("paged comment_list = %v, want only the second comment", got)
	}
	for _, hidden := range []string{foreignIssue, privateIssue} {
		refused("comment_list", map[string]string{"issue_id": hidden})
	}

	run := dbfx.Task(t, worker, testutil.Cols{
		"runtime_id": handlerTestRuntimeID(t), "issue_id": issue, "status": "completed", "completed_at": testutil.Raw("now()"),
	})
	if got := success("task_list", map[string]string{"issue_id": issue}); !strings.Contains(got, run) {
		t.Fatalf("task_list did not return the issue's run: %s", got)
	}
	for _, hidden := range []string{foreignIssue, privateIssue} {
		refused("task_list", map[string]string{"issue_id": hidden})
	}

	dbfx.Insert(t, "task_message", testutil.Cols{"task_id": run, "seq": 1, "type": "text", "content": "first message"})
	dbfx.Insert(t, "task_message", testutil.Cols{"task_id": run, "seq": 2, "type": "text", "content": "second message"})
	if got := success("task_messages", map[string]string{"run_id": run}); !strings.Contains(got, "first message") || !strings.Contains(got, "second message") {
		t.Fatalf("task_messages did not return the transcript: %s", got)
	}
	if got := success("task_messages", map[string]any{"run_id": run, "since": 1}); strings.Contains(got, "first message") || !strings.Contains(got, "second message") {
		t.Fatalf("task_messages since=1 did not start after the first message: %s", got)
	}
	foreignRun := dbfx.Task(t, worker, testutil.Cols{
		"runtime_id": handlerTestRuntimeID(t), "issue_id": foreignIssue, "status": "completed", "completed_at": testutil.Raw("now()"),
	})
	privateRun := dbfx.Task(t, worker, testutil.Cols{
		"runtime_id": handlerTestRuntimeID(t), "issue_id": privateIssue, "status": "completed", "completed_at": testutil.Raw("now()"),
	})
	chatSession := dbfx.ChatSession(t, worker, testutil.Cols{"creator_id": outsider})
	chatRun := dbfx.Task(t, worker, testutil.Cols{
		"runtime_id": handlerTestRuntimeID(t), "chat_session_id": chatSession, "status": "completed", "completed_at": testutil.Raw("now()"),
	})
	for _, hidden := range []string{foreignRun, privateRun, chatRun} {
		refused("task_messages", map[string]string{"run_id": hidden})
	}

	// An agent's model and thinking level are runtime-native settings a person
	// can change, so the management agent can too; a value the runtime's
	// provider does not know is refused instead of silently stored.
	target := createAgentOnRuntime(t, "Context management model agent", createClaudeProviderRuntime(t), "")
	var updated struct {
		Model         string `json:"model"`
		ThinkingLevel string `json:"thinking_level"`
	}
	if err := json.Unmarshal([]byte(success("agent_update", map[string]string{
		"agent_id": target, "model": "claude-opus-5-5", "thinking_level": "high",
	})), &updated); err != nil {
		t.Fatalf("decode agent_update: %v", err)
	}
	if updated.Model != "claude-opus-5-5" || updated.ThinkingLevel != "high" {
		t.Fatalf("agent_update stored model %q thinking level %q", updated.Model, updated.ThinkingLevel)
	}
	if err := json.Unmarshal([]byte(success("agent_update", map[string]string{"agent_id": target, "thinking_level": ""})), &updated); err != nil {
		t.Fatalf("decode agent_update clear: %v", err)
	}
	if updated.Model != "claude-opus-5-5" || updated.ThinkingLevel != "" {
		t.Fatalf("clearing the thinking level changed model %q thinking level %q", updated.Model, updated.ThinkingLevel)
	}
	refused("agent_update", map[string]string{"agent_id": target, "thinking_level": "warp-speed"})
	refused("agent_update", map[string]string{"agent_id": manager, "model": "claude-opus-5-5"})
}

// An issue edit changes the fields it names and nothing else: a call that names
// none is refused instead of writing the unchanged row, an edit never starts a
// run, and an issue the management run cannot see stays missing.
func TestManagementIssueUpdate(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Issue update management agent", nil)
	worker := createHandlerTestAgent(t, "Issue update worker", nil)
	project := dbfx.Project(t, "Issue update project")
	otherProject := dbfx.Project(t, "Issue update other project")
	issue := dbfx.Issue(t, "Issue update issue", testutil.Cols{"project_id": project})
	assigned := dbfx.Issue(t, "Issue update assigned issue", testutil.Cols{"status": "backlog", "assignee_type": "agent", "assignee_id": worker})
	tokenIssue := dbfx.Issue(t, "Issue update token issue")
	foreignWorkspace := dbfx.Workspace(t, "Issue update foreign workspace", "issue-update-foreign")
	foreignProject := dbfx.Project(t, "Issue update foreign project", testutil.Cols{"workspace_id": foreignWorkspace})
	foreignIssue := dbfx.Issue(t, "Issue update foreign issue", testutil.Cols{"workspace_id": foreignWorkspace})
	privateProject := dbfx.Project(t, "Issue update private project", testutil.Cols{"visibility": "private"})
	privateIssue := dbfx.Issue(t, "Issue update private issue", testutil.Cols{"project_id": privateProject})
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))

	type issueFields struct {
		Title       string  `json:"title"`
		Description *string `json:"description"`
		Status      string  `json:"status"`
		Priority    string  `json:"priority"`
		ProjectID   *string `json:"project_id"`
	}
	update := func(args map[string]any) issueFields {
		t.Helper()
		var out issueFields
		if err := json.Unmarshal([]byte(tools.success("issue_update", args)), &out); err != nil {
			t.Fatalf("decode issue_update: %v", err)
		}
		return out
	}

	got := update(map[string]any{
		"issue_id": issue, "title": "Renamed by management", "description": "Managed description", "priority": "high",
	})
	if got.Title != "Renamed by management" || got.Description == nil || *got.Description != "Managed description" || got.Priority != "high" {
		t.Fatalf("issue_update stored %+v", got)
	}
	if got.Status != "todo" || got.ProjectID == nil || *got.ProjectID != project {
		t.Fatalf("issue_update changed a field it was not given: %+v", got)
	}
	for _, status := range []string{"done", "cancelled"} {
		if got := update(map[string]any{"issue_id": issue, "status": status}); got.Status != status {
			t.Fatalf("issue_update status = %q, want %q", got.Status, status)
		}
	}
	if got := update(map[string]any{"issue_id": issue, "project_id": otherProject}); got.ProjectID == nil || *got.ProjectID != otherProject {
		t.Fatalf("issue_update did not move the issue: %+v", got)
	}

	var revision, after int64
	dbfx.QueryRow(t, `SELECT revision FROM issue WHERE id = $1`, issue).Scan(&revision)
	tools.refused("issue_update", map[string]string{"issue_id": issue})
	dbfx.QueryRow(t, `SELECT revision FROM issue WHERE id = $1`, issue).Scan(&after)
	if after != revision {
		t.Fatal("an issue_update that named no field still wrote the issue")
	}

	for _, args := range []map[string]any{
		{"issue_id": issue, "status": "not-a-status"},
		{"issue_id": issue, "priority": "p0"},
		{"issue_id": issue, "title": ""},
		{"issue_id": issue, "project_id": "not-a-uuid"},
		{"issue_id": issue, "project_id": foreignProject},
		{"issue_id": issue, "project_id": privateProject},
		{"issue_id": uuid.NewString(), "title": "Missing issue"},
	} {
		tools.refused("issue_update", args)
	}
	for _, hidden := range []struct{ id, title string }{
		{foreignIssue, "Issue update foreign issue"},
		{privateIssue, "Issue update private issue"},
	} {
		// A hidden issue answers like a missing one.
		tools.refusedWith("issue_update", map[string]string{"issue_id": hidden.id, "title": "Reached by management"}, "issue not found")
		var title string
		dbfx.QueryRow(t, `SELECT title FROM issue WHERE id = $1`, hidden.id).Scan(&title)
		if title != hidden.title {
			t.Fatalf("issue_update renamed a hidden issue to %q", title)
		}
	}
	for _, args := range []map[string]any{
		{"title": "No issue"},
		{"issue_id": issue, "assignee_id": worker},
		{"issue_id": issue, "title": 5},
		{"issue_id": issue, "title": nil},
	} {
		tools.rejected("issue_update", args)
	}

	// Promoting an assigned issue out of backlog is the one edit that would
	// start the assignee's run; the management agent starts runs explicitly.
	if got := update(map[string]any{"issue_id": assigned, "status": "in_progress"}); got.Status != "in_progress" {
		t.Fatalf("issue_update status = %q, want in_progress", got.Status)
	}
	if runs := dbfx.Count(t, `SELECT count(*) FROM agent_task_queue WHERE issue_id = $1`, assigned); runs != 0 {
		t.Fatalf("issue_update started %d runs", runs)
	}
}

// A project workflow bounds a management edit the way it bounds a person's: a
// status the workflow does not list is refused, and a column that hands the
// issue to a handler assigns it without starting the handler's run.
func TestManagementIssueUpdateWorkflowGuards(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	seedTestCatalog(t)
	manager := createHandlerTestAgent(t, "Issue update workflow agent", nil)
	worker := createHandlerTestAgent(t, "Issue update workflow worker", nil)
	tokenIssue := dbfx.Issue(t, "Issue update workflow token issue")
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))

	// The workflow adds todo, done and cancelled around the steps it is given,
	// which leaves in_review as the built-in status it does not list.
	workflow := createTestWorkflow(t, "Issue update "+workflowTestSuffix(), "in_progress")
	named := createWorkflowTestProject(t, "Issue update named workflow project")
	setProjectWorkflow(t, named, map[string]any{"workflow_id": workflow.ID}).Want(http.StatusOK)
	namedIssue := dbfx.Issue(t, "Issue update named workflow issue", testutil.Cols{"project_id": named, "status": "backlog"})
	tools.refused("issue_update", map[string]string{"issue_id": namedIssue, "status": "in_review"})
	if status, _, _ := issueStatusAndAssignee(t, namedIssue); status != "backlog" {
		t.Fatalf("a refused status change left the issue at %q", status)
	}

	delivery := deliveryProject(t, "Issue update delivery project", worker)
	deliveryIssue := dbfx.Issue(t, "Issue update delivery issue", testutil.Cols{"project_id": delivery})
	tools.success("issue_update", map[string]string{"issue_id": deliveryIssue, "status": "in_progress"})
	status, assigneeType, assigneeID := issueStatusAndAssignee(t, deliveryIssue)
	if status != "in_progress" || assigneeType != "agent" || assigneeID != worker {
		t.Fatalf("entering the handoff column left the issue at %q assigned to %s %s", status, assigneeType, assigneeID)
	}
	if runs := dbfx.Count(t, `SELECT count(*) FROM agent_task_queue WHERE issue_id = $1`, deliveryIssue); runs != 0 {
		t.Fatalf("entering the handoff column started %d runs", runs)
	}
}

// Binding a role takes a squad UUID, so the management agent has to be able to
// find one: squad_list answers with the workspace's squads, and the id it
// returns is the one squad_bind_roles takes.
func TestManagementSquadList(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Squad list management agent", nil)
	worker := createHandlerTestAgent(t, "Squad list worker", nil)
	tokenIssue := dbfx.Issue(t, "Squad list token issue")
	squad := dbfx.Squad(t, "Squad list squad", manager)
	dbfx.SquadMember(t, squad, "agent", manager, testutil.Cols{"role": "leader"})
	foreignWorkspace := dbfx.Workspace(t, "Squad list foreign workspace", "squad-list-foreign")
	dbfx.Squad(t, "Squad list foreign squad", manager, testutil.Cols{"workspace_id": foreignWorkspace})
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))
	dbfx.Cleanup(t, `DELETE FROM squad_member WHERE squad_id = $1 AND member_id = $2`, squad, worker)

	var listed []struct {
		ID            string `json:"id"`
		Name          string `json:"name"`
		LeaderID      string `json:"leader_id"`
		MemberCount   int    `json:"member_count"`
		MemberPreview []struct {
			MemberID string `json:"member_id"`
			Role     string `json:"role"`
		} `json:"member_preview"`
	}
	if err := json.Unmarshal([]byte(tools.success("squad_list", nil)), &listed); err != nil {
		t.Fatalf("decode squad_list: %v", err)
	}
	listedID := ""
	for _, row := range listed {
		if dbfx.Count(t, `SELECT count(*) FROM squad WHERE id = $1 AND workspace_id = $2`, row.ID, testWorkspaceID) != 1 {
			t.Fatalf("squad_list returned squad %s from outside the workspace", row.ID)
		}
		if row.ID != squad {
			continue
		}
		listedID = row.ID
		if row.Name != "Squad list squad" || row.LeaderID != manager || row.MemberCount != 1 ||
			len(row.MemberPreview) != 1 || row.MemberPreview[0].MemberID != manager || row.MemberPreview[0].Role != "leader" {
			t.Fatalf("squad_list returned %+v", row)
		}
	}
	if listedID == "" {
		t.Fatalf("squad_list did not return the workspace squad: %+v", listed)
	}

	var bound struct {
		SquadID  string `json:"squad_id"`
		MemberID string `json:"member_id"`
		Role     string `json:"role"`
	}
	if err := json.Unmarshal([]byte(tools.success("squad_bind_roles", map[string]string{
		"squad_id": listedID, "agent_id": worker, "role": "implementation",
	})), &bound); err != nil {
		t.Fatalf("decode squad_bind_roles: %v", err)
	}
	if bound.SquadID != squad || bound.MemberID != worker || bound.Role != "implementation" {
		t.Fatalf("squad_bind_roles bound %+v", bound)
	}
	tools.success("squad_bind_roles", map[string]string{"squad_id": listedID, "agent_id": worker, "role": "planning"})
	if roles := dbfx.Count(t, `SELECT count(*) FROM squad_member WHERE squad_id = $1 AND member_id = $2 AND role = 'planning'`, squad, worker); roles != 1 {
		t.Fatalf("rebinding the agent left %d planning memberships", roles)
	}
	tools.rejected("squad_list", map[string]any{"limit": 1})
}

// A project's resources decide where its runs work, so both tools act on the
// project the management run can see and on nothing else: not another
// workspace's project, not a hidden private one, and not a resource that
// belongs to a different project.
func TestManagementProjectResourceTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Resource tools management agent", nil)
	project := dbfx.Project(t, "Resource tools project")
	otherProject := dbfx.Project(t, "Resource tools other project")
	tokenIssue := dbfx.Issue(t, "Resource tools token issue")
	foreignWorkspace := dbfx.Workspace(t, "Resource tools foreign workspace", "resource-tools-foreign")
	foreignProject := dbfx.Project(t, "Resource tools foreign project", testutil.Cols{"workspace_id": foreignWorkspace})
	privateProject := dbfx.Project(t, "Resource tools private project", testutil.Cols{"visibility": "private"})
	tools := newManagementToolClient(t, manager, managementTaskToken(t, manager, tokenIssue, testUserID))

	type resource struct {
		ID           string          `json:"id"`
		ProjectID    string          `json:"project_id"`
		ResourceType string          `json:"resource_type"`
		ResourceRef  json.RawMessage `json:"resource_ref"`
		Label        *string         `json:"label"`
		Position     int32           `json:"position"`
	}
	add := func(projectID, resourceType, ref string, extra map[string]any) resource {
		t.Helper()
		args := map[string]any{"project_id": projectID, "resource_type": resourceType, "resource_ref": ref}
		for key, value := range extra {
			args[key] = value
		}
		var out resource
		if err := json.Unmarshal([]byte(tools.success("project_resource_add", args)), &out); err != nil {
			t.Fatalf("decode project_resource_add: %v", err)
		}
		dbfx.Cleanup(t, `DELETE FROM project_resource WHERE id = $1`, out.ID)
		return out
	}
	listed := func(projectID string) []resource {
		t.Helper()
		var out struct {
			Resources []resource `json:"resources"`
		}
		if err := json.Unmarshal([]byte(tools.success("project_resources", map[string]string{"project_id": projectID})), &out); err != nil {
			t.Fatalf("decode project_resources: %v", err)
		}
		return out.Resources
	}
	holds := func(projectID, resourceID string) bool {
		t.Helper()
		for _, row := range listed(projectID) {
			if row.ID == resourceID {
				return true
			}
		}
		return false
	}

	directory := add(project, "local_directory", `{"local_path":"/srv/resource-tools","daemon_id":"daemon-1","execution_mode":"in_place"}`,
		map[string]any{"label": "Resource tools", "position": 3})
	if directory.ProjectID != project || directory.ResourceType != "local_directory" ||
		!strings.Contains(string(directory.ResourceRef), "/srv/resource-tools") ||
		directory.Label == nil || *directory.Label != "Resource tools" || directory.Position != 3 {
		t.Fatalf("project_resource_add stored %+v", directory)
	}
	repo := add(project, "github_repo", `{"url":"https://github.com/multica-ai/resource-tools"}`, nil)
	if !holds(project, directory.ID) || !holds(project, repo.ID) {
		t.Fatalf("project_resources did not return the bound resources: %+v", listed(project))
	}

	// One local directory per daemon, whatever its path or label.
	tools.refused("project_resource_add", map[string]string{
		"project_id": project, "resource_type": "local_directory",
		"resource_ref": `{"local_path":"/srv/other","daemon_id":"daemon-1"}`,
	})
	// A string that is not an object is named as such: the handler would only
	// report a body it cannot parse.
	tools.refusedWith("project_resource_add", map[string]string{
		"project_id": project, "resource_type": "local_directory", "resource_ref": "not-json",
	}, "resource_ref must be a JSON object")
	for _, args := range []map[string]any{
		{"project_id": project, "resource_type": "local_directory", "resource_ref": `["/srv/resource-tools"]`},
		{"project_id": project, "resource_type": "local_directory", "resource_ref": `{"local_path":"/srv/resource-tools"}`},
		{"project_id": project, "resource_type": "local_directory", "resource_ref": `{"local_path":"relative/path","daemon_id":"daemon-2"}`},
		{"project_id": project, "resource_type": "ftp", "resource_ref": `{"url":"ftp://example.test"}`},
	} {
		tools.refused("project_resource_add", args)
	}
	// Worktree mode needs a daemon that advertises it, and none is registered
	// under this id.
	tools.refusedWith("project_resource_add", map[string]string{
		"project_id": project, "resource_type": "local_directory",
		"resource_ref": `{"local_path":"/srv/parallel","daemon_id":"daemon-2","execution_mode":"worktree"}`,
	}, "daemon_version_unsupported")
	// A project in another workspace, and a private one the run cannot see,
	// both answer like a project that does not exist.
	for _, hidden := range []string{foreignProject, privateProject} {
		tools.refusedWith("project_resource_add", map[string]string{
			"project_id": hidden, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/multica-ai/hidden"}`,
		}, "project not found")
	}
	for _, args := range []map[string]any{
		{"project_id": project, "resource_type": "github_repo"},
		{"project_id": project, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/multica-ai/x"}`, "position": -1},
		{"project_id": project, "resource_type": "github_repo", "resource_ref": `{"url":"https://github.com/multica-ai/x"}`, "position": "1"},
	} {
		tools.rejected("project_resource_add", args)
	}

	if result := tools.call("project_resource_remove", map[string]string{"project_id": project, "resource_id": directory.ID}); result.Error != nil || result.Result.IsError {
		t.Fatalf("project_resource_remove failed: %+v", result)
	}
	if holds(project, directory.ID) || !holds(project, repo.ID) {
		t.Fatalf("project_resource_remove unbound the wrong resources: %+v", listed(project))
	}
	tools.refusedWith("project_resource_remove", map[string]string{"project_id": project, "resource_id": directory.ID}, "project resource not found")
	tools.refused("project_resource_remove", map[string]string{"project_id": project, "resource_id": "not-a-uuid"})
	// A resource is removed through the project that holds it, and a hidden
	// project answers like one that does not exist.
	tools.refusedWith("project_resource_remove", map[string]string{"project_id": otherProject, "resource_id": repo.ID}, "project resource not found")
	for _, hidden := range []string{foreignProject, privateProject} {
		tools.refusedWith("project_resource_remove", map[string]string{"project_id": hidden, "resource_id": repo.ID}, "project not found")
	}
	if !holds(project, repo.ID) {
		t.Fatal("a refused project_resource_remove unbound the resource")
	}
	tools.rejected("project_resource_remove", map[string]string{"project_id": project})
}

// A fixed test command must reach the relay where it stands: the run keeps its
// round and stage, and the management agent cannot touch a relay it may not
// see or one that is already approved.
func TestManagementRelayUpdateCommands(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newRelayFixture(t)
	manager := createHandlerTestAgent(t, "Relay commands management agent", nil)
	tokenIssue := dbfx.Issue(t, "Relay commands token issue")
	foreignWorkspace := dbfx.Workspace(t, "Relay commands foreign workspace", "relay-commands-foreign")
	foreignIssue := dbfx.Issue(t, "Relay commands foreign issue", testutil.Cols{"workspace_id": foreignWorkspace})
	privateProject := dbfx.Project(t, "Relay commands private project", testutil.Cols{"visibility": "private"})
	privateIssue := dbfx.Issue(t, "Relay commands private issue", testutil.Cols{"project_id": privateProject})
	managerToken := managementTaskToken(t, manager, tokenIssue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	call := func(tool string, args any) managementTestResponse {
		t.Helper()
		request := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
		})
		request.Header.Set("Authorization", "Bearer "+managerToken)
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request).Want(http.StatusOK).JSON(&result)
		return result
	}
	update := func(args any) relayCallResponse {
		t.Helper()
		result := call("relay_update_commands", args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("relay_update_commands failed: %+v", result)
		}
		var out relayCallResponse
		if err := json.Unmarshal([]byte(result.Result.Content[0].Text), &out); err != nil {
			t.Fatalf("decode relay_update_commands: %v", err)
		}
		return out
	}

	started := f.start(t, false, "just test")
	updated := update(map[string]string{"issue_id": f.issueID, "full_test_cmd": "cargo test -p relay"})
	if updated.Run.Stage != "coding" || updated.Run.Round != 1 || updated.Run.Revision != started.Run.Revision+1 {
		t.Fatalf("updated run = stage %q round %d revision %d", updated.Run.Stage, updated.Run.Round, updated.Run.Revision)
	}
	if updated.Run.ActiveTaskID == nil || *updated.Run.ActiveTaskID != *started.Run.ActiveTaskID {
		t.Fatalf("updating the commands changed the active task: %v", updated.Run.ActiveTaskID)
	}
	if updated.Run.FullTestCmd == nil || *updated.Run.FullTestCmd != "cargo test -p relay" {
		t.Fatalf("full_test_cmd = %v, want the new command", updated.Run.FullTestCmd)
	}
	if updated.Run.FocusedTestCmd == nil || *updated.Run.FocusedTestCmd != "go test ./internal/issuerelay/..." {
		t.Fatalf("an omitted focused_test_cmd was not preserved: %v", updated.Run.FocusedTestCmd)
	}
	if stored := f.run(t); stored.FullTestCmd.String != "cargo test -p relay" || stored.Stage != "coding" || stored.Round != 1 {
		t.Fatalf("stored run = %+v", stored)
	}

	cleared := update(map[string]string{"issue_id": f.issueID, "focused_test_cmd": "   "})
	if cleared.Run.FocusedTestCmd != nil {
		t.Fatalf("a blank focused_test_cmd was not cleared: %v", cleared.Run.FocusedTestCmd)
	}
	if cleared.Run.FullTestCmd == nil || *cleared.Run.FullTestCmd != "cargo test -p relay" {
		t.Fatalf("clearing one command changed the other: %v", cleared.Run.FullTestCmd)
	}

	if result := call("relay_update_commands", map[string]string{"issue_id": f.issueID}); !result.Result.IsError {
		t.Fatal("relay_update_commands without a command must be refused")
	}
	for _, hidden := range []string{foreignIssue, privateIssue} {
		if result := call("relay_update_commands", map[string]string{"issue_id": hidden, "full_test_cmd": "make check"}); !result.Result.IsError {
			t.Fatalf("relay_update_commands accepted issue %s", hidden)
		}
	}

	// A pending red line is a question only a person can answer. A management
	// agent must not change the commands under it — the person is being asked
	// about a run whose full-test gate could quietly disappear — while a person
	// still fixes the command where the run stands.
	failRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "coder failed")
	if run := f.run(t); run.Stage != "b2_blocked" {
		t.Fatalf("failed relay stage = %q, want b2_blocked", run.Stage)
	}
	if result := call("relay_update_commands", map[string]string{"issue_id": f.issueID, "full_test_cmd": "make check"}); !result.Result.IsError {
		t.Fatal("relay_update_commands must refuse while a B2 decision is pending")
	}
	if stored := f.run(t); stored.FullTestCmd.String != "cargo test -p relay" || stored.Stage != "b2_blocked" {
		t.Fatalf("a refused management update changed the run: %+v", stored)
	}
	if w := patchRelayCommands(f.issueID, map[string]any{"full_test_cmd": "make check"}); w.Code != http.StatusOK {
		t.Fatalf("a person replacing the command under a pending B2: %d %s", w.Code, w.Body.String())
	}
	if stored := f.run(t); stored.FullTestCmd.String != "make check" {
		t.Fatalf("the person's update was not stored: %+v", stored)
	}

	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'approved' WHERE issue_id = $1`, f.issueID)
	if result := call("relay_update_commands", map[string]string{"issue_id": f.issueID, "full_test_cmd": "make check"}); !result.Result.IsError {
		t.Fatal("relay_update_commands must refuse an approved relay")
	}
}

// An issue's run history and a run's transcript grow with the work, so both
// tools answer with a bounded page. A transcript whose agent restricts its tool
// details stays restricted for a management agent, which is a machine
// credential like any other.
func TestManagementRunToolsPageAndHideRestrictedDetails(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Run tools management agent", nil)
	worker := createHandlerTestAgent(t, "Run tools management worker", nil)
	issue := dbfx.Issue(t, "Run tools management issue")
	tokenIssue := dbfx.Issue(t, "Run tools token issue")
	managerToken := managementTaskToken(t, manager, tokenIssue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	call := func(tool string, args any) managementTestResponse {
		t.Helper()
		request := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
		})
		request.Header.Set("Authorization", "Bearer "+managerToken)
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request).Want(http.StatusOK).JSON(&result)
		return result
	}
	success := func(tool string, args any) string {
		t.Helper()
		result := call(tool, args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("%s failed: %+v", tool, result)
		}
		return result.Result.Content[0].Text
	}

	completedRun := func(age string) string {
		t.Helper()
		return dbfx.Task(t, worker, testutil.Cols{
			"runtime_id": handlerTestRuntimeID(t), "issue_id": issue, "status": "completed",
			"completed_at": testutil.Raw("now()"), "created_at": testutil.Raw("now() - interval '" + age + "'"),
		})
	}
	oldest, middle, newest := completedRun("3 minutes"), completedRun("2 minutes"), completedRun("1 minute")
	runIDs := func(args any) []string {
		t.Helper()
		var rows []struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal([]byte(success("task_list", args)), &rows); err != nil {
			t.Fatalf("decode task_list: %v", err)
		}
		out := make([]string, len(rows))
		for i, row := range rows {
			out[i] = row.ID
		}
		return out
	}
	if got := runIDs(map[string]string{"issue_id": issue}); !reflect.DeepEqual(got, []string{newest, middle, oldest}) {
		t.Fatalf("task_list = %v, want the three runs newest first", got)
	}
	if got := runIDs(map[string]any{"issue_id": issue, "limit": 1, "offset": 1}); !reflect.DeepEqual(got, []string{middle}) {
		t.Fatalf("paged task_list = %v, want only the second run", got)
	}
	for _, args := range []map[string]any{
		{"issue_id": issue, "offset": 5},
		{"issue_id": issue, "limit": 0},
	} {
		if got := runIDs(args); len(got) != 0 {
			t.Fatalf("task_list %v = %v, want an empty page", args, got)
		}
	}
	if got := runIDs(map[string]any{"issue_id": issue, "limit": 1000}); len(got) != 3 {
		t.Fatalf("task_list with an oversized limit = %v, want every run on the page", got)
	}
	for _, invalid := range []any{-1, "2", 1.5} {
		if result := call("task_list", map[string]any{"issue_id": issue, "limit": invalid}); result.Error == nil {
			t.Fatalf("task_list accepted limit %v", invalid)
		}
	}

	for seq := 1; seq <= 5; seq++ {
		dbfx.Insert(t, "task_message", testutil.Cols{"task_id": middle, "seq": seq, "type": "text", "content": "message " + strconv.Itoa(seq)})
	}
	type message struct {
		Seq           int            `json:"seq"`
		Type          string         `json:"type"`
		Content       string         `json:"content"`
		Input         map[string]any `json:"input"`
		Output        string         `json:"output"`
		DetailsHidden bool           `json:"details_hidden"`
	}
	messages := func(args any) []message {
		t.Helper()
		var rows []message
		if err := json.Unmarshal([]byte(success("task_messages", args)), &rows); err != nil {
			t.Fatalf("decode task_messages: %v", err)
		}
		return rows
	}
	seqs := func(rows []message) []int {
		out := make([]int, len(rows))
		for i, row := range rows {
			out[i] = row.Seq
		}
		return out
	}
	for _, tc := range []struct {
		name string
		args map[string]any
		want []int
	}{
		{"no page", map[string]any{"run_id": middle}, []int{1, 2, 3, 4, 5}},
		{"limit", map[string]any{"run_id": middle, "limit": 2}, []int{1, 2}},
		{"since and limit", map[string]any{"run_id": middle, "since": 2, "limit": 2}, []int{3, 4}},
		{"since past the end", map[string]any{"run_id": middle, "since": 9}, []int{}},
		{"oversized limit", map[string]any{"run_id": middle, "limit": 1000}, []int{1, 2, 3, 4, 5}},
	} {
		if got := seqs(messages(tc.args)); !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("task_messages %s = %v, want %v", tc.name, got, tc.want)
		}
	}
	if result := call("task_messages", map[string]any{"run_id": middle, "offset": 1}); result.Error == nil {
		t.Fatal("task_messages accepted an offset it does not page with")
	}

	dbfx.Insert(t, "task_message", testutil.Cols{
		"task_id": newest, "seq": 1, "type": "tool_use", "tool": "shell", "content": "run the suite",
		"input": testutil.Raw(`'{"cmd":"make check"}'::jsonb`),
	})
	dbfx.Insert(t, "task_message", testutil.Cols{
		"task_id": newest, "seq": 2, "type": "tool_result", "tool": "shell", "output": "secret tool output",
	})
	dbfx.Insert(t, "task_message", testutil.Cols{"task_id": newest, "seq": 3, "type": "text", "content": "visible prose"})

	dbfx.Exec(t, `UPDATE agent SET tool_details_visibility = 'restricted' WHERE id = $1`, worker)
	hidden := messages(map[string]string{"run_id": newest})
	if len(hidden) != 3 || hidden[0].Type != "tool_use" || hidden[1].Type != "tool_result" || hidden[2].Type != "text" {
		t.Fatalf("restricted transcript = %+v, want the three messages", hidden)
	}
	if !hidden[0].DetailsHidden || len(hidden[0].Input) != 0 || hidden[0].Content != "" ||
		!hidden[1].DetailsHidden || hidden[1].Output != "" {
		t.Fatalf("restricted tool details were not hidden: %+v", hidden)
	}
	if hidden[2].DetailsHidden || hidden[2].Content != "visible prose" {
		t.Fatalf("prose is not a tool detail: %+v", hidden[2])
	}
	raw := success("task_messages", map[string]string{"run_id": newest})
	for _, secret := range []string{"make check", "run the suite", "secret tool output"} {
		if strings.Contains(raw, secret) {
			t.Fatalf("restricted transcript leaked %q: %s", secret, raw)
		}
	}

	dbfx.Exec(t, `UPDATE agent SET tool_details_visibility = 'everyone' WHERE id = $1`, worker)
	shown := messages(map[string]string{"run_id": newest})
	if shown[0].DetailsHidden || shown[0].Input["cmd"] != "make check" || shown[0].Content != "run the suite" ||
		shown[1].DetailsHidden || shown[1].Output != "secret tool output" {
		t.Fatalf("an unrestricted agent's tool details were not returned: %+v", shown)
	}
}

// The page sizes are what keeps a call that names no page bounded; the tools
// cannot show that with the few rows a fixture holds.
func TestWindowManagementListBounds(t *testing.T) {
	rows := func(n int) *managementToolResponse {
		items := make([]int, n)
		for i := range items {
			items[i] = i
		}
		body, err := json.Marshal(items)
		if err != nil {
			t.Fatal(err)
		}
		result := &managementToolResponse{headers: make(http.Header), status: http.StatusOK}
		result.body.Write(body)
		return result
	}
	count := func(result *managementToolResponse) int {
		var items []int
		if err := json.Unmarshal(result.body.Bytes(), &items); err != nil {
			t.Fatalf("decode windowed body %q: %v", result.body.String(), err)
		}
		return len(items)
	}
	args := func(pairs ...any) map[string]json.RawMessage {
		out := map[string]json.RawMessage{}
		for i := 0; i < len(pairs); i += 2 {
			out[pairs[i].(string)] = json.RawMessage(pairs[i+1].(string))
		}
		return out
	}

	for _, tc := range []struct {
		name                   string
		rows                   int
		defaultLimit, maxLimit int
		args                   map[string]json.RawMessage
		want                   int
	}{
		{"default page", 60, 50, 200, nil, 50},
		{"default page under the limit", 3, 50, 200, nil, 3},
		{"oversized limit is capped", 250, 50, 200, args("limit", "1000"), 200},
		{"limit and offset", 10, 50, 200, args("limit", "3", "offset", "2"), 3},
		{"offset past the end", 10, 50, 200, args("offset", "20"), 0},
		{"limit zero", 10, 50, 200, args("limit", "0"), 0},
		{"unbounded tool keeps every row", 10, 0, 0, nil, 10},
		{"unbounded tool honours the limit", 10, 0, 0, args("limit", "4"), 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := rows(tc.rows)
			windowManagementList(result, tc.args, tc.defaultLimit, tc.maxLimit)
			if got := count(result); got != tc.want {
				t.Fatalf("windowed %d rows to %d, want %d", tc.rows, got, tc.want)
			}
		})
	}

	failed := rows(10)
	failed.status = http.StatusBadRequest
	windowManagementList(failed, args("limit", "1"), 50, 200)
	if count(failed) != 10 {
		t.Fatal("an error response was windowed")
	}
}

func TestManagementRuntimeModelPricing(t *testing.T) {
	manager := createHandlerTestAgent(t, "Pricing management agent", nil)
	worker := createHandlerTestAgent(t, "Pricing worker", nil)
	issue := dbfx.Issue(t, "Pricing management issue")
	runtime := dbfx.Runtime(t, "Pricing runtime")
	otherRuntime := dbfx.Runtime(t, "Other pricing runtime")
	foreignWorkspace := dbfx.Workspace(t, "Foreign pricing workspace", "foreign-pricing")
	foreignRuntime := dbfx.Runtime(t, "Foreign pricing runtime", testutil.Cols{"workspace_id": foreignWorkspace})
	privateOwner := dbfx.User(t, "Pricing private owner", "pricing-private-owner@example.test")
	privateRuntime := dbfx.Runtime(t, "Private pricing runtime", testutil.Cols{"owner_id": privateOwner})
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	workerToken := managementTaskToken(t, worker, issue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	request := func(token, tool string, args any) *http.Request {
		request := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
		})
		request.Header.Set("Authorization", "Bearer "+token)
		return request
	}
	call := func(tool string, args any) managementTestResponse {
		t.Helper()
		var result managementTestResponse
		testutil.Call(t, router.ServeHTTP, request(managerToken, tool, args)).Want(http.StatusOK).JSON(&result)
		return result
	}
	success := func(tool string, args any) string {
		t.Helper()
		result := call(tool, args)
		if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
			t.Fatalf("%s failed: %+v", tool, result)
		}
		return result.Result.Content[0].Text
	}
	const setTool = "runtime_model_pricing_set"
	const listTool = "runtime_model_pricing_list"
	const removeTool = "runtime_model_pricing_remove"
	const model = "deepseek-v4.1-flash"
	pricing := runtimeModelPricing{Input: 0.5, Output: 2, CacheRead: 0, CacheWrite: 0.5, SourceURL: "https://example.com/pricing"}
	args := map[string]any{"runtime_id": runtime, "model": model, "input": pricing.Input, "output": pricing.Output, "cache_read": pricing.CacheRead, "cache_write": pricing.CacheWrite, "source_url": pricing.SourceURL}
	testutil.Call(t, router.ServeHTTP, request(workerToken, setTool, args)).Want(http.StatusForbidden)
	if got := success("runtime_list", nil); !strings.Contains(got, runtime) || strings.Contains(got, foreignRuntime) {
		t.Fatalf("expected workspace runtime in list, got %s", got)
	}
	for _, inaccessible := range []string{foreignRuntime, privateRuntime} {
		args["runtime_id"] = inaccessible
		if result := call(setTool, args); !result.Result.IsError {
			t.Fatalf("accepted write to inaccessible runtime %s", inaccessible)
		}
	}
	args["runtime_id"] = runtime
	for _, invalid := range []any{nil, "0.5", -1} {
		args["input"] = invalid
		if result := call(setTool, args); result.Error == nil {
			t.Fatalf("accepted invalid input rate %v", invalid)
		}
	}
	delete(args, "input")
	if result := call(setTool, args); result.Error == nil {
		t.Fatal("accepted a missing rate")
	}
	args["input"] = pricing.Input
	args["source_url"] = "file:///pricing"
	if result := call(setTool, args); !result.Result.IsError {
		t.Fatal("accepted a non-web source")
	}
	args["source_url"] = pricing.SourceURL
	success(setTool, args)
	var stored map[string]runtimeModelPricing
	if err := json.Unmarshal([]byte(success(listTool, map[string]string{"runtime_id": runtime})), &stored); err != nil || stored[model] != pricing {
		t.Fatalf("expected saved rates and source, got %+v (%v)", stored, err)
	}
	if got := success(listTool, map[string]string{"runtime_id": otherRuntime}); strings.TrimSpace(got) != "{}" {
		t.Fatalf("pricing changed for another runtime: %s", got)
	}

	task := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{"task_id": task, "provider": "codex", "model": model, "input_tokens": 1000000})
	dbfx.InsertNoID(t, "task_usage_hourly", testutil.Cols{
		"bucket_hour": testutil.Raw("date_trunc('hour', now())"), "workspace_id": testWorkspaceID,
		"runtime_id": runtime, "agent_id": worker, "provider": "codex", "model": model, "input_tokens": 1000000,
	}, "runtime_id = $1", runtime)
	for _, endpoint := range []struct {
		path    string
		handler http.HandlerFunc
	}{
		{"/usage", testHandler.GetRuntimeUsage},
		{"/usage/by-agent", testHandler.GetRuntimeUsageByAgent},
		{"/usage/by-hour", testHandler.GetRuntimeUsageByHour},
	} {
		req := testutil.WithURLParams(newRequest(http.MethodGet, "/api/runtimes/"+runtime+endpoint.path, nil), "runtimeId", runtime)
		var rows []struct {
			Model   string               `json:"model"`
			Pricing *runtimeModelPricing `json:"model_pricing"`
		}
		testutil.Call(t, endpoint.handler, req).Want(http.StatusOK).JSON(&rows)
		if len(rows) != 1 || rows[0].Model != model || rows[0].Pricing == nil || *rows[0].Pricing != pricing {
			t.Fatalf("%s did not attach the saved model price: %+v", endpoint.path, rows)
		}
	}
	success(removeTool, map[string]string{"runtime_id": runtime, "model": model})
	if got := success(listTool, map[string]string{"runtime_id": runtime}); strings.TrimSpace(got) != "{}" {
		t.Fatalf("price was not removed: %s", got)
	}
}

func TestManagementRuntimeModelPricingBackfillsZeroAndNullCosts(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	lockRollupSingleton(t)
	manager := createHandlerTestAgent(t, "Pricing backfill manager", nil)
	worker := createHandlerTestAgent(t, "Pricing backfill worker", nil)
	issue := dbfx.Issue(t, "Pricing backfill issue")
	runtime := dbfx.Runtime(t, "Pricing backfill runtime")
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly WHERE runtime_id = $1`, runtime)
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly_dirty WHERE runtime_id = $1`, runtime)
	})
	otherRuntime := dbfx.Runtime(t, "Pricing backfill other runtime")
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)

	const (
		targetModel = "gemini-helium-high"
		otherModel  = "gpt-5.4"
		provider    = "antigravity"
	)

	// 1) NULL cost on target runtime + model -> must be backfilled
	taskNull := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskNull, "provider": provider, "model": targetModel,
		"input_tokens": 100000, "output_tokens": 20000, "cache_read_tokens": 400000, "cache_write_tokens": 50000,
	})
	// 2) Zero cost on target runtime + model -> must be backfilled
	taskZero := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskZero, "provider": provider, "model": targetModel,
		"input_tokens": 200000, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "cost_usd_ticks": 0,
	})
	// 3) Non-zero provider-reported cost -> must NOT be overwritten
	const providerTicks int64 = 99999999
	taskNonZero := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskNonZero, "provider": provider, "model": targetModel,
		"input_tokens": 100000, "output_tokens": 20000, "cost_usd_ticks": providerTicks,
	})
	// 4) Other model on same runtime -> must NOT be touched
	taskOtherModel := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskOtherModel, "provider": provider, "model": otherModel,
		"input_tokens": 100000,
	})
	// 5) Same model on other runtime -> must NOT be touched
	taskOtherRuntime := dbfx.Task(t, worker, testutil.Cols{"runtime_id": otherRuntime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskOtherRuntime, "provider": provider, "model": targetModel,
		"input_tokens": 100000,
	})

	req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{
			"name": "runtime_model_pricing_set",
			"arguments": map[string]any{
				"runtime_id":  runtime,
				"model":       targetModel,
				"input":       1.5,
				"output":      7.5,
				"cache_read":  0.075,
				"cache_write": 1.5,
				"source_url":  "https://example.com/gemini-helium",
			},
		},
	})
	req.Header.Set("Authorization", "Bearer "+managerToken)
	var mcpResp managementTestResponse
	testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&mcpResp)
	if mcpResp.Error != nil || mcpResp.Result.IsError || len(mcpResp.Result.Content) != 1 {
		t.Fatalf("runtime_model_pricing_set failed: %+v", mcpResp)
	}
	var setOut struct {
		BackfilledRows  int64 `json:"backfilled_rows"`
		RollupRefreshed bool  `json:"rollup_refreshed"`
	}
	if err := json.Unmarshal([]byte(mcpResp.Result.Content[0].Text), &setOut); err != nil {
		t.Fatalf("decode set output: %v (%s)", err, mcpResp.Result.Content[0].Text)
	}
	if setOut.BackfilledRows != 2 {
		t.Fatalf("backfilled_rows = %d, want 2", setOut.BackfilledRows)
	}
	if !setOut.RollupRefreshed {
		t.Fatalf("rollup_refreshed = false, want true when backfilled_rows > 0")
	}

	readTicks := func(taskID string) *int64 {
		t.Helper()
		var ticks *int64
		if err := testPool.QueryRow(context.Background(), `SELECT cost_usd_ticks FROM task_usage WHERE task_id = $1`, taskID).Scan(&ticks); err != nil {
			t.Fatalf("read cost_usd_ticks for %s: %v", taskID, err)
		}
		return ticks
	}
	// (100000*1.5 + 20000*7.5 + 400000*0.075 + 50000*1.5) * 1e4 = 405000 * 1e4 = 4_050_000_000
	if got := readTicks(taskNull); got == nil || *got != 4_050_000_000 {
		t.Fatalf("taskNull cost_usd_ticks = %v, want 4050000000", got)
	}
	// (200000*1.5) * 1e4 = 3_000_000_000
	if got := readTicks(taskZero); got == nil || *got != 3_000_000_000 {
		t.Fatalf("taskZero cost_usd_ticks = %v, want 3000000000", got)
	}
	if got := readTicks(taskNonZero); got == nil || *got != providerTicks {
		t.Fatalf("taskNonZero cost_usd_ticks = %v, want %d (must preserve provider cost)", got, providerTicks)
	}
	if got := readTicks(taskOtherModel); got != nil {
		t.Fatalf("taskOtherModel cost_usd_ticks = %v, want nil", got)
	}
	if got := readTicks(taskOtherRuntime); got != nil {
		t.Fatalf("taskOtherRuntime cost_usd_ticks = %v, want nil", got)
	}
}

func TestManagementRuntimeModelPricingRefreshesDashboardUsageImmediately(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	lockRollupSingleton(t)

	manager := createHandlerTestAgent(t, "Pricing rollup manager", nil)
	worker := createHandlerTestAgent(t, "Pricing rollup worker", nil)
	issue := dbfx.Issue(t, "Pricing rollup issue")
	runtime := dbfx.Runtime(t, "Pricing rollup runtime")
	t.Cleanup(func() {
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly WHERE runtime_id = $1`, runtime)
		_, _ = testPool.Exec(context.Background(), `DELETE FROM task_usage_hourly_dirty WHERE runtime_id = $1`, runtime)
	})
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)

	callSet := func(model string) (int64, bool) {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{
				"name": "runtime_model_pricing_set",
				"arguments": map[string]any{
					"runtime_id":  runtime,
					"model":       model,
					"input":       2.0,
					"output":      10.0,
					"cache_read":  0.2,
					"cache_write": 2.0,
					"source_url":  "https://example.com/pricing",
				},
			},
		})
		req.Header.Set("Authorization", "Bearer "+managerToken)
		var mcpResp managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&mcpResp)
		if mcpResp.Error != nil || mcpResp.Result.IsError || len(mcpResp.Result.Content) != 1 {
			t.Fatalf("runtime_model_pricing_set failed: %+v", mcpResp)
		}
		var out struct {
			BackfilledRows  int64 `json:"backfilled_rows"`
			RollupRefreshed bool  `json:"rollup_refreshed"`
		}
		if err := json.Unmarshal([]byte(mcpResp.Result.Content[0].Text), &out); err != nil {
			t.Fatalf("decode set output: %v (%s)", err, mcpResp.Result.Content[0].Text)
		}
		return out.BackfilledRows, out.RollupRefreshed
	}

	model := "pricing-instant-" + uuid.NewString()[:8]
	taskID := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": taskID, "provider": "anthropic", "model": model,
		"input_tokens": 100000, "output_tokens": 50000,
	})

	// 1) Backfill > 0 immediately refreshes task_usage_hourly so dashboard sees non-zero cost.
	backfilled, refreshed := callSet(model)
	if backfilled != 1 || !refreshed {
		t.Fatalf("first set: backfilled=%d refreshed=%v, want 1 / true", backfilled, refreshed)
	}
	var daily []DashboardUsageDailyResponse
	testutil.Call(t, testHandler.GetDashboardUsageDaily, newRequest(http.MethodGet, "/api/dashboard/usage/daily?days=2&tz=UTC", nil)).
		Want(http.StatusOK).JSON(&daily)
	var found *DashboardUsageDailyResponse
	for i := range daily {
		if daily[i].Model == model {
			found = &daily[i]
			break
		}
	}
	// (100000*2 + 50000*10) * 1e4 = 700000 * 1e4 = 7_000_000_000
	if found == nil {
		t.Fatalf("GetDashboardUsageDaily missing model %q right after pricing set: %+v", model, daily)
	}
	if found.CostUSDTicks != 7_000_000_000 {
		t.Fatalf("dashboard cost_usd_ticks = %d, want 7000000000", found.CostUSDTicks)
	}
	if found.UncostedInputTokens != 0 || found.UncostedOutputTokens != 0 {
		t.Fatalf("dashboard uncosted tokens must be 0, got %+v", *found)
	}

	// 2) No uncosted rows left -> skips rollup and returns rollup_refreshed=false.
	backfilled, refreshed = callSet(model)
	if backfilled != 0 || refreshed {
		t.Fatalf("second set: backfilled=%d refreshed=%v, want 0 / false", backfilled, refreshed)
	}

	// 3) Advisory lock contention -> still 200 OK with backfilled_rows=1 and rollup_refreshed=false.
	busyModel := "pricing-lockbusy-" + uuid.NewString()[:8]
	busyTask := dbfx.Task(t, worker, testutil.Cols{"runtime_id": runtime, "status": "completed", "issue_id": issue})
	dbfx.Insert(t, "task_usage", testutil.Cols{
		"task_id": busyTask, "provider": "anthropic", "model": busyModel,
		"input_tokens": 50000,
	})
	lockConn, err := testPool.Acquire(context.Background())
	if err != nil {
		t.Fatalf("acquire lock conn: %v", err)
	}
	if _, err := lockConn.Exec(context.Background(), `SELECT pg_advisory_lock($1)`, taskUsageHourlyRollupAdvisoryLock); err != nil {
		lockConn.Release()
		t.Fatalf("hold advisory lock 4246: %v", err)
	}
	t.Cleanup(func() {
		_, _ = lockConn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, taskUsageHourlyRollupAdvisoryLock)
		lockConn.Release()
	})
	backfilled, refreshed = callSet(busyModel)
	if backfilled != 1 || refreshed {
		t.Fatalf("lock-busy set: backfilled=%d refreshed=%v, want 1 / false", backfilled, refreshed)
	}
}

func TestAgentManagementModelProfileTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Model profile management agent", nil)
	issue := dbfx.Issue(t, "Model profile management issue")
	runtimeID := dbfx.Runtime(t, "Model profile management runtime")
	foreignWorkspace := dbfx.Workspace(t, "Model profile management foreign workspace", "model-profile-management-foreign-"+uuid.NewString()[:8])
	foreignRuntime := dbfx.Runtime(t, "Model profile management foreign runtime", testutil.Cols{"workspace_id": foreignWorkspace})
	const (
		model      = "example-fast-coder"
		otherModel = "example-deep-reviewer"
	)
	dbfx.Cleanup(t, `DELETE FROM workspace_model_profile WHERE workspace_id = $1 AND model = ANY($2::text[])`, testWorkspaceID, []string{model, otherModel})
	managerToken := managementTaskToken(t, manager, issue, testUserID)
	client := newManagementToolClient(t, manager, managerToken)

	upserted := client.success("model_profile_upsert", map[string]any{
		"model":                     model,
		"speed_tier":                "fast",
		"speed_note":                "~120 tok/s",
		"reasoning_tier":            "light",
		"best_roles":                `["coding","audit","coding"]`,
		"personality":               "Concise implementer",
		"strengths":                 "Quick edits",
		"weaknesses":                "Shallow architecture reasoning",
		"quota_note":                "private quota note",
		"avoid_by_default":          false,
		"priority":                  35,
		"steer_after_tool_calls":    10,
		"escalate_after_tool_calls": 30,
	})
	var generic ModelProfileResponse
	if err := json.Unmarshal([]byte(upserted), &generic); err != nil {
		t.Fatalf("decode model_profile_upsert output: %v (%s)", err, upserted)
	}
	if generic.ID == "" || generic.RuntimeID != nil || generic.SpeedTier != "fast" || generic.ReasoningTier != "light" ||
		generic.Priority != 35 || generic.SteerAfterToolCalls == nil || *generic.SteerAfterToolCalls != 10 ||
		generic.EscalateAfterToolCalls == nil || *generic.EscalateAfterToolCalls != 30 {
		t.Fatalf("unexpected workspace-wide profile: %+v", generic)
	}
	if got := strings.Join(generic.BestRoles, ","); got != "coding,audit" {
		t.Fatalf("best_roles = %q, want deduplicated coding,audit", got)
	}
	if generic.QuotaNote != "" {
		t.Fatalf("MCP upsert response must hide quota_note: %+v", generic)
	}
	var storedQuotaNote string
	dbfx.QueryRow(t, `SELECT quota_note FROM workspace_model_profile WHERE workspace_id = $1 AND model = $2 AND runtime_id IS NULL`, testWorkspaceID, model).Scan(&storedQuotaNote)
	if storedQuotaNote != "private quota note" {
		t.Fatalf("MCP upsert stored quota_note = %q, want private quota note", storedQuotaNote)
	}
	if generic.UpdatedByActorType == nil || *generic.UpdatedByActorType != "agent" ||
		generic.UpdatedByActorID == nil || *generic.UpdatedByActorID != manager {
		t.Fatalf("MCP upsert did not record the calling agent as actor: %+v", generic)
	}

	overrideOutput := client.success("model_profile_upsert", map[string]any{
		"model": model, "runtime_id": runtimeID, "speed_tier": "balanced", "priority": 70,
	})
	var override ModelProfileResponse
	if err := json.Unmarshal([]byte(overrideOutput), &override); err != nil {
		t.Fatalf("decode runtime override: %v (%s)", err, overrideOutput)
	}
	if override.ID == generic.ID || override.RuntimeID == nil || *override.RuntimeID != runtimeID || override.Priority != 70 {
		t.Fatalf("unexpected runtime override: %+v", override)
	}

	// Negative priority is a valid signed integer for this tool.
	var lowered ModelProfileResponse
	loweredOutput := client.success("model_profile_upsert", map[string]any{"model": otherModel, "priority": -50})
	if err := json.Unmarshal([]byte(loweredOutput), &lowered); err != nil {
		t.Fatalf("decode lowered priority profile: %v (%s)", err, loweredOutput)
	}
	if lowered.Priority != -50 {
		t.Fatalf("negative priority = %d, want -50", lowered.Priority)
	}
	var emptyRoles ModelProfileResponse
	emptyRolesOutput := client.success("model_profile_upsert", map[string]any{"model": otherModel, "best_roles": "[]"})
	if err := json.Unmarshal([]byte(emptyRolesOutput), &emptyRoles); err != nil {
		t.Fatalf("decode empty best_roles profile: %v (%s)", err, emptyRolesOutput)
	}
	if len(emptyRoles.BestRoles) != 0 {
		t.Fatalf("best_roles = %v, want []", emptyRoles.BestRoles)
	}

	listed := client.success("model_profile_list", map[string]string{"model": model})
	var profiles []ModelProfileResponse
	if err := json.Unmarshal([]byte(listed), &profiles); err != nil {
		t.Fatalf("decode model_profile_list output: %v (%s)", err, listed)
	}
	if len(profiles) != 2 || profiles[0].ID != override.ID || profiles[1].ID != generic.ID {
		t.Fatalf("model_profile_list = %+v, want runtime override before workspace-wide profile", profiles)
	}
	for _, profile := range profiles {
		if profile.QuotaNote != "" {
			t.Fatalf("MCP list leaked quota_note: %+v", profile)
		}
	}
	runtimeListed := client.success("model_profile_list", map[string]string{"runtime_id": runtimeID})
	if err := json.Unmarshal([]byte(runtimeListed), &profiles); err != nil {
		t.Fatalf("decode runtime model_profile_list: %v (%s)", err, runtimeListed)
	}
	if len(profiles) != 1 || profiles[0].ID != override.ID {
		t.Fatalf("runtime filter returned %+v, want only the runtime override", profiles)
	}
	if got := client.success("model_profile_list", map[string]string{"runtime_id": foreignRuntime}); strings.TrimSpace(got) != "[]" {
		t.Fatalf("foreign runtime filter returned %s, want []", got)
	}

	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "runtime_id": foreignRuntime}, "runtime not found")
	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "speed_tier": "turbo"}, "speed_tier")
	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "best_roles": `["coding","ops"]`}, "best_roles")
	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "steer_after_tool_calls": 40, "escalate_after_tool_calls": 40}, "escalate_after_tool_calls")
	client.rejected("model_profile_upsert", map[string]any{"speed_tier": "fast"})
	client.rejected("model_profile_upsert", map[string]any{"model": model, "priority": "high"})
	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "best_roles": "null"}, "best_roles must be a JSON array")
	client.refusedWith("model_profile_upsert", map[string]any{"model": model, "best_roles": "coding"}, "best_roles must be a JSON array")
	client.rejected("model_profile_delete", map[string]any{})
	client.refusedWith("model_profile_delete", map[string]any{"model": model, "runtime_id": ""}, "invalid runtime_id")
	if got := client.success("model_profile_list", map[string]string{"model": model}); !strings.Contains(got, generic.ID) || !strings.Contains(got, override.ID) {
		t.Fatalf("rejected runtime_id delete changed profiles: %s", got)
	}

	client.success("model_profile_delete", map[string]any{"model": model, "runtime_id": runtimeID})
	if got := client.success("model_profile_list", map[string]string{"runtime_id": runtimeID}); strings.TrimSpace(got) != "[]" {
		t.Fatalf("runtime override survived delete: %s", got)
	}
	client.refusedWith("model_profile_delete", map[string]any{"model": model, "runtime_id": runtimeID}, "model profile not found")
	client.success("model_profile_delete", map[string]any{"model": model})
	if got := client.success("model_profile_list", map[string]string{"model": model}); strings.TrimSpace(got) != "[]" {
		t.Fatalf("workspace-wide profile survived delete: %s", got)
	}
	client.refusedWith("model_profile_delete", map[string]any{"model": model}, "model profile not found")
}

// managementToolClient calls the management tools the way the server's router
// does: through the MCP endpoint, with a management run token.
type managementToolClient struct {
	t      *testing.T
	router chi.Router
	token  string
}

// newManagementToolClient grants the agent management access and returns a
// client that calls tools with the agent's run token.
func newManagementToolClient(t *testing.T, agent, token string) managementToolClient {
	t.Helper()
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+agent+"/management", map[string]bool{"enabled": true}), "id", agent)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)
	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	return managementToolClient{t: t, router: router, token: token}
}

func (c managementToolClient) call(tool string, args any) managementTestResponse {
	c.t.Helper()
	request := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args},
	})
	request.Header.Set("Authorization", "Bearer "+c.token)
	var result managementTestResponse
	testutil.Call(c.t, c.router.ServeHTTP, request).Want(http.StatusOK).JSON(&result)
	return result
}

// success returns the body of a call the routed handler answered without an
// error.
func (c managementToolClient) success(tool string, args any) string {
	c.t.Helper()
	result := c.call(tool, args)
	if result.Error != nil || result.Result.IsError || len(result.Result.Content) != 1 {
		c.t.Fatalf("%s failed: %+v", tool, result)
	}
	return result.Result.Content[0].Text
}

// refused asserts the routed handler answered the call with an error.
func (c managementToolClient) refused(tool string, args any) {
	c.t.Helper()
	if result := c.call(tool, args); result.Error != nil || !result.Result.IsError {
		c.t.Fatalf("%s accepted %v", tool, args)
	}
}

// refusedWith asserts the routed handler answered the call with an error whose
// body names want.
func (c managementToolClient) refusedWith(tool string, args any, want string) {
	c.t.Helper()
	result := c.call(tool, args)
	if result.Error != nil || !result.Result.IsError || len(result.Result.Content) != 1 ||
		!strings.Contains(result.Result.Content[0].Text, want) {
		c.t.Fatalf("%s answered %v with %+v, want an error naming %q", tool, args, result, want)
	}
}

// rejected asserts the call never reached a handler: its arguments do not
// match the tool schema.
func (c managementToolClient) rejected(tool string, args any) {
	c.t.Helper()
	if result := c.call(tool, args); result.Error == nil {
		c.t.Fatalf("%s accepted %v", tool, args)
	}
}

func managementTaskToken(t *testing.T, agent, issue, originator string) string {
	t.Helper()
	task := dbfx.Task(t, agent, testutil.Cols{
		"runtime_id": handlerTestRuntimeID(t), "status": "running", "issue_id": issue,
		"originator_user_id": originator, "accountable_user_id": originator,
	})
	token := "mat_management_test_" + task
	_, err := testHandler.Queries.CreateTaskToken(context.Background(), db.CreateTaskTokenParams{
		TokenHash: auth.HashToken(token), TaskID: parseUUID(task), AgentID: parseUUID(agent), UserID: parseUUID(testUserID),
		WorkspaceID: parseUUID(testWorkspaceID), ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testHandler.Queries.DeleteTaskTokensByTask(context.Background(), parseUUID(task)) })
	return token
}

func TestAgentManagementAutopilotTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Autopilot management agent", nil)
	worker := createHandlerTestAgent(t, "Autopilot worker", nil)
	project := dbfx.Project(t, "Autopilot management project")
	tokenIssue := dbfx.Issue(t, "Autopilot management token issue", testutil.Cols{"project_id": project})
	foreignWorkspace := dbfx.Workspace(t, "Autopilot foreign workspace", "autopilot-management-foreign")
	foreignProject := dbfx.Project(t, "Autopilot foreign project", testutil.Cols{"workspace_id": foreignWorkspace})
	foreignRuntime := dbfx.Runtime(t, "Autopilot foreign runtime", testutil.Cols{"workspace_id": foreignWorkspace})
	foreignAgent := dbfx.Agent(t, "Autopilot foreign agent", foreignRuntime, testutil.Cols{"workspace_id": foreignWorkspace})
	foreignAutopilot := dbfx.Insert(t, "autopilot", testutil.Cols{
		"workspace_id": foreignWorkspace, "title": "Foreign autopilot", "assignee_type": "agent", "assignee_id": foreignAgent,
		"status": "active", "execution_mode": "run_only", "created_by_type": "member", "created_by_id": testUserID,
	})
	privateProject := dbfx.Project(t, "Autopilot private project", testutil.Cols{"visibility": "private"})
	privateAutopilot := dbfx.Insert(t, "autopilot", testutil.Cols{
		"workspace_id": testWorkspaceID, "project_id": privateProject, "title": "Private autopilot",
		"assignee_type": "agent", "assignee_id": worker, "status": "active", "execution_mode": "run_only",
		"created_by_type": "member", "created_by_id": testUserID,
	})

	managerToken := managementTaskToken(t, manager, tokenIssue, testUserID)
	workerToken := managementTaskToken(t, worker, tokenIssue, testUserID)
	tools := newManagementToolClient(t, manager, managerToken)

	// Non-management agent is rejected at MCP auth.
	workerReq := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "autopilot_list", "arguments": map[string]any{}},
	})
	workerReq.Header.Set("Authorization", "Bearer "+workerToken)
	testutil.Call(t, tools.router.ServeHTTP, workerReq).Want(http.StatusForbidden)

	// Destructive delete stays human-only and must not exist.
	tools.rejected("autopilot_delete", map[string]string{"autopilot_id": privateAutopilot})

	// Create rejects foreign / hidden private projects and invalid execution_mode.
	tools.refused("autopilot_create", map[string]any{
		"title": "Bad foreign project", "assignee_id": worker, "execution_mode": "create_issue", "project_id": foreignProject,
	})
	tools.refused("autopilot_create", map[string]any{
		"title": "Bad private project", "assignee_id": worker, "execution_mode": "create_issue", "project_id": privateProject,
	})
	tools.refused("autopilot_create", map[string]any{
		"title": "Bad mode", "assignee_id": worker, "execution_mode": "invalid_mode",
	})

	var created AutopilotResponse
	if err := json.Unmarshal([]byte(tools.success("autopilot_create", map[string]any{
		"title":          "Nightly check",
		"description":    "Run daily smoke check",
		"assignee_id":    worker,
		"execution_mode": "create_issue",
		"project_id":     project,
	})), &created); err != nil {
		t.Fatalf("decode autopilot_create: %v", err)
	}
	dbfx.Cleanup(t, `DELETE FROM autopilot_run WHERE autopilot_id = $1`, created.ID)
	dbfx.Cleanup(t, `DELETE FROM autopilot_rule_version WHERE autopilot_id = $1`, created.ID)
	dbfx.Cleanup(t, `DELETE FROM autopilot WHERE id = $1`, created.ID)
	if created.Title != "Nightly check" || created.Status != "active" || created.ExecutionMode != "create_issue" ||
		created.AssigneeID != worker || created.ProjectID == nil || *created.ProjectID != project {
		t.Fatalf("autopilot_create returned unexpected row: %+v", created)
	}

	// List includes the visible autopilot and filters out foreign and private ones.
	listActive := tools.success("autopilot_list", map[string]string{"status": "active"})
	if !strings.Contains(listActive, created.ID) {
		t.Fatalf("autopilot_list active missing created autopilot: %s", listActive)
	}
	if strings.Contains(listActive, foreignAutopilot) || strings.Contains(listActive, privateAutopilot) {
		t.Fatalf("autopilot_list leaked hidden or foreign autopilot: %s", listActive)
	}

	// Get returns the autopilot and triggers, and refuses hidden/foreign ones.
	var detail struct {
		Autopilot AutopilotResponse          `json:"autopilot"`
		Triggers  []AutopilotTriggerResponse `json:"triggers"`
	}
	if err := json.Unmarshal([]byte(tools.success("autopilot_get", map[string]string{"autopilot_id": created.ID})), &detail); err != nil {
		t.Fatalf("decode autopilot_get: %v", err)
	}
	if detail.Autopilot.ID != created.ID || detail.Autopilot.Title != "Nightly check" {
		t.Fatalf("autopilot_get returned %+v", detail)
	}
	for _, hidden := range []string{foreignAutopilot, privateAutopilot} {
		tools.refusedWith("autopilot_get", map[string]string{"autopilot_id": hidden}, "autopilot not found")
	}

	// Update enforces non-empty body and active|paused status only.
	tools.refused("autopilot_update", map[string]string{"autopilot_id": created.ID})
	tools.refusedWith("autopilot_update", map[string]string{"autopilot_id": created.ID, "status": "archived"}, "status must be active or paused")
	for _, hidden := range []string{foreignAutopilot, privateAutopilot} {
		tools.refusedWith("autopilot_update", map[string]string{"autopilot_id": hidden, "title": "Tampered"}, "autopilot not found")
	}

	var updated AutopilotResponse
	if err := json.Unmarshal([]byte(tools.success("autopilot_update", map[string]string{
		"autopilot_id": created.ID,
		"title":        "Nightly check v2",
		"description":  "Updated prompt",
		"status":       "paused",
	})), &updated); err != nil {
		t.Fatalf("decode autopilot_update: %v", err)
	}
	if updated.Title != "Nightly check v2" || updated.Description == nil || *updated.Description != "Updated prompt" || updated.Status != "paused" {
		t.Fatalf("autopilot_update stored %+v", updated)
	}
	if got := tools.success("autopilot_list", map[string]string{"status": "active"}); strings.Contains(got, created.ID) {
		t.Fatalf("paused autopilot still appeared in active list: %s", got)
	}
	if got := tools.success("autopilot_list", map[string]string{"status": "paused"}); !strings.Contains(got, created.ID) {
		t.Fatalf("paused autopilot missing from paused list: %s", got)
	}

	// Trigger refuses paused, foreign, and private autopilots.
	tools.refused("autopilot_trigger", map[string]string{"autopilot_id": created.ID})
	for _, hidden := range []string{foreignAutopilot, privateAutopilot} {
		tools.refusedWith("autopilot_trigger", map[string]string{"autopilot_id": hidden}, "autopilot not found")
	}

	// Reactivate, trigger once, and inspect recent runs.
	tools.success("autopilot_update", map[string]string{"autopilot_id": created.ID, "status": "active"})
	var run AutopilotRunResponse
	if err := json.Unmarshal([]byte(tools.success("autopilot_trigger", map[string]string{"autopilot_id": created.ID})), &run); err != nil {
		t.Fatalf("decode autopilot_trigger: %v", err)
	}
	if run.ID == "" || run.AutopilotID != created.ID {
		t.Fatalf("autopilot_trigger returned unexpected run: %+v", run)
	}
	if run.IssueID != nil {
		dbfx.Cleanup(t, `DELETE FROM agent_task_queue WHERE issue_id = $1`, *run.IssueID)
		dbfx.Cleanup(t, `DELETE FROM issue WHERE id = $1`, *run.IssueID)
	}
	var runsOut struct {
		Runs  []AutopilotRunResponse `json:"runs"`
		Total int64                  `json:"total"`
	}
	if err := json.Unmarshal([]byte(tools.success("autopilot_runs", map[string]any{"autopilot_id": created.ID, "limit": 5, "offset": 0})), &runsOut); err != nil {
		t.Fatalf("decode autopilot_runs: %v", err)
	}
	if runsOut.Total != 1 || len(runsOut.Runs) != 1 || runsOut.Runs[0].ID != run.ID {
		t.Fatalf("autopilot_runs returned %+v, want run %s", runsOut, run.ID)
	}
	for _, hidden := range []string{foreignAutopilot, privateAutopilot} {
		tools.refusedWith("autopilot_runs", map[string]string{"autopilot_id": hidden}, "autopilot not found")
	}
}

func TestAgentManagementUsageSummary(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	owner := dbfx.User(t, "Usage summary owner", "usage-summary-owner@example.test")
	ws := dbfx.Workspace(t, "Usage summary workspace", "usage-summary-ws")
	dbfx.Member(t, ws, owner, "owner")
	rt := dbfx.Runtime(t, "Usage summary runtime", testutil.Cols{"workspace_id": ws, "owner_id": owner})
	manager := dbfx.Agent(t, "Manager Bot", rt, testutil.Cols{"workspace_id": ws, "owner_id": owner, "management_enabled": true})
	worker := dbfx.Agent(t, "Worker Bot", rt, testutil.Cols{"workspace_id": ws, "owner_id": owner})
	systemAgent := dbfx.Agent(t, "Hidden System Builder", rt, testutil.Cols{"workspace_id": ws, "owner_id": owner, "kind": "system"})
	issue := dbfx.Issue(t, "Usage summary issue", testutil.Cols{"workspace_id": ws})
	foreignWS := dbfx.Workspace(t, "Usage summary foreign workspace", "usage-summary-foreign")
	foreignRT := dbfx.Runtime(t, "Usage summary foreign runtime", testutil.Cols{"workspace_id": foreignWS, "owner_id": owner})
	foreignAgent := dbfx.Agent(t, "Foreign Bot", foreignRT, testutil.Cols{"workspace_id": foreignWS})

	task := dbfx.Task(t, manager, testutil.Cols{
		"runtime_id": rt, "status": "running", "issue_id": issue,
		"originator_user_id": owner, "accountable_user_id": owner,
	})
	token := "mat_usage_summary_" + task
	_, err := testHandler.Queries.CreateTaskToken(context.Background(), db.CreateTaskTokenParams{
		TokenHash: auth.HashToken(token), TaskID: parseUUID(task), AgentID: parseUUID(manager), UserID: parseUUID(owner),
		WorkspaceID: parseUUID(ws), ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testHandler.Queries.DeleteTaskTokensByTask(context.Background(), parseUUID(task)) })

	seedHourly := func(workspaceID, runtimeID, agentID, provider, model, age string, inTok, outTok, cacheRead, cacheWrite, costTicks, uncostedIn int64) {
		t.Helper()
		dbfx.InsertNoID(t, "task_usage_hourly", testutil.Cols{
			"bucket_hour":           testutil.Raw("date_trunc('hour', now() - interval '" + age + "')"),
			"workspace_id":          workspaceID,
			"runtime_id":            runtimeID,
			"agent_id":              agentID,
			"provider":              provider,
			"model":                 model,
			"input_tokens":          inTok,
			"output_tokens":         outTok,
			"cache_read_tokens":     cacheRead,
			"cache_write_tokens":    cacheWrite,
			"cost_usd_ticks":        costTicks,
			"uncosted_input_tokens": uncostedIn,
			"task_count":            1,
		}, "workspace_id = $1 AND agent_id = $2 AND model = $3", workspaceID, agentID, model)
	}
	// Within default 30d window.
	seedHourly(ws, rt, manager, "antigravity", "gemini-helium", "0 hours", 1000, 200, 300, 50, 5_000_000_000, 0)
	seedHourly(ws, rt, worker, "claude", "claude-sonnet", "1 hour", 2000, 500, 0, 0, 15_000_000_000, 0)
	seedHourly(ws, rt, worker, "claude", "claude-uncosted", "2 hours", 400, 100, 0, 0, 0, 400)
	seedHourly(ws, rt, systemAgent, "codex", "gpt-hidden", "0 hours", 500, 100, 0, 0, 2_500_000_000, 0)
	// Outside default 30d window, inside 60d window.
	seedHourly(ws, rt, worker, "claude", "claude-old", "960 hours", 10000, 2000, 0, 0, 30_000_000_000, 0)
	// Foreign workspace must never appear.
	seedHourly(foreignWS, foreignRT, foreignAgent, "claude", "claude-foreign", "0 hours", 99999, 99999, 0, 0, 999_000_000_000, 0)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	call := func(args any) managementTestResponse {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "usage_summary", "arguments": args},
		})
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Workspace-ID", ws)
		var resp managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&resp)
		return resp
	}

	if resp := call(map[string]any{"days": -1}); resp.Error == nil {
		t.Fatal("usage_summary accepted negative days")
	}

	resp := call(nil)
	if resp.Error != nil || resp.Result.IsError || len(resp.Result.Content) != 1 {
		t.Fatalf("usage_summary failed: %+v", resp)
	}
	var sum managementUsageSummaryResponse
	if err := json.Unmarshal([]byte(resp.Result.Content[0].Text), &sum); err != nil {
		t.Fatalf("decode usage_summary: %v", err)
	}
	if sum.Days != 30 {
		t.Fatalf("days = %d, want 30", sum.Days)
	}
	if sum.InputTokens != 3900 || sum.OutputTokens != 900 || sum.CacheReadTokens != 300 || sum.CacheWriteTokens != 50 {
		t.Fatalf("unexpected token totals: %+v", sum)
	}
	if sum.TotalTokens != 5150 {
		t.Fatalf("total_tokens = %d, want 5150", sum.TotalTokens)
	}
	if sum.CostUSDTicks != 22_500_000_000 || sum.TotalCostUSD != 2.25 {
		t.Fatalf("cost = %d ticks ($%v), want 22500000000 ($2.25)", sum.CostUSDTicks, sum.TotalCostUSD)
	}
	if sum.UncostedInputTokens != 400 {
		t.Fatalf("uncosted_input_tokens = %d, want 400", sum.UncostedInputTokens)
	}
	if len(sum.ByAgent) != 3 {
		t.Fatalf("len(by_agent) = %d, want 3: %+v", len(sum.ByAgent), sum.ByAgent)
	}
	if sum.ByAgent[0].AgentID != worker || sum.ByAgent[0].AgentName != "Worker Bot" || sum.ByAgent[0].CostUSDTicks != 15_000_000_000 || sum.ByAgent[0].CostUSD != 1.5 {
		t.Fatalf("top agent = %+v, want Worker Bot $1.5", sum.ByAgent[0])
	}
	if sum.ByAgent[1].AgentID != manager || sum.ByAgent[1].AgentName != "Manager Bot" || sum.ByAgent[1].CostUSDTicks != 5_000_000_000 || sum.ByAgent[1].CostUSD != 0.5 {
		t.Fatalf("second agent = %+v, want Manager Bot $0.5", sum.ByAgent[1])
	}
	if sum.ByAgent[2].AgentID != restrictedAgentsRowID || sum.ByAgent[2].AgentName != "" || sum.ByAgent[2].CostUSDTicks != 2_500_000_000 || sum.ByAgent[2].CostUSD != 0.25 {
		t.Fatalf("third agent = %+v, want %s $0.25 with no leaked name", sum.ByAgent[2], restrictedAgentsRowID)
	}
	if strings.Contains(resp.Result.Content[0].Text, systemAgent) || strings.Contains(resp.Result.Content[0].Text, "Hidden System Builder") {
		t.Fatalf("usage_summary leaked system agent identity: %s", resp.Result.Content[0].Text)
	}

	// Expanding the window to 60 days pulls in the 40-day-old bucket.
	resp60 := call(map[string]any{"days": 60})
	if resp60.Error != nil || resp60.Result.IsError {
		t.Fatalf("usage_summary days=60 failed: %+v", resp60)
	}
	var sum60 managementUsageSummaryResponse
	if err := json.Unmarshal([]byte(resp60.Result.Content[0].Text), &sum60); err != nil {
		t.Fatalf("decode usage_summary 60d: %v", err)
	}
	if sum60.Days != 60 || sum60.CostUSDTicks != 52_500_000_000 || sum60.TotalCostUSD != 5.25 {
		t.Fatalf("60d summary = days %d ticks %d ($%v), want 60 / 52500000000 ($5.25)", sum60.Days, sum60.CostUSDTicks, sum60.TotalCostUSD)
	}
	if len(sum.ByProject) != 1 || sum.ByProject[0].ProjectID != "" || sum.ByProject[0].TaskCount != 4 || sum.ByProject[0].UncostedInputTokens != 400 {
		t.Fatalf("by_project = %+v, want single no-project bucket with 4 tasks and 400 uncosted input tokens", sum.ByProject)
	}
}

func TestAgentManagementUsageSummaryByProject(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	owner := dbfx.User(t, "Usage proj owner", "usage-proj-owner-"+uuid.NewString()+"@example.test")
	ws := dbfx.Workspace(t, "Usage proj ws", "usage-proj-ws-"+uuid.NewString()[:8])
	dbfx.Member(t, ws, owner, "owner")
	rt := dbfx.Runtime(t, "Usage proj rt", testutil.Cols{"workspace_id": ws, "owner_id": owner})
	manager := dbfx.Agent(t, "Usage proj manager", rt, testutil.Cols{"workspace_id": ws, "owner_id": owner, "management_enabled": true})
	issue := dbfx.Issue(t, "Usage proj host issue", testutil.Cols{"workspace_id": ws})

	task := dbfx.Task(t, manager, testutil.Cols{
		"runtime_id": rt, "status": "running", "issue_id": issue,
		"originator_user_id": owner, "accountable_user_id": owner,
	})
	token := "mat_usage_proj_" + task
	_, err := testHandler.Queries.CreateTaskToken(context.Background(), db.CreateTaskTokenParams{
		TokenHash: auth.HashToken(token), TaskID: parseUUID(task), AgentID: parseUUID(manager), UserID: parseUUID(owner),
		WorkspaceID: parseUUID(ws), ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = testHandler.Queries.DeleteTaskTokensByTask(context.Background(), parseUUID(task)) })

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.Post("/api/management/mcp", testHandler.AgentManagementMCP)
	call := func() managementTestResponse {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "usage_summary", "arguments": nil},
		})
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Workspace-ID", ws)
		var resp managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&resp)
		return resp
	}

	// Empty workspace must serialize by_project as [] rather than null.
	emptyResp := call()
	if emptyResp.Error != nil || emptyResp.Result.IsError || len(emptyResp.Result.Content) != 1 {
		t.Fatalf("empty usage_summary failed: %+v", emptyResp)
	}
	if !strings.Contains(emptyResp.Result.Content[0].Text, `"by_project":[]`) {
		t.Fatalf("expected empty by_project array, got %s", emptyResp.Result.Content[0].Text)
	}

	pubProject := dbfx.Project(t, "Visible Project", testutil.Cols{"workspace_id": ws})
	hiddenPrivateProject := dbfx.Project(t, "Hidden Secret Project", testutil.Cols{
		"workspace_id": ws,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	seed := func(projectID any, model string, inTok, outTok, crTok, cwTok, costTicks, uncostedIn, uncostedOut, uncostedCR, uncostedCW int64, taskCount int) {
		t.Helper()
		cols := testutil.Cols{
			"bucket_hour":                 testutil.Raw("date_trunc('hour', now())"),
			"workspace_id":                ws,
			"runtime_id":                  rt,
			"agent_id":                    manager,
			"provider":                    "claude",
			"model":                       model,
			"input_tokens":                inTok,
			"output_tokens":               outTok,
			"cache_read_tokens":           crTok,
			"cache_write_tokens":          cwTok,
			"cost_usd_ticks":              costTicks,
			"uncosted_input_tokens":       uncostedIn,
			"uncosted_output_tokens":      uncostedOut,
			"uncosted_cache_read_tokens":  uncostedCR,
			"uncosted_cache_write_tokens": uncostedCW,
			"task_count":                  taskCount,
		}
		if projectID != nil {
			cols["project_id"] = projectID
		}
		dbfx.InsertNoID(t, "task_usage_hourly", cols, "workspace_id = $1 AND model = $2", ws, model)
	}
	seed(pubProject, "claude-pub", 1000, 200, 300, 50, 10_000_000_000, 10, 20, 30, 40, 2)
	seed(hiddenPrivateProject, "claude-priv", 5000, 1000, 0, 0, 50_000_000_000, 0, 0, 0, 0, 3)

	resp := call()
	if resp.Error != nil || resp.Result.IsError || len(resp.Result.Content) != 1 {
		t.Fatalf("usage_summary failed: %+v", resp)
	}
	raw := resp.Result.Content[0].Text
	if strings.Contains(raw, hiddenPrivateProject) || strings.Contains(raw, "Hidden Secret Project") {
		t.Fatalf("usage_summary.by_project leaked hidden private project: %s", raw)
	}
	var sum managementUsageSummaryResponse
	if err := json.Unmarshal([]byte(raw), &sum); err != nil {
		t.Fatalf("decode usage_summary: %v", err)
	}
	if len(sum.ByProject) != 1 {
		t.Fatalf("len(by_project) = %d, want 1: %+v", len(sum.ByProject), sum.ByProject)
	}
	got := sum.ByProject[0]
	if got.ProjectID != pubProject || got.ProjectTitle != "Visible Project" ||
		got.InputTokens != 1000 || got.OutputTokens != 200 || got.CacheReadTokens != 300 || got.CacheWriteTokens != 50 ||
		got.TotalTokens != 1550 || got.CostUSDTicks != 10_000_000_000 || got.CostUSD != 1 ||
		got.UncostedInputTokens != 10 || got.UncostedOutputTokens != 20 || got.UncostedCacheReadTokens != 30 || got.UncostedCacheWriteTokens != 40 ||
		got.TaskCount != 2 {
		t.Fatalf("unexpected by_project entry: %+v", got)
	}
}

func TestAgentManagementRelayQueueTools(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Queue manager bot", nil)
	dbfx.Exec(t, `UPDATE agent SET management_enabled = true WHERE id = $1`, manager)
	hostIssue := dbfx.Issue(t, "Queue manager host issue")
	managerToken := managementTaskToken(t, manager, hostIssue, testUserID)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.HandleFunc("/api/management/mcp", testHandler.AgentManagementMCP)

	call := func(name string, args map[string]any) managementTestResponse {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": name, "arguments": args},
		})
		req.Header.Set("Authorization", "Bearer "+managerToken)
		var resp managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&resp)
		return resp
	}

	proj := dbfx.Project(t, "MCP queue project")
	head := newRelayFixture(t)
	q1 := newRelayFixture(t)
	q2 := newRelayFixture(t)
	b2 := newRelayFixture(t)
	afterB2 := newRelayFixture(t)
	for _, f := range []relayFixture{head, q1, q2, b2, afterB2} {
		dbfx.Exec(t, `UPDATE issue SET project_id = $1 WHERE id = $2`, proj, f.issueID)
	}

	startRelayWaiting(t, head, false)
	linkRelayBlocker(t, q1.issueID, head.issueID)
	startRelayWaiting(t, q1, true)
	linkRelayBlocker(t, q2.issueID, q1.issueID)
	startRelayWaiting(t, q2, true)

	b2Start := startRelayWaiting(t, b2, false)
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked', active_task_id = NULL WHERE id = $1`, b2Start.Run.ID)
	decisionID := dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":              uuid.NewString(),
		"relay_run_id":    b2Start.Run.ID,
		"workspace_id":    testWorkspaceID,
		"issue_id":        b2.issueID,
		"round":           1,
		"category":        "b2",
		"title":           "Pending B2 in MCP skip",
		"context_summary": "Must stay pending",
		"options_json":    `[{"id":"A","label":"Proceed","recommended":true}]`,
		"status":          "pending",
	})
	linkRelayBlocker(t, afterB2.issueID, b2.issueID)
	startRelayWaiting(t, afterB2, true)

	// List
	listResp := call("relay_queue_list", map[string]any{"project_id": proj})
	if listResp.Error != nil || listResp.Result.IsError {
		t.Fatalf("relay_queue_list failed: %+v", listResp)
	}
	var queueOut WorkspaceRelayQueueResponse
	if err := json.Unmarshal([]byte(listResp.Result.Content[0].Text), &queueOut); err != nil {
		t.Fatalf("decode relay_queue_list: %v", err)
	}
	if len(queueOut.Items) != 5 {
		t.Fatalf("queue items = %d, want 5", len(queueOut.Items))
	}

	// Reorder invalid JSON string refused
	badReorder := call("relay_queue_reorder", map[string]any{"issue_ids": "not-json"})
	if !badReorder.Result.IsError {
		t.Fatalf("expected invalid issue_ids refusal, got %+v", badReorder)
	}

	// Reorder [q2, q1]
	encoded, _ := json.Marshal([]string{q2.issueID, q1.issueID})
	reorderResp := call("relay_queue_reorder", map[string]any{"issue_ids": string(encoded)})
	if reorderResp.Error != nil || reorderResp.Result.IsError {
		t.Fatalf("relay_queue_reorder failed: %+v", reorderResp)
	}
	afterReorder := getRelayQueueForTest(t, testWorkspaceID, "project_id="+proj)
	q2Idx, q1Idx := -1, -1
	for i, item := range afterReorder.Items {
		if item.IssueID == q2.issueID {
			q2Idx = i
		}
		if item.IssueID == q1.issueID {
			q1Idx = i
		}
	}
	if q2Idx < 0 || q1Idx < 0 || q2Idx >= q1Idx {
		t.Fatalf("expected q2 before q1 after reorder, got %v", queueIssueIDs(afterReorder.Items))
	}

	// Skip b2_blocked via MCP -> pauses b2, keeps decision pending, releases afterB2
	skipResp := call("relay_queue_skip", map[string]any{"issue_id": b2.issueID})
	if skipResp.Error != nil || skipResp.Result.IsError {
		t.Fatalf("relay_queue_skip failed: %+v", skipResp)
	}
	var skipOut SkipWorkspaceRelayQueueResponse
	if err := json.Unmarshal([]byte(skipResp.Result.Content[0].Text), &skipOut); err != nil {
		t.Fatalf("decode relay_queue_skip: %v", err)
	}
	if skipOut.SkippedStage != "paused" || !reflect.DeepEqual(skipOut.ReleasedIDs, []string{afterB2.issueID}) {
		t.Fatalf("unexpected skip output: %+v", skipOut)
	}
	var dStatus string
	dbfx.QueryRow(t, `SELECT status FROM issue_relay_decision WHERE id = $1`, decisionID).Scan(&dStatus)
	if dStatus != "pending" {
		t.Fatalf("MCP skip mutated B2 decision status to %q", dStatus)
	}
}

func TestAgentManagementRelayPauseCancelAndBatchAction(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	manager := createHandlerTestAgent(t, "Batch relay manager bot", nil)
	dbfx.Exec(t, `UPDATE agent SET management_enabled = true WHERE id = $1`, manager)
	hostIssue := dbfx.Issue(t, "Batch relay host issue")
	managerToken := managementTaskToken(t, manager, hostIssue, testUserID)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.HandleFunc("/api/management/mcp", testHandler.AgentManagementMCP)

	call := func(name string, args map[string]any) managementTestResponse {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": name, "arguments": args},
		})
		req.Header.Set("Authorization", "Bearer "+managerToken)
		var resp managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&resp)
		return resp
	}

	fPause := newRelayFixture(t)
	pauseStart := fPause.start(t, false, "")
	pauseTaskID := *pauseStart.Run.ActiveTaskID

	pauseResp := call("relay_pause", map[string]any{
		"issue_id":           fPause.issueID,
		"cancel_active_task": true,
	})
	if pauseResp.Error != nil || pauseResp.Result.IsError {
		t.Fatalf("relay_pause cancel_active_task failed: %+v", pauseResp)
	}
	var pauseTaskStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, pauseTaskID).Scan(&pauseTaskStatus)
	if pauseTaskStatus != "cancelled" {
		t.Fatalf("relay_pause cancel_active_task left task %q", pauseTaskStatus)
	}

	fBatch := newRelayFixture(t)
	batchStart := fBatch.start(t, false, "")
	batchTaskID := *batchStart.Run.ActiveTaskID

	fB2 := newRelayFixture(t)
	b2Start := fB2.start(t, false, "")
	dbfx.Exec(t, `UPDATE issue_relay_run SET stage = 'b2_blocked', active_task_id = NULL WHERE id = $1`, b2Start.Run.ID)
	decisionID := dbfx.Insert(t, "issue_relay_decision", testutil.Cols{
		"id":              uuid.NewString(),
		"relay_run_id":    b2Start.Run.ID,
		"workspace_id":    testWorkspaceID,
		"issue_id":        fB2.issueID,
		"round":           1,
		"category":        "b2",
		"title":           "Pending B2 in MCP batch",
		"context_summary": "Must stay pending",
		"options_json":    `[{"id":"A","label":"Proceed","recommended":true}]`,
		"status":          "pending",
	})

	badBatch := call("relay_batch_action", map[string]any{
		"issue_ids": "not-json",
		"action":    "pause",
	})
	if !badBatch.Result.IsError {
		t.Fatalf("expected invalid issue_ids refusal, got %+v", badBatch)
	}

	encoded, _ := json.Marshal([]string{fBatch.issueID, fB2.issueID})
	batchResp := call("relay_batch_action", map[string]any{
		"issue_ids":          string(encoded),
		"action":             "pause",
		"cancel_active_task": true,
		"reason":             "mcp stop-loss",
	})
	if batchResp.Error != nil || batchResp.Result.IsError {
		t.Fatalf("relay_batch_action failed: %+v", batchResp)
	}
	var batchOut BatchActionWorkspaceRelaysResponse
	if err := json.Unmarshal([]byte(batchResp.Result.Content[0].Text), &batchOut); err != nil {
		t.Fatalf("decode relay_batch_action: %v", err)
	}
	if len(batchOut.Succeeded) != 1 || batchOut.Succeeded[0].IssueID != fBatch.issueID {
		t.Fatalf("unexpected relay_batch_action succeeded: %+v", batchOut.Succeeded)
	}
	if len(batchOut.Failed) != 1 || batchOut.Failed[0].IssueID != fB2.issueID || batchOut.Failed[0].Code != "b2_pending" {
		t.Fatalf("unexpected relay_batch_action failed: %+v", batchOut.Failed)
	}
	var batchTaskStatus string
	dbfx.QueryRow(t, `SELECT status FROM agent_task_queue WHERE id = $1`, batchTaskID).Scan(&batchTaskStatus)
	if batchTaskStatus != "cancelled" {
		t.Fatalf("relay_batch_action left task %q", batchTaskStatus)
	}
	var dStatus string
	dbfx.QueryRow(t, `SELECT status FROM issue_relay_decision WHERE id = $1`, decisionID).Scan(&dStatus)
	if dStatus != "pending" {
		t.Fatalf("MCP batch mutated B2 decision status to %q", dStatus)
	}
}

func TestAgentManagementAgentUpdateAndRuntimeUpdate(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	manager := createHandlerTestAgent(t, "Concurrency manager", nil)
	worker := createHandlerTestAgent(t, "Concurrency worker", nil)
	issue := dbfx.Issue(t, "Concurrency management issue")
	runtimeID := dbfx.Runtime(t, "Concurrency managed runtime", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"owner_id":     testUserID,
		"visibility":   "public",
	})
	foreignWS := dbfx.Workspace(t, "Concurrency foreign ws", "concurrency-foreign-ws")
	foreignRT := dbfx.Runtime(t, "Concurrency foreign rt", testutil.Cols{
		"workspace_id": foreignWS,
		"owner_id":     testUserID,
	})
	plainMember := dbfx.User(t, "Concurrency plain member", "concurrency-plain@example.test")
	dbfx.Member(t, testWorkspaceID, plainMember, "member")
	plainIssue := dbfx.Issue(t, "Concurrency plain issue")

	managerToken := managementTaskToken(t, manager, issue, testUserID)
	plainToken := managementTaskToken(t, manager, plainIssue, plainMember)
	grant := testutil.WithURLParams(newRequest(http.MethodPut, "/api/agents/"+manager+"/management", map[string]bool{"enabled": true}), "id", manager)
	testutil.Call(t, testHandler.SetAgentManagement, grant).Want(http.StatusOK)

	router := chi.NewRouter()
	router.Use(middleware.Auth(testHandler.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceRole(testHandler.Queries, "owner", "admin"))
	router.HandleFunc("/api/management/mcp", testHandler.AgentManagementMCP)

	call := func(token, tool string, args map[string]any) managementTestResponse {
		t.Helper()
		req := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": tool, "arguments": args},
		})
		req.Header.Set("Authorization", "Bearer "+token)
		var out managementTestResponse
		testutil.Call(t, router.ServeHTTP, req).Want(http.StatusOK).JSON(&out)
		return out
	}

	// agent_update accepts 100 and persists it.
	if resp := call(managerToken, "agent_update", map[string]any{"agent_id": worker, "max_concurrent_tasks": 100}); resp.Error != nil || resp.Result.IsError {
		t.Fatalf("agent_update max=100 failed: %+v", resp)
	}
	var agentCap int32
	dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent WHERE id = $1`, worker).Scan(&agentCap)
	if agentCap != 100 {
		t.Fatalf("agent max_concurrent_tasks = %d, want 100", agentCap)
	}

	// agent_update rejects 0 and 101 without overwriting stored value.
	for _, bad := range []int{0, 101} {
		resp := call(managerToken, "agent_update", map[string]any{"agent_id": worker, "max_concurrent_tasks": bad})
		if resp.Error != nil || !resp.Result.IsError || !strings.Contains(resp.Result.Content[0].Text, "between 1 and 100") {
			t.Fatalf("agent_update max=%d unexpected response: %+v", bad, resp)
		}
	}
	dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent WHERE id = $1`, worker).Scan(&agentCap)
	if agentCap != 100 {
		t.Fatalf("rejected agent_update mutated max_concurrent_tasks to %d, want 100", agentCap)
	}

	// runtime_update requires max_concurrent_tasks.
	if resp := call(managerToken, "runtime_update", map[string]any{"runtime_id": runtimeID}); resp.Error != nil || !resp.Result.IsError {
		t.Fatalf("runtime_update missing limit should fail: %+v", resp)
	}

	// runtime_update sets max_concurrent_tasks=100.
	setResp := call(managerToken, "runtime_update", map[string]any{"runtime_id": runtimeID, "max_concurrent_tasks": 100})
	if setResp.Error != nil || setResp.Result.IsError {
		t.Fatalf("runtime_update set=100 failed: %+v", setResp)
	}
	var rtCap pgtype.Int4
	dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent_runtime WHERE id = $1`, runtimeID).Scan(&rtCap)
	if !rtCap.Valid || rtCap.Int32 != 100 {
		t.Fatalf("runtime max_concurrent_tasks = %+v, want 100", rtCap)
	}

	// runtime_update rejects 101 (handler 400) and -1 (schema -32602).
	overResp := call(managerToken, "runtime_update", map[string]any{"runtime_id": runtimeID, "max_concurrent_tasks": 101})
	if overResp.Error != nil || !overResp.Result.IsError || !strings.Contains(overResp.Result.Content[0].Text, "between 1 and 100") {
		t.Fatalf("runtime_update max=101 unexpected response: %+v", overResp)
	}
	if negResp := call(managerToken, "runtime_update", map[string]any{"runtime_id": runtimeID, "max_concurrent_tasks": -1}); negResp.Error == nil {
		t.Fatalf("runtime_update max=-1 must fail schema validation: %+v", negResp)
	}
	dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent_runtime WHERE id = $1`, runtimeID).Scan(&rtCap)
	if !rtCap.Valid || rtCap.Int32 != 100 {
		t.Fatalf("rejected runtime_update mutated max_concurrent_tasks to %+v, want 100", rtCap)
	}

	// runtime_update with 0 clears cap to NULL.
	clearResp := call(managerToken, "runtime_update", map[string]any{"runtime_id": runtimeID, "max_concurrent_tasks": 0})
	if clearResp.Error != nil || clearResp.Result.IsError {
		t.Fatalf("runtime_update clear=0 failed: %+v", clearResp)
	}
	var cleared AgentRuntimeResponse
	if err := json.Unmarshal([]byte(clearResp.Result.Content[0].Text), &cleared); err != nil {
		t.Fatalf("decode cleared runtime response: %v", err)
	}
	if cleared.MaxConcurrentTasks != nil {
		t.Fatalf("cleared runtime response max_concurrent_tasks = %v, want nil", cleared.MaxConcurrentTasks)
	}
	dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent_runtime WHERE id = $1`, runtimeID).Scan(&rtCap)
	if rtCap.Valid {
		t.Fatalf("runtime max_concurrent_tasks after clear = %+v, want NULL", rtCap)
	}

	// Cross-workspace runtime is refused with 404.
	if foreignResp := call(managerToken, "runtime_update", map[string]any{"runtime_id": foreignRT, "max_concurrent_tasks": 10}); foreignResp.Error != nil || !foreignResp.Result.IsError {
		t.Fatalf("runtime_update on foreign workspace runtime must fail: %+v", foreignResp)
	}

	// Plain member is forbidden from invoking runtime_update via MCP.
	memberReq := newRequest(http.MethodPost, "/api/management/mcp", map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params":  map[string]any{"name": "runtime_update", "arguments": map[string]any{"runtime_id": runtimeID, "max_concurrent_tasks": 10}},
	})
	memberReq.Header.Set("Authorization", "Bearer "+plainToken)
	testutil.Call(t, router.ServeHTTP, memberReq).Want(http.StatusForbidden)
}

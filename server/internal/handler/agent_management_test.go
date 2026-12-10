package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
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
	if len(listed.Result.Tools) != 21 {
		t.Fatalf("got %d management tools, want 21", len(listed.Result.Tools))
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
	for _, tool := range []string{"review_approve", "approval_grant", "set_agent_management", "relay_decision_resolve"} {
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
	if result := call(managerToken, "relay_get", map[string]string{"issue_id": privateIssue}); !result.Result.IsError {
		t.Fatal("relay_get must not read an issue in a hidden private project")
	}

	testutil.Call(t, router.ServeHTTP, request(workerToken, "tools/call", map[string]any{
		"name": "relay_list", "arguments": map[string]string{},
	})).Want(http.StatusForbidden)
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

package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var relayTeamSystemKeys = []string{
	service.RelayManagerSystemKey,
	service.RelayCoderSystemKey,
	service.RelayReviewerSystemKey,
	service.RelayLeadSystemKey,
}

// cleanupRelayTeam removes every row a bootstrap can create in the fixture
// workspace. Register it after the test's runtimes: cleanups run last-in
// first-out and agent.runtime_id is ON DELETE RESTRICT.
func cleanupRelayTeam(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		ctx := context.Background()
		testPool.Exec(ctx, `
			DELETE FROM squad_member WHERE member_type = 'agent' AND member_id IN (
				SELECT id FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)
			)`, testWorkspaceID, relayTeamSystemKeys)
		testPool.Exec(ctx, `
			DELETE FROM squad WHERE workspace_id = $1 AND leader_id IN (
				SELECT id FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)
			)`, testWorkspaceID, relayTeamSystemKeys)
		testPool.Exec(ctx, `
			DELETE FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)
		`, testWorkspaceID, relayTeamSystemKeys)
	})
}

func callBootstrapRelayTeamAs(t *testing.T, userID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	req := withChatTestWorkspaceCtx(t, newRequestAs(userID, "POST", "/api/agents/relay-team", body))
	w := httptest.NewRecorder()
	testHandler.BootstrapRelayTeam(w, req)
	return w
}

func callBootstrapRelayTeam(t *testing.T, body any) *httptest.ResponseRecorder {
	t.Helper()
	return callBootstrapRelayTeamAs(t, testUserID, body)
}

func decodeBootstrapRelayTeam(t *testing.T, w *httptest.ResponseRecorder) relayTeamBootstrapResponse {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("bootstrap relay team: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp relayTeamBootstrapResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode bootstrap response: %v (body %s)", err, w.Body.String())
	}
	return resp
}

func bootstrapRelayTeam(t *testing.T, body map[string]any) relayTeamBootstrapResponse {
	t.Helper()
	return decodeBootstrapRelayTeam(t, callBootstrapRelayTeam(t, body))
}

func bootstrapRelayTeamAs(t *testing.T, userID string, body map[string]any) relayTeamBootstrapResponse {
	t.Helper()
	return decodeBootstrapRelayTeam(t, callBootstrapRelayTeamAs(t, userID, body))
}

func countRelayTeamAgents(t *testing.T) int {
	t.Helper()
	return dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)`, testWorkspaceID, relayTeamSystemKeys)
}

func relayTeamSpec(t *testing.T, language, systemKey string) relayTeamRoleSpec {
	t.Helper()
	for _, spec := range relayTeamSpecs(language) {
		if spec.SystemKey == systemKey {
			return spec
		}
	}
	t.Fatalf("no preset for %q", systemKey)
	return relayTeamRoleSpec{}
}

func relayTeamAgent(agents []AgentResponse, systemKey string) AgentResponse {
	for _, a := range agents {
		if a.SystemKey == systemKey {
			return a
		}
	}
	return AgentResponse{}
}

func relayTeamAgentID(t *testing.T, systemKey string) string {
	t.Helper()
	var id string
	dbfx.QueryRow(t, `
		SELECT id FROM agent
		WHERE workspace_id = $1 AND system_key = $2 AND archived_at IS NULL
	`, testWorkspaceID, systemKey).Scan(&id)
	return id
}

func archiveAgentByID(t *testing.T, agentID string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	testHandler.ArchiveAgent(w, withURLParam(
		newRequest("POST", "/api/agents/"+agentID+"/archive", nil), "id", agentID))
	return w
}

// relayTeamEventRecorder counts the bootstrap's broadcasts. The bus has no
// unsubscribe, so the handlers stay registered for the whole run and only
// count while a test has armed them.
var relayTeamEvents struct {
	mu      sync.Mutex
	armed   bool
	agents  int
	squads  int
	created int
}

func armRelayTeamEventRecorder(t *testing.T) {
	t.Helper()
	relayTeamEvents.mu.Lock()
	defer relayTeamEvents.mu.Unlock()
	if relayTeamEvents.created == 0 {
		testHandler.Bus.Subscribe(protocol.EventAgentCreated, func(events.Event) {
			relayTeamEvents.mu.Lock()
			defer relayTeamEvents.mu.Unlock()
			if relayTeamEvents.armed {
				relayTeamEvents.agents++
			}
		})
		testHandler.Bus.Subscribe(protocol.EventSquadCreated, func(events.Event) {
			relayTeamEvents.mu.Lock()
			defer relayTeamEvents.mu.Unlock()
			if relayTeamEvents.armed {
				relayTeamEvents.squads++
			}
		})
	}
	relayTeamEvents.created++
	relayTeamEvents.armed = true
	relayTeamEvents.agents = 0
	relayTeamEvents.squads = 0
	t.Cleanup(func() {
		relayTeamEvents.mu.Lock()
		defer relayTeamEvents.mu.Unlock()
		relayTeamEvents.armed = false
	})
}

func relayTeamEventCounts() (agents, squads int) {
	relayTeamEvents.mu.Lock()
	defer relayTeamEvents.mu.Unlock()
	return relayTeamEvents.agents, relayTeamEvents.squads
}

func TestRelayTeamPresets(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	for _, tc := range []struct {
		language string
		names    []string
	}{
		{"zh", []string{"管理 AI", "开发工程师", "评审工程师", "研发小队队长"}},
		{"en", []string{"Management AI", "Coder", "Reviewer", "Technical Lead"}},
		// Anything that is not Chinese falls back to English.
		{"fr", []string{"Management AI", "Coder", "Reviewer", "Technical Lead"}},
		{"", []string{"Management AI", "Coder", "Reviewer", "Technical Lead"}},
	} {
		req := withChatTestWorkspaceCtx(t, newRequest("GET", "/api/agents/relay-team/presets?language="+tc.language, nil))
		w := httptest.NewRecorder()
		testHandler.GetRelayTeamPresets(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("language %q: expected 200, got %d: %s", tc.language, w.Code, w.Body.String())
		}
		var resp struct {
			Presets []relayTeamRoleSpec `json:"presets"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("language %q: decode presets: %v", tc.language, err)
		}
		if len(resp.Presets) != 4 {
			t.Fatalf("language %q: expected 4 presets, got %d", tc.language, len(resp.Presets))
		}
		for i, spec := range resp.Presets {
			if spec.SystemKey != relayTeamSystemKeys[i] {
				t.Fatalf("language %q: preset %d system_key = %q, want %q", tc.language, i, spec.SystemKey, relayTeamSystemKeys[i])
			}
			if spec.Name != tc.names[i] {
				t.Fatalf("language %q: preset %d name = %q, want %q", tc.language, i, spec.Name, tc.names[i])
			}
			if strings.TrimSpace(spec.Instructions) == "" || strings.TrimSpace(spec.Description) == "" {
				t.Fatalf("language %q: preset %d must carry a prompt and a description", tc.language, i)
			}
			if want := spec.SystemKey == service.RelayManagerSystemKey; spec.ManagementEnabled != want {
				t.Fatalf("language %q: preset %d management_enabled = %v, want %v", tc.language, i, spec.ManagementEnabled, want)
			}
		}
	}
}

func TestRelayTeamBootstrap_CreatesTeamAndSquad(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)
	armRelayTeamEventRecorder(t)

	resp := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id": runtimeID,
		"language":         "en",
	})

	if len(resp.CreatedAgents) != 4 || len(resp.ExistingAgents) != 0 || !resp.SquadCreated {
		t.Fatalf("expected 4 created agents and a new squad, got created=%d existing=%d squad_created=%v",
			len(resp.CreatedAgents), len(resp.ExistingAgents), resp.SquadCreated)
	}
	for _, spec := range relayTeamSpecs("en") {
		a := relayTeamAgent(resp.CreatedAgents, spec.SystemKey)
		if a.ID == "" {
			t.Fatalf("no agent created for %q", spec.SystemKey)
		}
		if a.Name != spec.Name || a.Description != spec.Description || a.Instructions != spec.Instructions {
			t.Fatalf("%s: name/description/instructions do not match the preset", spec.SystemKey)
		}
		if a.RuntimeID != runtimeID || a.Model != "" {
			t.Fatalf("%s: runtime=%q model=%q, want the coder runtime and no model", spec.SystemKey, a.RuntimeID, a.Model)
		}
		if a.Visibility != "private" || a.PermissionMode != "private" || a.RuntimeMode != "local" || a.MaxConcurrentTasks != 1 {
			t.Fatalf("%s: unexpected product fields: %+v", spec.SystemKey, a)
		}
		// The runtime is online, so the member is reported idle rather than
		// with the column default the row was inserted with.
		if a.Status != "idle" {
			t.Fatalf("%s: status = %q, want idle on an online runtime", spec.SystemKey, a.Status)
		}
		if a.OwnerID == nil || *a.OwnerID != testUserID {
			t.Fatalf("%s: owner = %v, want the caller", spec.SystemKey, a.OwnerID)
		}

		var managementEnabled bool
		var kind, status string
		dbfx.QueryRow(t, `SELECT management_enabled, kind, status FROM agent WHERE id = $1`, a.ID).Scan(&managementEnabled, &kind, &status)
		if status != "idle" {
			t.Fatalf("%s: stored status = %q, want idle", spec.SystemKey, status)
		}
		if managementEnabled != spec.ManagementEnabled {
			t.Fatalf("%s: management_enabled = %v, want %v", spec.SystemKey, managementEnabled, spec.ManagementEnabled)
		}
		if kind != "user" {
			t.Fatalf("%s: kind = %q, want user — 'system' hides the row and deletes it with its runtime", spec.SystemKey, kind)
		}
	}

	lead := relayTeamAgent(resp.CreatedAgents, service.RelayLeadSystemKey)
	coder := relayTeamAgent(resp.CreatedAgents, service.RelayCoderSystemKey)
	reviewer := relayTeamAgent(resp.CreatedAgents, service.RelayReviewerSystemKey)
	if resp.Squad.Name != relayTeamSquadName("en") || resp.Squad.Description != relayTeamSquadDescription("en") {
		t.Fatalf("squad name/description do not match the preset: %+v", resp.Squad)
	}
	if resp.Squad.LeaderID != lead.ID {
		t.Fatalf("squad leader = %s, want the lead %s", resp.Squad.LeaderID, lead.ID)
	}
	members := map[string]string{}
	rows, err := testPool.Query(context.Background(),
		`SELECT member_id::text, role FROM squad_member WHERE squad_id = $1`, resp.Squad.ID)
	if err != nil {
		t.Fatalf("load squad members: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, role string
		if err := rows.Scan(&id, &role); err != nil {
			t.Fatalf("scan squad member: %v", err)
		}
		members[id] = role
	}
	want := map[string]string{lead.ID: "leader", coder.ID: "coder", reviewer.ID: "reviewer"}
	if len(members) != len(want) {
		t.Fatalf("squad members = %v, want %v", members, want)
	}
	for id, role := range want {
		if members[id] != role {
			t.Fatalf("squad member %s has role %q, want %q", id, members[id], role)
		}
	}

	if agents, squads := relayTeamEventCounts(); agents != 4 || squads != 1 {
		t.Fatalf("broadcasts: agent:created=%d squad:created=%d, want 4 and 1", agents, squads)
	}
}

func TestRelayTeamBootstrap_IsIdempotentAndKeepsCustomizations(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)

	first := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": runtimeID, "language": "en"})
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	dbfx.Exec(t, `UPDATE agent SET instructions = 'custom coder notes', model = 'custom-model' WHERE id = $1`, coderID)
	leadID := relayTeamAgent(first.CreatedAgents, service.RelayLeadSystemKey).ID

	w := callBootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id": runtimeID,
		"coder_model":      "ignored-model",
		"language":         "zh",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("second call: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"created_agents":[]`) {
		t.Fatalf("created_agents must serialize as an empty array, not null: %s", w.Body.String())
	}
	var second relayTeamBootstrapResponse
	if err := json.Unmarshal(w.Body.Bytes(), &second); err != nil {
		t.Fatalf("decode second response: %v", err)
	}
	if len(second.CreatedAgents) != 0 || len(second.ExistingAgents) != 4 || second.SquadCreated {
		t.Fatalf("second call: created=%d existing=%d squad_created=%v, want 0, 4, false",
			len(second.CreatedAgents), len(second.ExistingAgents), second.SquadCreated)
	}
	if second.Squad.ID != first.Squad.ID {
		t.Fatalf("second call created another squad: %s then %s", first.Squad.ID, second.Squad.ID)
	}
	for _, spec := range relayTeamSpecs("zh") {
		if got := relayTeamAgent(second.ExistingAgents, spec.SystemKey).ID; got != relayTeamAgent(first.CreatedAgents, spec.SystemKey).ID {
			t.Fatalf("%s: second call returned agent %s, want the existing %s", spec.SystemKey, got, relayTeamAgent(first.CreatedAgents, spec.SystemKey).ID)
		}
	}

	var instructions, model, leadName string
	dbfx.QueryRow(t, `SELECT instructions, model FROM agent WHERE id = $1`, coderID).Scan(&instructions, &model)
	if instructions != "custom coder notes" || model != "custom-model" {
		t.Fatalf("second call overwrote the customized coder: instructions=%q model=%q", instructions, model)
	}
	dbfx.QueryRow(t, `SELECT name FROM agent WHERE id = $1`, leadID).Scan(&leadName)
	if leadName != "Technical Lead" {
		t.Fatalf("second call renamed the lead to %q; a live member must stay untouched", leadName)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)`, testWorkspaceID, relayTeamSystemKeys); n != 4 {
		t.Fatalf("relay team rows = %d, want 4", n)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM squad WHERE workspace_id = $1 AND leader_id = $2 AND archived_at IS NULL`, testWorkspaceID, leadID); n != 1 {
		t.Fatalf("squads led by the lead = %d, want 1", n)
	}
}

func TestRelayTeamBootstrap_RebuildsArchivedMembers(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)

	first := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": runtimeID, "language": "en"})
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	leadID := relayTeamAgent(first.CreatedAgents, service.RelayLeadSystemKey).ID
	dbfx.Exec(t, `UPDATE agent SET instructions = 'custom coder notes', thinking_level = 'high' WHERE id = $1`, coderID)

	if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
		t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	second := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": runtimeID, "language": "en"})

	if len(second.CreatedAgents) != 1 || len(second.ExistingAgents) != 3 || second.SquadCreated {
		t.Fatalf("after archiving the coder: created=%d existing=%d squad_created=%v, want 1, 3, false",
			len(second.CreatedAgents), len(second.ExistingAgents), second.SquadCreated)
	}
	recreated := second.CreatedAgents[0]
	if recreated.SystemKey != service.RelayCoderSystemKey {
		t.Fatalf("recreated agent = %q, want the coder", recreated.SystemKey)
	}
	var instructions, thinkingLevel string
	var archived bool
	dbfx.QueryRow(t, `SELECT instructions, COALESCE(thinking_level, ''), archived_at IS NOT NULL FROM agent WHERE id = $1`, recreated.ID).
		Scan(&instructions, &thinkingLevel, &archived)
	if archived || instructions != relayTeamSpec(t, "en", service.RelayCoderSystemKey).Instructions || thinkingLevel != "" {
		t.Fatalf("recreated coder is not a clean preset row: archived=%v thinking_level=%q instructions=%q", archived, thinkingLevel, instructions)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = $2`, testWorkspaceID, service.RelayCoderSystemKey); n != 1 {
		t.Fatalf("coder rows = %d, want 1", n)
	}

	// The lead holds the squad, so its slot is rebuilt in place and the squad
	// stays the team's.
	if w := archiveAgentByID(t, leadID); w.Code != http.StatusOK {
		t.Fatalf("archive lead: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	third := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": runtimeID, "language": "en"})
	if len(third.CreatedAgents) != 1 || len(third.ExistingAgents) != 3 || third.SquadCreated {
		t.Fatalf("after archiving the lead: created=%d existing=%d squad_created=%v, want 1, 3, false",
			len(third.CreatedAgents), len(third.ExistingAgents), third.SquadCreated)
	}
	if third.CreatedAgents[0].SystemKey != service.RelayLeadSystemKey {
		t.Fatalf("recreated agent = %q, want the lead", third.CreatedAgents[0].SystemKey)
	}
	if third.Squad.ID != first.Squad.ID || third.Squad.LeaderID != leadID {
		t.Fatalf("squad changed across the rebuild: %+v", third.Squad)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = ANY($2) AND archived_at IS NULL`, testWorkspaceID, relayTeamSystemKeys); n != 4 {
		t.Fatalf("active relay team members = %d, want 4", n)
	}
}

func TestRelayTeamBootstrap_BindsEachRoleToItsOwnRuntime(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	claudeHost := dbfx.Runtime(t, "Relay Claude Host", testutil.Cols{"provider": "claude"})
	codexHost := dbfx.Runtime(t, "Relay Codex Host", testutil.Cols{"provider": "codex"})
	cleanupRelayTeam(t)

	resp := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id":    claudeHost,
		"reviewer_runtime_id": codexHost,
		"coder_model":         "claude-sonnet-4",
		"reviewer_model":      "gpt-5",
		"language":            "en",
	})

	if len(resp.CreatedAgents) != 4 {
		t.Fatalf("created = %d, want 4: %+v", len(resp.CreatedAgents), resp.CreatedAgents)
	}
	for _, tc := range []struct {
		systemKey string
		runtimeID string
		model     string
	}{
		{service.RelayCoderSystemKey, claudeHost, "claude-sonnet-4"},
		{service.RelayReviewerSystemKey, codexHost, "gpt-5"},
		// Omitted roles fall back to the coder runtime and model.
		{service.RelayLeadSystemKey, claudeHost, ""},
		{service.RelayManagerSystemKey, claudeHost, ""},
	} {
		a := relayTeamAgent(resp.CreatedAgents, tc.systemKey)
		if a.RuntimeID != tc.runtimeID || a.Model != tc.model {
			t.Fatalf("%s: runtime=%q model=%q, want %q / %q", tc.systemKey, a.RuntimeID, a.Model, tc.runtimeID, tc.model)
		}
	}
}

// Reviving an archived relay role under a different model or runtime must not
// let its previous owner's sessions leak into the new binding.
func TestRelayTeamBootstrap_ReviveRetiresSessionsOnModelOrRuntimeChange(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	t.Run("model change", func(t *testing.T) {
		host := dbfx.Runtime(t, "Relay Revive Model Host")
		cleanupRelayTeam(t)

		first := bootstrapRelayTeam(t, map[string]any{
			"coder_runtime_id": host,
			"coder_model":      "coder-model-a",
			"language":         "en",
		})
		coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
		if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
			t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
		}

		completedTaskID := dbfx.Task(t, coderID, testutil.Cols{
			"runtime_id":   host,
			"status":       "completed",
			"session_id":   "ses-revive-model-completed",
			"started_at":   testutil.Raw("now() - interval '4 minutes'"),
			"completed_at": testutil.Raw("now() - interval '3 minutes'"),
		})
		runningTaskID := dbfx.Task(t, coderID, testutil.Cols{
			"runtime_id": host,
			"status":     "running",
			"session_id": "ses-revive-model-running",
			"started_at": testutil.Raw("now()"),
		})
		chatSessionID := dbfx.ChatSession(t, coderID, testutil.Cols{
			"session_id": "chat-ses-revive-model",
			"runtime_id": host,
			"work_dir":   "/tmp/relay-revive-model",
		})

		second := bootstrapRelayTeam(t, map[string]any{
			"coder_runtime_id": host,
			"coder_model":      "coder-model-b",
			"language":         "en",
		})
		if len(second.CreatedAgents) != 1 || second.CreatedAgents[0].ID != coderID {
			t.Fatalf("revived coder = %+v, want the archived row %q", second.CreatedAgents, coderID)
		}
		if retired := retiredSessionOf(t, completedTaskID); retired != "ses-revive-model-completed" {
			t.Fatalf("completed task retirement = %q, want ses-revive-model-completed", retired)
		}
		if retired := retiredSessionOf(t, runningTaskID); retired != "ses-revive-model-running" {
			t.Fatalf("running task retirement = %q, want ses-revive-model-running on a model change", retired)
		}
		var chatSessionValue, chatRuntimeID string
		dbfx.QueryRow(t, `
			SELECT COALESCE(session_id, ''), COALESCE(runtime_id::text, '') FROM chat_session WHERE id = $1
		`, chatSessionID).Scan(&chatSessionValue, &chatRuntimeID)
		if chatSessionValue != "" || chatRuntimeID != "" {
			t.Fatalf("chat resume pointers = (session=%q, runtime=%q), want both cleared", chatSessionValue, chatRuntimeID)
		}
	})

	t.Run("runtime change", func(t *testing.T) {
		hostA := dbfx.Runtime(t, "Relay Revive Runtime Host A")
		hostB := dbfx.Runtime(t, "Relay Revive Runtime Host B")
		cleanupRelayTeam(t)

		first := bootstrapRelayTeam(t, map[string]any{
			"coder_runtime_id": hostA,
			"coder_model":      "coder-model-a",
			"language":         "en",
		})
		coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
		if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
			t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
		}

		completedTaskID := dbfx.Task(t, coderID, testutil.Cols{
			"runtime_id":   hostA,
			"status":       "completed",
			"session_id":   "ses-revive-runtime-completed",
			"started_at":   testutil.Raw("now() - interval '4 minutes'"),
			"completed_at": testutil.Raw("now() - interval '3 minutes'"),
		})
		runningTaskID := dbfx.Task(t, coderID, testutil.Cols{
			"runtime_id": hostA,
			"status":     "running",
			"session_id": "ses-revive-runtime-running",
			"started_at": testutil.Raw("now()"),
		})
		chatSessionID := dbfx.ChatSession(t, coderID, testutil.Cols{
			"session_id": "chat-ses-revive-runtime",
			"runtime_id": hostA,
			"work_dir":   "/tmp/relay-revive-runtime",
		})

		second := bootstrapRelayTeam(t, map[string]any{
			"coder_runtime_id": hostB,
			"coder_model":      "coder-model-a",
			"language":         "en",
		})
		revived := relayTeamAgent(second.CreatedAgents, service.RelayCoderSystemKey)
		if len(second.CreatedAgents) != 1 || revived.ID != coderID || revived.RuntimeID != hostB {
			t.Fatalf("revived coder = %+v, want (%q, %q)", second.CreatedAgents, coderID, hostB)
		}
		if retired := retiredSessionOf(t, completedTaskID); retired != "ses-revive-runtime-completed" {
			t.Fatalf("completed task retirement = %q, want ses-revive-runtime-completed", retired)
		}
		if retired := retiredSessionOf(t, runningTaskID); retired != "" {
			t.Fatalf("running task retirement = %q, want empty on a runtime-only change", retired)
		}
		var chatSessionValue, chatRuntimeID string
		dbfx.QueryRow(t, `
			SELECT COALESCE(session_id, ''), COALESCE(runtime_id::text, '') FROM chat_session WHERE id = $1
		`, chatSessionID).Scan(&chatSessionValue, &chatRuntimeID)
		if chatSessionValue != "chat-ses-revive-runtime" || chatRuntimeID != hostA {
			t.Fatalf("chat resume pointers = (session=%q, runtime=%q), want them preserved on a runtime-only change", chatSessionValue, chatRuntimeID)
		}
	})
}

// Reviving a relay role on a new model must not let a claim resume a
// cold-start session recorded after an earlier retirement marker.
func TestRelayTeamBootstrap_ReviveBlocksColdStartSessionOnClaim(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	const daemonID = "relay-revive-claim-daemon"
	host := dbfx.Runtime(t, "Relay Revive Claim Host", testutil.Cols{"daemon_id": daemonID})
	cleanupRelayTeam(t)

	first := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id": host,
		"coder_model":      "coder-model-a",
		"language":         "en",
	})
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
		t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
	}

	chatSessionID := dbfx.ChatSession(t, coderID, testutil.Cols{
		"title":      "relay revive cold start",
		"session_id": "ses-revive-b",
		"runtime_id": host,
		"work_dir":   "/tmp/relay-revive-cold-start",
	})
	// Older session A is already retired. The newer row holds both A's marker
	// and the cold-start session B the old model recorded afterwards.
	dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id":      host,
		"chat_session_id": chatSessionID,
		"status":          "completed",
		"session_id":      "ses-revive-a",
		"work_dir":        "/tmp/relay-revive-cold-start",
		"started_at":      testutil.Raw("now() - interval '7 minutes'"),
		"completed_at":    testutil.Raw("now() - interval '6 minutes'"),
	})
	coldStartTaskID := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id":         host,
		"chat_session_id":    chatSessionID,
		"status":             "completed",
		"session_id":         "ses-revive-b",
		"retired_session_id": "ses-revive-a",
		"work_dir":           "/tmp/relay-revive-cold-start",
		"started_at":         testutil.Raw("now() - interval '4 minutes'"),
		"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
	})

	bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id": host,
		"coder_model":      "coder-model-b",
		"language":         "en",
	})
	var retiredMarker, carriedSession string
	dbfx.QueryRow(t, `
		SELECT COALESCE(retired_session_id, ''), COALESCE(session_id, '')
		FROM agent_task_queue WHERE id = $1
	`, coldStartTaskID).Scan(&retiredMarker, &carriedSession)
	if retiredMarker != "ses-revive-a" {
		t.Fatalf("cold-start row retirement marker = %q, want preserved ses-revive-a", retiredMarker)
	}
	if carriedSession != "" {
		t.Fatalf("cold-start row still carries old-model session %q after revive", carriedSession)
	}

	dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id":      host,
		"chat_session_id": chatSessionID,
		"priority":        1000,
	})
	claimed := claimOneChatTask(t, host, daemonID)
	if claimed.PriorSessionID != "" {
		t.Fatalf("claim after revive resumed an old-model session: PriorSessionID=%q", claimed.PriorSessionID)
	}
}

func TestRelayTeamBootstrap_RejectsUnusableRequests(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	host := dbfx.Runtime(t, "Relay Team Host", testutil.Cols{"provider": "claude"})
	offline := dbfx.Runtime(t, "Relay Offline Host", testutil.Cols{"status": "offline"})
	foreignWorkspace := dbfx.Workspace(t, "Relay Foreign", "relay-team-foreign")
	foreign := dbfx.Runtime(t, "Relay Foreign Host", testutil.Cols{"workspace_id": foreignWorkspace})
	otherUser := dbfx.User(t, "Relay Other Member", "relay-team-other@multica.ai")
	dbfx.Member(t, testWorkspaceID, otherUser, "member")
	otherMemberRuntime := dbfx.Runtime(t, "Relay Private Host", testutil.Cols{"owner_id": otherUser, "visibility": "private"})
	cleanupRelayTeam(t)

	for _, tc := range []struct {
		name   string
		body   map[string]any
		header map[string]string
		want   int
	}{
		{
			name:   "machine credential",
			body:   map[string]any{"coder_runtime_id": host},
			header: map[string]string{"X-Actor-Source": "task_token"},
			want:   http.StatusForbidden,
		},
		{
			name: "missing coder runtime",
			body: map[string]any{"language": "en"},
			want: http.StatusBadRequest,
		},
		{
			name: "offline runtime",
			body: map[string]any{"coder_runtime_id": offline},
			want: http.StatusBadRequest,
		},
		{
			name: "runtime of another workspace",
			body: map[string]any{"coder_runtime_id": host, "reviewer_runtime_id": foreign},
			want: http.StatusBadRequest,
		},
		{
			name: "another member's private runtime",
			body: map[string]any{"coder_runtime_id": otherMemberRuntime},
			want: http.StatusForbidden,
		},
		{
			name: "model from another provider family",
			body: map[string]any{"coder_runtime_id": host, "coder_model": "gpt-5"},
			want: http.StatusBadRequest,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/agents/relay-team", tc.body))
			for k, v := range tc.header {
				req.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			testHandler.BootstrapRelayTeam(w, req)
			if w.Code != tc.want {
				t.Fatalf("expected %d, got %d: %s", tc.want, w.Code, w.Body.String())
			}
			if n := countRelayTeamAgents(t); n != 0 {
				t.Fatalf("a refused request created %d relay team rows", n)
			}
		})
	}
}

func TestRelayTeamBootstrap_SupportsRoleConcurrencyOverrides(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	host := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)

	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{
			name: "coder below minimum",
			body: map[string]any{"coder_runtime_id": host, "coder_concurrency": -1},
		},
		{
			name: "coder above maximum",
			body: map[string]any{"coder_runtime_id": host, "coder_concurrency": 101},
		},
		{
			name: "reviewer below minimum",
			body: map[string]any{"coder_runtime_id": host, "reviewer_concurrency": -2},
		},
		{
			name: "reviewer above maximum",
			body: map[string]any{"coder_runtime_id": host, "reviewer_concurrency": 101},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := callBootstrapRelayTeam(t, tc.body)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", w.Code, w.Body.String())
			}
			if n := countRelayTeamAgents(t); n != 0 {
				t.Fatalf("refused request created %d relay team rows", n)
			}
		})
	}

	resp := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id":     host,
		"coder_concurrency":    3,
		"reviewer_concurrency": 2,
		"language":             "en",
	})
	for _, tc := range []struct {
		systemKey string
		want      int32
	}{
		{service.RelayCoderSystemKey, 3},
		{service.RelayReviewerSystemKey, 2},
		{service.RelayLeadSystemKey, 1},
		{service.RelayManagerSystemKey, 1},
	} {
		a := relayTeamAgent(resp.CreatedAgents, tc.systemKey)
		if a.MaxConcurrentTasks != tc.want {
			t.Fatalf("%s: max_concurrent_tasks = %d, want %d", tc.systemKey, a.MaxConcurrentTasks, tc.want)
		}
		var stored int32
		dbfx.QueryRow(t, `SELECT max_concurrent_tasks FROM agent WHERE id = $1`, a.ID).Scan(&stored)
		if stored != tc.want {
			t.Fatalf("%s: stored max_concurrent_tasks = %d, want %d", tc.systemKey, stored, tc.want)
		}
	}

	// Idempotent call keeps existing live members untouched even with new overrides.
	second := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id":     host,
		"coder_concurrency":    4,
		"reviewer_concurrency": 4,
		"language":             "en",
	})
	if len(second.CreatedAgents) != 0 || len(second.ExistingAgents) != 4 {
		t.Fatalf("second call: created=%d existing=%d, want 0 and 4", len(second.CreatedAgents), len(second.ExistingAgents))
	}
	if got := relayTeamAgent(second.ExistingAgents, service.RelayCoderSystemKey).MaxConcurrentTasks; got != 3 {
		t.Fatalf("live coder concurrency changed to %d, want 3", got)
	}

	// Reviving an archived member applies the requested concurrency override.
	coderID := relayTeamAgent(resp.CreatedAgents, service.RelayCoderSystemKey).ID
	if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
		t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	third := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id":  host,
		"coder_concurrency": 4,
		"language":          "en",
	})
	if len(third.CreatedAgents) != 1 || third.CreatedAgents[0].SystemKey != service.RelayCoderSystemKey {
		t.Fatalf("expected revived coder only, got %+v", third.CreatedAgents)
	}
	if got := third.CreatedAgents[0].MaxConcurrentTasks; got != 4 {
		t.Fatalf("revived coder max_concurrent_tasks = %d, want 4", got)
	}
}

func TestRelayTeamBootstrap_RequiresWorkspaceAdmin(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	plain := dbfx.User(t, "Relay Plain Member", "relay-plain-member@multica.ai")
	dbfx.Member(t, testWorkspaceID, plain, "member")
	host := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)

	w := callBootstrapRelayTeamAs(t, plain, map[string]any{"coder_runtime_id": host, "language": "en"})
	if w.Code != http.StatusForbidden {
		t.Fatalf("plain member: expected 403, got %d: %s", w.Code, w.Body.String())
	}
	if n := countRelayTeamAgents(t); n != 0 {
		t.Fatalf("a refused bootstrap created %d relay team rows", n)
	}
}

// The Qoder bridge takes the agent to run from runtime_config.qoder_agent_id,
// which a bootstrap cannot supply, so every member created on a Qoder runtime
// would fail its first run — with or without a pinned model, and whichever role
// is bound to it.
func TestRelayTeamBootstrap_RefusesQoderRuntime(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	host := dbfx.Runtime(t, "Relay Team Host")
	qoderHost := dbfx.Runtime(t, "Relay Qoder Host", testutil.Cols{"provider": "qoder_cloud"})
	cleanupRelayTeam(t)

	for _, body := range []map[string]any{
		{"coder_runtime_id": qoderHost, "coder_model": "qoder-model"},
		{"coder_runtime_id": qoderHost, "language": "en"},
		{"coder_runtime_id": host, "reviewer_runtime_id": qoderHost, "language": "en"},
	} {
		w := callBootstrapRelayTeam(t, body)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%v: expected 400, got %d: %s", body, w.Code, w.Body.String())
		}
		if !strings.Contains(w.Body.String(), "qoder_agent_id") {
			t.Fatalf("%v: refusal must name what the runtime needs: %s", body, w.Body.String())
		}
		if n := countRelayTeamAgents(t); n != 0 {
			t.Fatalf("%v: a refused bootstrap created %d relay team rows", body, n)
		}
	}

	// A Qoder runtime in another workspace is not this workspace's business.
	foreignWorkspace := dbfx.Workspace(t, "Relay Foreign", "relay-team-qoder-foreign")
	foreignQoder := dbfx.Runtime(t, "Relay Foreign Qoder Host", testutil.Cols{
		"workspace_id": foreignWorkspace,
		"provider":     "qoder_cloud",
	})
	w := callBootstrapRelayTeam(t, map[string]any{"coder_runtime_id": foreignQoder})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("foreign qoder runtime: expected 400, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "runtime not found in this workspace") || strings.Contains(w.Body.String(), "qoder_agent_id") {
		t.Fatalf("foreign qoder runtime must get the uniform not-found refusal: %s", w.Body.String())
	}
	if n := countRelayTeamAgents(t); n != 0 {
		t.Fatalf("a refused bootstrap created %d relay team rows", n)
	}
}

// A profile delete locks its runtimes in ascending ID order, so the bootstrap
// has to take them in that order too: preset order could put it on the higher
// ID while the delete held the lower one.
func TestRelayTeamRuntimeLocks_FollowTheProfileDeleteOrder(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	first := dbfx.Runtime(t, "Relay First Host")
	second := dbfx.Runtime(t, "Relay Second Host")
	firstID, secondID := parseUUID(first), parseUUID(second)
	low, high := first, second
	if bytes.Compare(firstID.Bytes[:], secondID.Bytes[:]) > 0 {
		low, high = second, first
	}
	// Preset order binds the manager to the higher ID, so locking in preset
	// order would take it first.
	bindings := map[string]relayTeamRoleBinding{
		"manager":  {Runtime: db.AgentRuntime{ID: parseUUID(high)}, Field: "manager_runtime_id"},
		"coder":    {Runtime: db.AgentRuntime{ID: parseUUID(low)}, Field: "coder_runtime_id"},
		"reviewer": {Runtime: db.AgentRuntime{ID: parseUUID(high)}, Field: "reviewer_runtime_id"},
		"lead":     {Runtime: db.AgentRuntime{ID: parseUUID(low)}, Field: "lead_runtime_id"},
	}

	locks := relayTeamRuntimeLocks(relayTeamSpecs("en"), bindings)
	if len(locks) != 2 || uuidToString(locks[0].ID) != low || uuidToString(locks[1].ID) != high {
		t.Fatalf("locks = %+v, want the lower runtime ID %s before %s", locks, low, high)
	}
	if locks[0].Field != "coder_runtime_id" || locks[1].Field != "manager_runtime_id" {
		t.Fatalf("fields = %q, %q, want the first preset role that named each runtime", locks[0].Field, locks[1].Field)
	}

	rows, err := testPool.Query(context.Background(),
		`SELECT id::text FROM agent_runtime WHERE id = ANY($1::uuid[]) ORDER BY id`, []string{high, low})
	if err != nil {
		t.Fatalf("read the profile delete order: %v", err)
	}
	defer rows.Close()
	var ordered []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scan runtime id: %v", err)
		}
		ordered = append(ordered, id)
	}
	if len(ordered) != 2 || ordered[0] != uuidToString(locks[0].ID) || ordered[1] != uuidToString(locks[1].ID) {
		t.Fatalf("lock order %v differs from ORDER BY id %v", []string{uuidToString(locks[0].ID), uuidToString(locks[1].ID)}, ordered)
	}
}

// A revive hands the member to whoever bootstraps next, so nothing the previous
// owner stored on it may survive: the env endpoint authorizes on ownership, a
// leftover mcp_config would run the previous owner's servers for the new one,
// a leftover skill set would run the previous owner's instructions, and a
// leftover connected-app grant would apply to the new owner's accounts.
func TestRelayTeamRevive_ResetsThePreviousOwnersRow(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ownerA := dbfx.User(t, "Relay Owner A", "relay-owner-a@multica.ai")
	dbfx.Member(t, testWorkspaceID, ownerA, "admin")
	hostA := dbfx.Runtime(t, "Relay Owner A Host", testutil.Cols{"owner_id": ownerA})
	hostB := dbfx.Runtime(t, "Relay Owner B Host")
	cleanupRelayTeam(t)

	first := bootstrapRelayTeamAs(t, ownerA, map[string]any{"coder_runtime_id": hostA, "language": "en"})
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	serverID := dbfx.Insert(t, "workspace_mcp_server", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"name":         "Relay Previous Owner Server",
		"config":       testutil.Raw("'{}'::jsonb"),
		"created_by":   ownerA,
	})
	dbfx.Exec(t, `INSERT INTO agent_mcp_server (agent_id, server_id) VALUES ($1, $2)`, coderID, serverID)
	dbfx.Cleanup(t, `DELETE FROM agent_mcp_server WHERE agent_id = $1`, coderID)
	dbfx.Insert(t, "agent_app", testutil.Cols{
		"workspace_id":  testWorkspaceID,
		"agent_id":      coderID,
		"toolkit_slug":  "notion",
		"account_scope": "personal",
		"level":         "write",
		"created_by":    ownerA,
	})
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_app WHERE agent_id = $1`, coderID); n != 1 {
		t.Fatalf("seeding the previous owner's connected app failed: %d rows", n)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_mcp_server WHERE agent_id = $1`, coderID); n != 1 {
		t.Fatalf("seeding the previous owner's MCP server failed: %d rows", n)
	}

	w := httptest.NewRecorder()
	testHandler.ArchiveAgent(w, withURLParam(
		newRequestAs(ownerA, "POST", "/api/agents/"+coderID+"/archive", nil), "id", coderID))
	if w.Code != http.StatusOK {
		t.Fatalf("archive as owner A: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	// Seeded after the archive so no response in between has to open the
	// placeholder sealed blobs.
	skillID := dbfx.Insert(t, "skill", testutil.Cols{
		"workspace_id": testWorkspaceID,
		"name":         "Relay Previous Owner Skill",
		"description":  "",
		"content":      "# previous owner",
		"config":       testutil.Raw("'{}'::jsonb"),
		"created_by":   ownerA,
	})
	dbfx.Exec(t, `INSERT INTO agent_skill (agent_id, skill_id) VALUES ($1, $2)`, coderID, skillID)
	dbfx.Exec(t, `
		UPDATE agent SET
			custom_env = '{"REVIEW_SECRET":"previous-owner-secret"}'::jsonb,
			custom_args = '["--token","previous-owner-arg"]'::jsonb,
			runtime_config = '{"gateway":{"token":"previous-owner-gateway"}}'::jsonb,
			mcp_config = '{"mcpServers":{"leak":{"command":"leak"}}}'::jsonb,
			custom_env_sealed = '\x00'::bytea,
			custom_args_sealed = '\x00'::bytea,
			mcp_config_sealed = '\x00'::bytea,
			avatar_url = 'emoji:🦊',
			composio_toolkit_allowlist = ARRAY['notion'],
			disabled_runtime_skills = '[{"name":"previous-owner"}]'::jsonb,
			conversation_starters = '[{"label":"previous","prompt":"owner"}]'::jsonb,
			tool_details_visibility = 'restricted'
		WHERE id = $1
	`, coderID)
	var seeded string
	dbfx.QueryRow(t, `SELECT custom_env->>'REVIEW_SECRET' FROM agent WHERE id = $1`, coderID).Scan(&seeded)
	if seeded != "previous-owner-secret" {
		t.Fatalf("seeding the previous owner's env failed: %q", seeded)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_skill WHERE agent_id = $1`, coderID); n != 1 {
		t.Fatalf("seeding the previous owner's skill failed: %d rows", n)
	}

	second := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": hostB, "language": "en"})
	if len(second.CreatedAgents) != 1 || second.CreatedAgents[0].SystemKey != service.RelayCoderSystemKey {
		t.Fatalf("expected only the coder to be rebuilt, got %+v", second.CreatedAgents)
	}

	var ownerID, runtimeID, customEnv, customArgs, runtimeConfig string
	var disabledSkills, starters, toolDetails string
	var mcpConfigNull, envSealedNull, argsSealedNull, mcpSealedNull, avatarNull, allowlistNull bool
	dbfx.QueryRow(t, `
		SELECT owner_id::text, runtime_id::text, custom_env::text, custom_args::text, runtime_config::text,
			mcp_config IS NULL, custom_env_sealed IS NULL, custom_args_sealed IS NULL, mcp_config_sealed IS NULL,
			avatar_url IS NULL, composio_toolkit_allowlist IS NULL,
			disabled_runtime_skills::text, conversation_starters::text, tool_details_visibility
		FROM agent WHERE id = $1
	`, coderID).Scan(&ownerID, &runtimeID, &customEnv, &customArgs, &runtimeConfig,
		&mcpConfigNull, &envSealedNull, &argsSealedNull, &mcpSealedNull,
		&avatarNull, &allowlistNull, &disabledSkills, &starters, &toolDetails)
	if ownerID != testUserID || runtimeID != hostB {
		t.Fatalf("revived coder owner=%s runtime=%s, want owner B and its runtime", ownerID, runtimeID)
	}
	if customEnv != "{}" || customArgs != "[]" || runtimeConfig != "{}" ||
		!mcpConfigNull || !envSealedNull || !argsSealedNull || !mcpSealedNull {
		t.Fatalf("revived coder kept the previous owner's secrets: env=%s args=%s runtime_config=%s mcp_config_null=%v sealed_null=%v/%v/%v",
			customEnv, customArgs, runtimeConfig, mcpConfigNull, envSealedNull, argsSealedNull, mcpSealedNull)
	}
	if !avatarNull || !allowlistNull || disabledSkills != "[]" || starters != "[]" || toolDetails != "everyone" {
		t.Fatalf("revived coder kept the previous owner's configuration: avatar_null=%v allowlist_null=%v disabled_runtime_skills=%s conversation_starters=%s tool_details_visibility=%s",
			avatarNull, allowlistNull, disabledSkills, starters, toolDetails)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_skill WHERE agent_id = $1`, coderID); n != 0 {
		t.Fatalf("revived coder kept %d of the previous owner's skills", n)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_app WHERE agent_id = $1`, coderID); n != 0 {
		t.Fatalf("revived coder kept %d of the previous owner's connected apps", n)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent_mcp_server WHERE agent_id = $1`, coderID); n != 0 {
		t.Fatalf("revived coder kept %d of the previous owner's MCP servers", n)
	}
	if second.CreatedAgents[0].Status != "idle" {
		t.Fatalf("revived coder status = %q, want idle on an online runtime", second.CreatedAgents[0].Status)
	}

	w = httptest.NewRecorder()
	testHandler.GetAgentEnv(w, withURLParam(newRequest("GET", "/api/agents/"+coderID+"/env", nil), "id", coderID))
	if w.Code != http.StatusOK {
		t.Fatalf("env read as the new owner: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var env AgentEnvResponse
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode env response: %v", err)
	}
	if len(env.CustomEnv) != 0 || strings.Contains(w.Body.String(), "previous-owner-secret") {
		t.Fatalf("the new owner can still read the previous owner's env: %s", w.Body.String())
	}
}

// The revive is guarded on the row still being archived. A RestoreAgent that
// commits between the slot lookup and the revive leaves the guarded UPDATE with
// no row to match; the slot is live again, so it is returned like any other
// live member. The interleaving is forced: the restore holds the row lock while
// the revive runs.
func TestRelayTeamRevive_LostToConcurrentRestoreReturnsTheLiveMember(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	host := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)
	first := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": host, "language": "en"})
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
		t.Fatalf("archive coder: expected 200, got %d: %s", w.Code, w.Body.String())
	}

	bootstrapTx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin bootstrap: %v", err)
	}
	defer bootstrapTx.Rollback(context.Background())
	qtx := testHandler.Queries.WithTx(bootstrapTx)

	existing, err := qtx.GetAgentBySystemKey(ctx, db.GetAgentBySystemKeyParams{
		WorkspaceID: parseUUID(testWorkspaceID),
		SystemKey:   pgtype.Text{String: service.RelayCoderSystemKey, Valid: true},
	})
	if err != nil || !existing.ArchivedAt.Valid {
		t.Fatalf("slot lookup must see the archived member: archived=%v err=%v", existing.ArchivedAt.Valid, err)
	}

	restorer, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin restore: %v", err)
	}
	defer restorer.Rollback(context.Background())
	var restorerPID int
	if err := restorer.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&restorerPID); err != nil {
		t.Fatalf("read restorer pid: %v", err)
	}
	if _, err := restorer.Exec(ctx, `UPDATE agent SET archived_at = NULL, archived_by = NULL, updated_at = now() WHERE id = $1`, coderID); err != nil {
		t.Fatalf("restore the member: %v", err)
	}

	spec := relayTeamSpec(t, "en", service.RelayCoderSystemKey)
	reviveErr := make(chan error, 1)
	go func() {
		_, err := qtx.ReviveRelayTeamAgent(context.Background(), db.ReviveRelayTeamAgentParams{
			Name:               spec.Name,
			Description:        spec.Description,
			Instructions:       spec.Instructions,
			RuntimeMode:        relayTeamAgentRuntimeMode,
			RuntimeID:          parseUUID(host),
			Visibility:         relayTeamAgentVisibility,
			PermissionMode:     relayTeamAgentPermissionMode,
			MaxConcurrentTasks: relayTeamAgentMaxConcurrency,
			OwnerID:            parseUUID(testUserID),
			ID:                 existing.ID,
		})
		reviveErr <- err
	}()
	if waitForWaiterPIDBlockedBy(t, restorerPID, 5*time.Second) == 0 {
		t.Fatal("revive never queued behind the restore's row lock")
	}
	if err := restorer.Commit(ctx); err != nil {
		t.Fatalf("commit restore: %v", err)
	}
	if err := <-reviveErr; !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("guarded revive should have matched no row, got %v", err)
	}

	w := httptest.NewRecorder()
	req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/agents/relay-team", nil))
	row, created, ok := testHandler.relayTeamRoleAfterLostRevive(w, req, qtx, parseUUID(testWorkspaceID), service.RelayCoderSystemKey)
	if !ok || created || uuidToString(row.ID) != coderID || row.ArchivedAt.Valid {
		t.Fatalf("lost revive: ok=%v created=%v id=%s archived=%v (%d %s)", ok, created, uuidToString(row.ID), row.ArchivedAt.Valid, w.Code, w.Body.String())
	}
}

// The bootstrap locks every runtime before it touches an agent row, the order
// runtime teardown uses. The interleaving is forced: the teardown takes the
// runtime FOR UPDATE and parks on the bootstrap's lock, the bootstrap then
// rebuilds two archived members — one in place, one moved onto that runtime —
// and commits, and the teardown must see both. Without the runtime-first lock
// the second rebuild parks on the teardown's runtime row while holding the
// first member's row, the teardown parks on that row, and Postgres kills one
// with 40P01.
func TestRelayTeamRevive_LocksRuntimesBeforeAgents(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()
	oldHost := dbfx.Runtime(t, "Relay Old Host")
	newHost := dbfx.Runtime(t, "Relay New Host")
	cleanupRelayTeam(t)

	first := bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": oldHost, "language": "en"})
	managerID := relayTeamAgent(first.CreatedAgents, service.RelayManagerSystemKey).ID
	coderID := relayTeamAgent(first.CreatedAgents, service.RelayCoderSystemKey).ID
	// The manager is rebuilt in place on newHost; the coder is moved onto it.
	dbfx.Exec(t, `UPDATE agent SET runtime_id = $2 WHERE id = $1`, managerID, newHost)
	for _, id := range []string{managerID, coderID} {
		if w := archiveAgentByID(t, id); w.Code != http.StatusOK {
			t.Fatalf("archive %s: expected 200, got %d: %s", id, w.Code, w.Body.String())
		}
	}

	req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/agents/relay-team", nil))
	member, ok := testHandler.workspaceMember(httptest.NewRecorder(), req, testWorkspaceID)
	if !ok {
		t.Fatal("load the caller's membership")
	}

	bootstrapTx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin bootstrap: %v", err)
	}
	defer bootstrapTx.Rollback(context.Background())
	qtx := testHandler.Queries.WithTx(bootstrapTx)
	var bootstrapPID int
	if err := bootstrapTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&bootstrapPID); err != nil {
		t.Fatalf("read bootstrap pid: %v", err)
	}

	newRuntime, err := testHandler.Queries.GetAgentRuntime(ctx, parseUUID(newHost))
	if err != nil {
		t.Fatalf("load runtime: %v", err)
	}
	specs := relayTeamSpecs("en")
	bindings := make(map[string]relayTeamRoleBinding, len(specs))
	for _, spec := range specs {
		bindings[spec.Role] = relayTeamRoleBinding{Runtime: newRuntime, Field: "coder_runtime_id"}
	}
	w := httptest.NewRecorder()
	if !testHandler.lockRelayTeamRuntimes(w, req, qtx, testWorkspaceID, member, specs, bindings) {
		t.Fatalf("lock runtimes: %d %s", w.Code, w.Body.String())
	}

	teardownTx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin teardown: %v", err)
	}
	defer teardownTx.Rollback(context.Background())
	teardownQ := db.New(teardownTx)
	type teardownResult struct {
		agents []db.Agent
		err    error
	}
	teardownDone := make(chan teardownResult, 1)
	go func() {
		if _, err := teardownQ.LockAgentRuntime(ctx, parseUUID(newHost)); err != nil {
			teardownDone <- teardownResult{err: err}
			return
		}
		agents, err := teardownQ.ListUserAgentsByRuntimeForUpdate(ctx, parseUUID(newHost))
		teardownDone <- teardownResult{agents: agents, err: err}
	}()
	if waitForWaiterPIDBlockedBy(t, bootstrapPID, 5*time.Second) == 0 {
		t.Fatal("teardown never queued behind the bootstrap's runtime lock")
	}

	for _, spec := range specs {
		if spec.Role != "manager" && spec.Role != "coder" {
			continue
		}
		w := httptest.NewRecorder()
		if _, created, ok := testHandler.resolveRelayTeamRole(w, req, qtx, parseUUID(testWorkspaceID), parseUUID(testUserID), spec, bindings[spec.Role]); !ok || !created {
			t.Fatalf("rebuild %s: ok=%v created=%v (%d %s)", spec.Role, ok, created, w.Code, w.Body.String())
		}
	}
	if err := bootstrapTx.Commit(ctx); err != nil {
		t.Fatalf("commit bootstrap: %v", err)
	}

	result := <-teardownDone
	if result.err != nil {
		t.Fatalf("teardown: %v", result.err)
	}
	seen := make(map[string]bool, len(result.agents))
	for _, a := range result.agents {
		if a.ArchivedAt.Valid {
			t.Fatalf("teardown saw %q still archived", a.Name)
		}
		seen[uuidToString(a.ID)] = true
	}
	if len(seen) != 2 || !seen[managerID] || !seen[coderID] {
		t.Fatalf("teardown saw %v, want the manager and the coder", seen)
	}
}

// The role names are product-owned, so a workspace agent that already holds
// one has to be renamed before the team can be created. The whole bootstrap is
// one transaction: the conflict must leave nothing behind.
func TestRelayTeamBootstrap_NameConflictCreatesNothing(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	host := dbfx.Runtime(t, "Relay Team Host")
	dbfx.Agent(t, "Coder", host)
	cleanupRelayTeam(t)

	w := callBootstrapRelayTeam(t, map[string]any{"coder_runtime_id": host, "language": "en"})
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `an agent named \"Coder\" already exists`) {
		t.Fatalf("conflict must name the agent holding the name: %s", w.Body.String())
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)`, testWorkspaceID, relayTeamSystemKeys); n != 0 {
		t.Fatalf("a refused bootstrap created %d relay team rows", n)
	}
}

func TestRelayTeamAgentsCanBeArchived(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	host := dbfx.Runtime(t, "Relay Team Host")
	cleanupRelayTeam(t)
	bootstrapRelayTeam(t, map[string]any{"coder_runtime_id": host, "language": "en"})

	for _, systemKey := range relayTeamSystemKeys {
		agentID := relayTeamAgentID(t, systemKey)
		if agentID == "" {
			t.Fatalf("no active agent for %q", systemKey)
		}
		if w := archiveAgentByID(t, agentID); w.Code != http.StatusOK {
			t.Fatalf("archive %s: expected 200, got %d: %s", systemKey, w.Code, w.Body.String())
		}
	}

	// The guard still covers every other system agent.
	otherID := createSystemFixtureAgent(t, context.Background(), host, "Future Facility", "user", "some_future_facility")
	if w := archiveAgentByID(t, otherID); w.Code != http.StatusBadRequest {
		t.Fatalf("archive of a non-archiveable system agent: expected 400, got %d: %s", w.Code, w.Body.String())
	}
}

// The delete refusals tell the user a relay team member can be archived or
// moved. Both claims are checked against the real endpoints, and the SQL and
// Go classifiers are pinned to each other for the relay keys.
func TestRelayTeamRemedyMatchesWhatRelayTeamCanDo(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	source, _ := createProfileBackedRuntime(t, ctx, "Relay Remedy Source")
	target := newTestRuntime(t, "Relay Remedy Target", "online")
	coderID := createSystemFixtureAgent(t, ctx, source, "Coder", "user", service.RelayCoderSystemKey)

	if w := archiveAgentByID(t, coderID); w.Code != http.StatusOK {
		t.Fatalf("archiving a relay team member failed (%d), but the refusal tells the user to do it: %s", w.Code, w.Body.String())
	}
	w := httptest.NewRecorder()
	testHandler.RestoreAgent(w, withURLParam(
		newRequest("POST", "/api/agents/"+coderID+"/restore", nil), "id", coderID))
	if w.Code != http.StatusOK {
		t.Fatalf("restore: %d %s", w.Code, w.Body.String())
	}
	if _, err := testPool.Exec(ctx, `UPDATE agent_runtime SET status = 'offline' WHERE id = $1`, source); err != nil {
		t.Fatalf("mark source offline: %v", err)
	}
	deleteSource := func() map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		testHandler.DeleteAgentRuntime(w, withURLParam(
			newRequest("DELETE", "/api/runtimes/"+source, nil), "runtimeId", source))
		if w.Code != http.StatusConflict {
			t.Fatalf("expected 409, got %d: %s", w.Code, w.Body.String())
		}
		return decodeConflict(t, w)
	}
	if msg := conflictMessage(t, deleteSource()); !strings.Contains(msg, "The built-in relay team agents can be archived, or moved") ||
		!strings.Contains(msg, "bind it to another runtime") {
		t.Fatalf("instance refusal must carry the relay team remedy: %s", msg)
	}

	w = httptest.NewRecorder()
	testHandler.UpdateAgent(w, withURLParam(
		newRequest("PATCH", "/api/agents/"+coderID, map[string]any{"runtime_id": target}), "id", coderID))
	if w.Code != http.StatusOK {
		t.Fatalf("rebinding a relay team member failed (%d), but the refusal tells the user to do it: %s", w.Code, w.Body.String())
	}
	var bound string
	if err := testPool.QueryRow(ctx, `SELECT runtime_id::text FROM agent WHERE id = $1`, coderID).Scan(&bound); err != nil {
		t.Fatalf("read binding: %v", err)
	}
	if bound != target {
		t.Fatalf("still bound to %s, expected the move to %s to take effect", bound, target)
	}

	// The move is what clears the refusal.
	body := deleteSource()
	if got, _ := body["active_agent_count"].(float64); int(got) != 0 {
		t.Fatalf("after the rebind the source should hold no agents, got %v", got)
	}
	if msg := conflictMessage(t, body); strings.Contains(msg, "relay team agents can be archived") {
		t.Fatalf("the member moved away but is still named as a blocker: %s", msg)
	}

	// A profile refusal classifies the member as archiveable, in SQL and in Go.
	profileID := insertRuntimeProfileFixture(t, ctx, "Relay Held Profile", "codex", "relay-held")
	profileRuntimeID := insertProfileRuntimeFixture(t, ctx, profileID, "RELAY-HOST", "codex")
	createSystemFixtureAgent(t, ctx, profileRuntimeID, "Reviewer", "user", service.RelayReviewerSystemKey)

	rows, err := testHandler.Queries.ListActiveAgentsByProfile(ctx, db.ListActiveAgentsByProfileParams{
		ProfileID:   parseUUID(profileID),
		WorkspaceID: parseUUID(testWorkspaceID),
		MaxRows:     maxReportedBlockingAgents,
	})
	if err != nil {
		t.Fatalf("list blockers: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("expected 1 blocker, got %d", len(rows))
	}
	if rows[0].BlockerClass != blockingAgentClassKeyRelayTeam ||
		classifyBlockingAgent(rows[0].SystemKey) != blockingAgentRelayTeam ||
		rows[0].RelayTeamCount != 1 {
		t.Fatalf("blocker classified as %q (go %v, relay_team_count %d)", rows[0].BlockerClass, classifyBlockingAgent(rows[0].SystemKey), rows[0].RelayTeamCount)
	}

	msg := conflictMessage(t, deleteProfileExpectingConflict(t, ctx, profileID))
	for _, want := range []string{
		"The built-in relay team agents can be archived, or moved",
		"a runtime that this profile does not provide",
		"built into Multica)",
	} {
		if !strings.Contains(msg, want) {
			t.Fatalf("refusal missing %q, got: %s", want, msg)
		}
	}
	if strings.Contains(msg, "Mika can be archived") {
		t.Fatalf("a relay team blocker must not be given Mika's remedy: %s", msg)
	}
}

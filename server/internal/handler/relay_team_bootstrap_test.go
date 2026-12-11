package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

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

func callBootstrapRelayTeam(t *testing.T, body any) *httptest.ResponseRecorder {
	t.Helper()
	req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/agents/relay-team", body))
	w := httptest.NewRecorder()
	testHandler.BootstrapRelayTeam(w, req)
	return w
}

func bootstrapRelayTeam(t *testing.T, body map[string]any) relayTeamBootstrapResponse {
	t.Helper()
	w := callBootstrapRelayTeam(t, body)
	if w.Code != http.StatusOK {
		t.Fatalf("bootstrap relay team: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp relayTeamBootstrapResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode bootstrap response: %v (body %s)", err, w.Body.String())
	}
	return resp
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
		if a.Visibility != "workspace" || a.PermissionMode != "private" || a.RuntimeMode != "local" || a.MaxConcurrentTasks != 1 {
			t.Fatalf("%s: unexpected product fields: %+v", spec.SystemKey, a)
		}
		if a.OwnerID == nil || *a.OwnerID != testUserID {
			t.Fatalf("%s: owner = %v, want the caller", spec.SystemKey, a.OwnerID)
		}

		var managementEnabled bool
		var kind string
		dbfx.QueryRow(t, `SELECT management_enabled, kind FROM agent WHERE id = $1`, a.ID).Scan(&managementEnabled, &kind)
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
			if n := dbfx.Count(t, `SELECT count(*) FROM agent WHERE workspace_id = $1 AND system_key = ANY($2)`, testWorkspaceID, relayTeamSystemKeys); n != 0 {
				t.Fatalf("a refused request created %d relay team rows", n)
			}
		})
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

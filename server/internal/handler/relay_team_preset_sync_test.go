package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/service"
)

func callGetAgentRelayPreset(t *testing.T, userID, agentID, query string) *httptest.ResponseRecorder {
	t.Helper()
	path := "/api/agents/" + agentID + "/relay-preset"
	if query != "" {
		path += "?" + query
	}
	req := withURLParam(withChatTestWorkspaceCtx(t, newRequestAs(userID, "GET", path, nil)), "id", agentID)
	w := httptest.NewRecorder()
	testHandler.GetAgentRelayPreset(w, req)
	return w
}

func callResetAgentRelayPreset(t *testing.T, userID, agentID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	req := withURLParam(
		withChatTestWorkspaceCtx(t, newRequestAs(userID, "POST", "/api/agents/"+agentID+"/relay-preset/reset", body)),
		"id",
		agentID,
	)
	w := httptest.NewRecorder()
	testHandler.ResetAgentRelayPreset(w, req)
	return w
}

func TestAgentRelayPreset_GetMatchesAndCustomized(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Preset Get Runtime")
	cleanupRelayTeam(t)

	bootstrapped := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id": runtimeID,
		"language":         "zh-Hans",
	})
	coder := relayTeamAgent(bootstrapped.CreatedAgents, service.RelayCoderSystemKey)
	specZH := relayTeamSpec(t, "zh-Hans", service.RelayCoderSystemKey)

	// Freshly bootstrapped agent matches its language preset.
	w := callGetAgentRelayPreset(t, testUserID, coder.ID, "language=zh-Hans")
	if w.Code != http.StatusOK {
		t.Fatalf("GET relay-preset: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp AgentRelayPresetResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.SystemKey != service.RelayCoderSystemKey {
		t.Fatalf("system_key = %q, want %q", resp.SystemKey, service.RelayCoderSystemKey)
	}
	if resp.PresetInstructions != specZH.Instructions {
		t.Fatalf("preset_instructions drifted from relayTeamSpecs")
	}
	if !resp.MatchesPreset {
		t.Fatalf("expected matches_preset = true for fresh agent")
	}

	// Trailing whitespace alone still matches preset.
	dbfx.Exec(t, `UPDATE agent SET instructions = $2 WHERE id = $1`, coder.ID, specZH.Instructions+"\n")
	w = callGetAgentRelayPreset(t, testUserID, coder.ID, "language=zh-Hans")
	if w.Code != http.StatusOK {
		t.Fatalf("GET relay-preset after whitespace: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !resp.MatchesPreset {
		t.Fatalf("expected matches_preset = true with trailing newline only")
	}

	// Custom edit marks matches_preset = false and returns live text.
	customPrompt := "Custom coder instructions."
	dbfx.Exec(t, `UPDATE agent SET instructions = $2 WHERE id = $1`, coder.ID, customPrompt)
	w = callGetAgentRelayPreset(t, testUserID, coder.ID, "language=zh-Hans")
	if w.Code != http.StatusOK {
		t.Fatalf("GET relay-preset after edit: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.MatchesPreset {
		t.Fatalf("expected matches_preset = false after custom edit")
	}
	if resp.CurrentInstructions != customPrompt {
		t.Fatalf("current_instructions = %q, want %q", resp.CurrentInstructions, customPrompt)
	}

	// Switching language query uses the requested official preset.
	specEN := relayTeamSpec(t, "en", service.RelayCoderSystemKey)
	w = callGetAgentRelayPreset(t, testUserID, coder.ID, "language=en")
	if w.Code != http.StatusOK {
		t.Fatalf("GET relay-preset (en): expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.PresetInstructions != specEN.Instructions {
		t.Fatalf("expected English preset instructions when language=en")
	}
}

func TestAgentRelayPreset_NonRelayAgentReturns404(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Preset NonRelay Runtime")
	ordinaryAgent := dbfx.Agent(t, "Ordinary Preset Probe", runtimeID)
	mikaAgent := dbfx.Agent(t, "Mika Preset Probe", runtimeID)
	dbfx.Exec(t, `UPDATE agent SET system_key = $2 WHERE id = $1`, mikaAgent, service.MikaSystemKey)

	for _, tc := range []struct {
		name string
		id   string
	}{
		{"ordinary agent", ordinaryAgent},
		{"mika system agent", mikaAgent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if w := callGetAgentRelayPreset(t, testUserID, tc.id, "language=zh-Hans"); w.Code != http.StatusNotFound {
				t.Fatalf("GET relay-preset: expected 404, got %d: %s", w.Code, w.Body.String())
			}
			if w := callResetAgentRelayPreset(t, testUserID, tc.id, map[string]any{"language": "zh-Hans"}); w.Code != http.StatusNotFound {
				t.Fatalf("POST relay-preset/reset: expected 404, got %d: %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestAgentRelayPreset_ResetRestoresAndEnforcesAuth(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	runtimeID := dbfx.Runtime(t, "Relay Preset Reset Runtime")
	nonce := time.Now().UnixNano()
	ownerUser := dbfx.User(t, "Relay Preset Owner", fmt.Sprintf("relay-preset-owner-%d@multica.ai", nonce))
	adminUser := dbfx.User(t, "Relay Preset Admin", fmt.Sprintf("relay-preset-admin-%d@multica.ai", nonce))
	otherMember := dbfx.User(t, "Relay Preset Member", fmt.Sprintf("relay-preset-member-%d@multica.ai", nonce))
	dbfx.Member(t, testWorkspaceID, ownerUser, "admin")
	dbfx.Member(t, testWorkspaceID, adminUser, "admin")
	dbfx.Member(t, testWorkspaceID, otherMember, "member")
	dbfx.Exec(t, `UPDATE agent_runtime SET owner_id = $2 WHERE id = $1`, runtimeID, ownerUser)
	cleanupRelayTeam(t)

	bootstrapped := bootstrapRelayTeamAs(t, ownerUser, map[string]any{
		"coder_runtime_id": runtimeID,
		"language":         "zh-Hans",
	})
	coder := relayTeamAgent(bootstrapped.CreatedAgents, service.RelayCoderSystemKey)
	dbfx.Exec(t, `UPDATE agent SET owner_id = $2, instructions = 'Custom instructions' WHERE id = $1`, coder.ID, ownerUser)

	// Unrelated member cannot read private relay agent preset or reset it.
	if w := callGetAgentRelayPreset(t, otherMember, coder.ID, "language=zh-Hans"); w.Code != http.StatusForbidden {
		t.Fatalf("GET relay-preset by unrelated member: expected 403, got %d: %s", w.Code, w.Body.String())
	}
	if w := callResetAgentRelayPreset(t, otherMember, coder.ID, map[string]any{"language": "zh-Hans"}); w.Code != http.StatusForbidden {
		t.Fatalf("POST relay-preset/reset by unrelated member: expected 403, got %d: %s", w.Code, w.Body.String())
	}

	// Machine credential actor is forbidden even with owner user context.
	machineReq := withURLParam(
		withChatTestWorkspaceCtx(t, newRequestAs(ownerUser, "POST", "/api/agents/"+coder.ID+"/relay-preset/reset", map[string]any{"language": "zh-Hans"})),
		"id",
		coder.ID,
	)
	machineReq.Header.Set("X-Actor-Source", "task_token")
	machineW := httptest.NewRecorder()
	testHandler.ResetAgentRelayPreset(machineW, machineReq)
	if machineW.Code != http.StatusForbidden {
		t.Fatalf("POST relay-preset/reset by task_token: expected 403, got %d: %s", machineW.Code, machineW.Body.String())
	}

	// Workspace admin (non-owner) can reset.
	specZH := relayTeamSpec(t, "zh-Hans", service.RelayCoderSystemKey)
	w := callResetAgentRelayPreset(t, adminUser, coder.ID, map[string]any{"language": "zh-Hans"})
	if w.Code != http.StatusOK {
		t.Fatalf("POST relay-preset/reset by admin: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var updated AgentResponse
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode updated agent: %v", err)
	}
	if updated.Instructions != specZH.Instructions {
		t.Fatalf("admin reset did not restore zh-Hans preset")
	}

	// Agent owner (even downgraded to member role) can reset with another language.
	dbfx.Exec(t, `UPDATE member SET role = 'member' WHERE workspace_id = $1 AND user_id = $2`, testWorkspaceID, ownerUser)
	specEN := relayTeamSpec(t, "en", service.RelayCoderSystemKey)
	w = callResetAgentRelayPreset(t, ownerUser, coder.ID, map[string]any{"language": "en"})
	if w.Code != http.StatusOK {
		t.Fatalf("POST relay-preset/reset by agent owner: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode updated agent: %v", err)
	}
	if updated.Instructions != specEN.Instructions {
		t.Fatalf("owner reset did not restore en preset")
	}

	// Empty body succeeds and falls back to default language ("en").
	if emptyW := callResetAgentRelayPreset(t, ownerUser, coder.ID, nil); emptyW.Code != http.StatusOK {
		t.Fatalf("POST relay-preset/reset with empty body: expected 200, got %d: %s", emptyW.Code, emptyW.Body.String())
	}

	// Invalid JSON body returns 400.
	badReq := withURLParam(
		withChatTestWorkspaceCtx(t, newRequestAs(ownerUser, "POST", "/api/agents/"+coder.ID+"/relay-preset/reset", "not-an-object")),
		"id",
		coder.ID,
	)
	badW := httptest.NewRecorder()
	testHandler.ResetAgentRelayPreset(badW, badReq)
	if badW.Code != http.StatusBadRequest {
		t.Fatalf("POST relay-preset/reset with invalid JSON: expected 400, got %d: %s", badW.Code, badW.Body.String())
	}

	// Verify DB persisted the restored preset and GET now reports matches_preset = true.
	getW := callGetAgentRelayPreset(t, ownerUser, coder.ID, "language=en")
	if getW.Code != http.StatusOK {
		t.Fatalf("GET relay-preset after reset: expected 200, got %d: %s", getW.Code, getW.Body.String())
	}
	var presetResp AgentRelayPresetResponse
	if err := json.Unmarshal(getW.Body.Bytes(), &presetResp); err != nil {
		t.Fatalf("decode preset response: %v", err)
	}
	if !presetResp.MatchesPreset {
		t.Fatalf("expected matches_preset = true after reset")
	}
}

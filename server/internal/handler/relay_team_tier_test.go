package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func callApplyRelayTeamTierAs(t *testing.T, userID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	req := withChatTestWorkspaceCtx(t, newRequestAs(userID, "POST", "/api/agents/relay-team/tier", body))
	w := httptest.NewRecorder()
	testHandler.ApplyRelayTeamTier(w, req)
	return w
}

func setupRelayTeamWithProviders(t *testing.T) (claudeRuntimeID, codexRuntimeID string, initial map[string]AgentResponse) {
	t.Helper()
	claudeRuntimeID = dbfx.Runtime(t, "Relay Tier Claude Runtime")
	codexRuntimeID = dbfx.Runtime(t, "Relay Tier Codex Runtime")
	dbfx.Exec(t, `UPDATE agent_runtime SET provider = 'claude', status = 'online' WHERE id = $1`, claudeRuntimeID)
	dbfx.Exec(t, `UPDATE agent_runtime SET provider = 'codex', status = 'online' WHERE id = $1`, codexRuntimeID)
	cleanupRelayTeam(t)

	bootstrapped := bootstrapRelayTeam(t, map[string]any{
		"coder_runtime_id":    claudeRuntimeID,
		"reviewer_runtime_id": claudeRuntimeID,
		"lead_runtime_id":     claudeRuntimeID,
		"manager_runtime_id":  claudeRuntimeID,
		"coder_model":         "claude-opus-4-7",
		"reviewer_model":      "claude-sonnet-4-6",
		"language":            "zh-Hans",
	})
	initial = make(map[string]AgentResponse, 4)
	for _, sysKey := range relayTeamSystemKeys {
		initial[sysKey] = relayTeamAgent(bootstrapped.CreatedAgents, sysKey)
	}
	return claudeRuntimeID, codexRuntimeID, initial
}

func readAgentTierSnapshot(t *testing.T, agentID string) (runtimeID, model string, maxConc int32) {
	t.Helper()
	dbfx.QueryRow(t, `
		SELECT runtime_id::text, COALESCE(model, ''), max_concurrent_tasks
		FROM agent WHERE id = $1
	`, agentID).Scan(&runtimeID, &model, &maxConc)
	return runtimeID, model, maxConc
}

func TestApplyRelayTeamTier_AtomicUpdateAllFourRoles(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	var (
		mu              sync.Mutex
		active          = true
		eventsPublished []string
	)
	testHandler.Bus.Subscribe(protocol.EventAgentStatus, func(e events.Event) {
		mu.Lock()
		defer mu.Unlock()
		if !active {
			return
		}
		payload, ok := e.Payload.(map[string]any)
		if !ok {
			return
		}
		agent, ok := payload["agent"].(AgentResponse)
		if !ok {
			return
		}
		eventsPublished = append(eventsPublished, agent.ID)
	})
	t.Cleanup(func() {
		mu.Lock()
		active = false
		mu.Unlock()
	})

	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "flagship",
		"roles": map[string]any{
			"manager":  map[string]any{"runtime_id": claudeRuntimeID, "model": "claude-opus-4-7", "max_concurrent_tasks": 1},
			"lead":     map[string]any{"runtime_id": claudeRuntimeID, "model": "claude-opus-4-7", "max_concurrent_tasks": 1},
			"coder":    map[string]any{"runtime_id": claudeRuntimeID, "model": "claude-opus-4-7", "max_concurrent_tasks": 3},
			"reviewer": map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp ApplyRelayTeamTierResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.TierName != "flagship" {
		t.Fatalf("tier_name = %q, want flagship", resp.TierName)
	}
	if len(resp.UpdatedAgents) != 4 || len(resp.Agents) != 4 {
		t.Fatalf("expected 4 updated and 4 team agents, got %d and %d", len(resp.UpdatedAgents), len(resp.Agents))
	}

	rtID, model, maxConc := readAgentTierSnapshot(t, initial[service.RelayCoderSystemKey].ID)
	if rtID != claudeRuntimeID || model != "claude-opus-4-7" || maxConc != 3 {
		t.Fatalf("coder mismatch: runtime=%s model=%s max=%d", rtID, model, maxConc)
	}
	rtID, model, maxConc = readAgentTierSnapshot(t, initial[service.RelayReviewerSystemKey].ID)
	if rtID != codexRuntimeID || model != "gpt-5.5" || maxConc != 2 {
		t.Fatalf("reviewer mismatch: runtime=%s model=%s max=%d", rtID, model, maxConc)
	}

	// Verify agent:status event was published for each updated relay team agent.
	mu.Lock()
	seen := make(map[string]bool, len(eventsPublished))
	for _, id := range eventsPublished {
		seen[id] = true
	}
	mu.Unlock()
	for _, sysKey := range relayTeamSystemKeys {
		id := initial[sysKey].ID
		if !seen[id] {
			t.Fatalf("expected agent:status broadcast for %s (%s)", sysKey, id)
		}
	}
}

func TestApplyRelayTeamTier_RollbackOnIncompatibleModel(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	// 3 valid updates + 1 incompatible model (claude model on codex runtime).
	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "flagship",
		"roles": map[string]any{
			"manager":  map[string]any{"runtime_id": claudeRuntimeID, "model": "claude-opus-4-7", "max_concurrent_tasks": 2},
			"lead":     map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
			"coder":    map[string]any{"runtime_id": claudeRuntimeID, "model": "claude-opus-4-7", "max_concurrent_tasks": 4},
			"reviewer": map[string]any{"runtime_id": codexRuntimeID, "model": "claude-sonnet-4-6", "max_concurrent_tasks": 2},
		},
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on incompatible model, got %d: %s", w.Code, w.Body.String())
	}

	// No role should have changed (no half-switched state).
	for _, sysKey := range relayTeamSystemKeys {
		orig := initial[sysKey]
		rtID, model, maxConc := readAgentTierSnapshot(t, orig.ID)
		if rtID != orig.RuntimeID || model != orig.Model || maxConc != orig.MaxConcurrentTasks {
			t.Fatalf("role %s mutated despite failure: got (%s, %q, %d), want (%s, %q, %d)",
				sysKey, rtID, model, maxConc, orig.RuntimeID, orig.Model, orig.MaxConcurrentTasks)
		}
	}
}

func TestApplyRelayTeamTier_RollbackOnOfflineOrQoderOrForeignRuntime(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, _, initial := setupRelayTeamWithProviders(t)

	offlineRuntimeID := dbfx.Runtime(t, "Relay Tier Offline Runtime")
	dbfx.Exec(t, `UPDATE agent_runtime SET provider = 'claude', status = 'offline' WHERE id = $1`, offlineRuntimeID)

	qoderRuntimeID := dbfx.Runtime(t, "Relay Tier Qoder Runtime")
	dbfx.Exec(t, `UPDATE agent_runtime SET provider = 'qoder_cloud', status = 'online' WHERE id = $1`, qoderRuntimeID)

	foreignWS := dbfx.Workspace(t, "Relay Tier Foreign", "relay-tier-foreign")
	foreignRuntimeID := dbfx.Runtime(t, "Relay Tier Foreign Runtime", testutil.Cols{
		"workspace_id": foreignWS,
		"provider":     "claude",
		"status":       "online",
	})

	for _, tc := range []struct {
		name      string
		runtimeID string
	}{
		{"offline runtime", offlineRuntimeID},
		{"qoder_cloud runtime", qoderRuntimeID},
		{"foreign workspace runtime", foreignRuntimeID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
				"tier_name": "economy",
				"roles": map[string]any{
					"manager":  map[string]any{"runtime_id": claudeRuntimeID, "max_concurrent_tasks": 2},
					"lead":     map[string]any{"runtime_id": claudeRuntimeID, "max_concurrent_tasks": 2},
					"coder":    map[string]any{"runtime_id": claudeRuntimeID, "max_concurrent_tasks": 3},
					"reviewer": map[string]any{"runtime_id": tc.runtimeID, "max_concurrent_tasks": 2},
				},
			})
			if w.Code != http.StatusBadRequest {
				t.Fatalf("expected 400 for %s, got %d: %s", tc.name, w.Code, w.Body.String())
			}
			for _, sysKey := range relayTeamSystemKeys {
				orig := initial[sysKey]
				rtID, model, maxConc := readAgentTierSnapshot(t, orig.ID)
				if rtID != orig.RuntimeID || model != orig.Model || maxConc != orig.MaxConcurrentTasks {
					t.Fatalf("%s: role %s mutated despite failure", tc.name, sysKey)
				}
			}
		})
	}
}

func TestApplyRelayTeamTier_RollbackOnArchivedRole(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	_, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	// Archive lead so the 4th role fails inside the transaction.
	dbfx.Exec(t, `UPDATE agent SET archived_at = now() WHERE id = $1`, initial[service.RelayLeadSystemKey].ID)

	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "balanced",
		"roles": map[string]any{
			"manager":  map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
			"coder":    map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 3},
			"reviewer": map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
			"lead":     map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
		},
	})
	if w.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for archived role, got %d: %s", w.Code, w.Body.String())
	}

	// Verify the other 3 roles were rolled back completely.
	for _, sysKey := range []string{service.RelayManagerSystemKey, service.RelayCoderSystemKey, service.RelayReviewerSystemKey} {
		orig := initial[sysKey]
		rtID, model, maxConc := readAgentTierSnapshot(t, orig.ID)
		if rtID != orig.RuntimeID || model != orig.Model || maxConc != orig.MaxConcurrentTasks {
			t.Fatalf("role %s mutated despite rollback: got (%s, %q, %d), want (%s, %q, %d)",
				sysKey, rtID, model, maxConc, orig.RuntimeID, orig.Model, orig.MaxConcurrentTasks)
		}
	}
}

func TestApplyRelayTeamTier_AuthAndValidation(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	nonce := time.Now().UnixNano()
	memberUser := dbfx.User(t, "Relay Tier Member", fmt.Sprintf("relay-tier-member-%d@multica.ai", nonce))
	adminUser := dbfx.User(t, "Relay Tier Admin", fmt.Sprintf("relay-tier-admin-%d@multica.ai", nonce))
	dbfx.Member(t, testWorkspaceID, memberUser, "member")
	dbfx.Member(t, testWorkspaceID, adminUser, "admin")

	validBody := map[string]any{
		"roles": map[string]any{
			"coder": map[string]any{"runtime_id": codexRuntimeID, "max_concurrent_tasks": 2},
		},
	}

	// Regular member -> 403.
	if w := callApplyRelayTeamTierAs(t, memberUser, validBody); w.Code != http.StatusForbidden {
		t.Fatalf("member call: expected 403, got %d: %s", w.Code, w.Body.String())
	}

	// Machine credential actor -> 403 even with owner user context.
	machineReq := withChatTestWorkspaceCtx(t, newRequestAs(testUserID, "POST", "/api/agents/relay-team/tier", validBody))
	machineReq.Header.Set("X-Actor-Source", "task_token")
	machineW := httptest.NewRecorder()
	testHandler.ApplyRelayTeamTier(machineW, machineReq)
	if machineW.Code != http.StatusForbidden {
		t.Fatalf("machine credential call: expected 403, got %d: %s", machineW.Code, machineW.Body.String())
	}

	// Invalid inputs -> 400.
	badCases := []struct {
		name string
		body any
	}{
		{"invalid tier_name", map[string]any{"tier_name": "ultra", "roles": validBody["roles"]}},
		{"empty roles", map[string]any{"tier_name": "economy", "roles": map[string]any{}}},
		{"unknown role", map[string]any{"roles": map[string]any{"qa": map[string]any{"runtime_id": claudeRuntimeID}}}},
		{"missing runtime_id", map[string]any{"roles": map[string]any{"coder": map[string]any{"model": "claude-opus-4-7"}}}},
		{"concurrency below 1", map[string]any{"roles": map[string]any{"coder": map[string]any{"runtime_id": claudeRuntimeID, "max_concurrent_tasks": 0}}}},
		{"concurrency above 100", map[string]any{"roles": map[string]any{"coder": map[string]any{"runtime_id": claudeRuntimeID, "max_concurrent_tasks": 101}}}},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if w := callApplyRelayTeamTierAs(t, testUserID, tc.body); w.Code != http.StatusBadRequest {
				t.Fatalf("%s: expected 400, got %d: %s", tc.name, w.Code, w.Body.String())
			}
		})
	}

	// Admin without access to another owner's private runtime -> 403.
	if w := callApplyRelayTeamTierAs(t, adminUser, validBody); w.Code != http.StatusForbidden {
		t.Fatalf("admin call on private runtime: expected 403, got %d: %s", w.Code, w.Body.String())
	}

	// Share runtime publicly; admin succeeds; omitted tier_name defaults to "custom";
	// incompatible model is cleared automatically when switching runtime without specifying model.
	dbfx.Exec(t, `UPDATE agent_runtime SET visibility = 'public' WHERE id = $1`, codexRuntimeID)
	w := callApplyRelayTeamTierAs(t, adminUser, validBody)
	if w.Code != http.StatusOK {
		t.Fatalf("admin call: expected 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp ApplyRelayTeamTierResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode admin response: %v", err)
	}
	if resp.TierName != "custom" {
		t.Fatalf("default tier_name = %q, want custom", resp.TierName)
	}
	rtID, model, maxConc := readAgentTierSnapshot(t, initial[service.RelayCoderSystemKey].ID)
	if rtID != codexRuntimeID || model != "" || maxConc != 2 {
		t.Fatalf("expected coder switched to codex with cleared model and max=2, got (%s, %q, %d)", rtID, model, maxConc)
	}
}

func TestApplyRelayTeamTier_ReassignsPendingTasksAndUpdatesRuntimeMode(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, codexRuntimeID, initial := setupRelayTeamWithProviders(t)
	dbfx.Exec(t, `UPDATE agent_runtime SET runtime_mode = 'cloud' WHERE id = $1`, codexRuntimeID)

	coderID := initial[service.RelayCoderSystemKey].ID
	queuedTaskID := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"status":     "queued",
	})
	deferredTaskID := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"status":     "deferred",
	})
	runningTaskID := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"status":     "running",
	})

	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "flagship",
		"roles": map[string]any{
			"coder": map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5", "max_concurrent_tasks": 2},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	taskRuntime := func(taskID string) string {
		var rt string
		dbfx.QueryRow(t, `SELECT runtime_id::text FROM agent_task_queue WHERE id = $1`, taskID).Scan(&rt)
		return rt
	}
	if got := taskRuntime(queuedTaskID); got != codexRuntimeID {
		t.Fatalf("queued task runtime_id = %s, want %s", got, codexRuntimeID)
	}
	if got := taskRuntime(deferredTaskID); got != codexRuntimeID {
		t.Fatalf("deferred task runtime_id = %s, want %s", got, codexRuntimeID)
	}
	if got := taskRuntime(runningTaskID); got != claudeRuntimeID {
		t.Fatalf("running task runtime_id = %s, want old runtime %s", got, claudeRuntimeID)
	}

	var runtimeMode string
	dbfx.QueryRow(t, `SELECT runtime_mode FROM agent WHERE id = $1`, coderID).Scan(&runtimeMode)
	if runtimeMode != "cloud" {
		t.Fatalf("coder runtime_mode = %q, want cloud", runtimeMode)
	}
}

func TestApplyRelayTeamTier_RetiresSessionsAndClearsChatPointers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	claudeRuntimeID, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	// Part 1: model change retires both completed and active task sessions, and
	// clears chat_session.session_id/runtime_id.
	coderID := initial[service.RelayCoderSystemKey].ID
	issueA := dbfx.Issue(t, "tier-model-change issue", testutil.Cols{"status": "in_progress"})
	completedTaskA := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"issue_id":   issueA,
		"status":     "completed",
		"session_id": "ses-coder-completed",
	})
	runningTaskA := dbfx.Task(t, coderID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"issue_id":   issueA,
		"status":     "running",
		"session_id": "ses-coder-running",
	})
	var chatA string
	dbfx.QueryRow(t, `
		INSERT INTO chat_session (workspace_id, agent_id, creator_id, title, status, runtime_id, session_id, work_dir)
		VALUES ($1, $2, $3, 'tier chat A', 'active', $4, 'chat-ses-a', '/tmp/tier-a')
		RETURNING id::text
	`, testWorkspaceID, coderID, testUserID, claudeRuntimeID).Scan(&chatA)
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM chat_session WHERE id = $1`, chatA)
	})

	// Part 2: runtime-only change (keeping model compatible/omitted) retires
	// completed task session, leaves running task session and chat pointer intact.
	leadID := initial[service.RelayLeadSystemKey].ID
	dbfx.Exec(t, `UPDATE agent SET model = 'shared-custom-model' WHERE id = $1`, leadID)
	issueB := dbfx.Issue(t, "tier-runtime-only issue", testutil.Cols{"status": "in_progress"})
	completedTaskB := dbfx.Task(t, leadID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"issue_id":   issueB,
		"status":     "completed",
		"session_id": "ses-lead-completed",
	})
	runningTaskB := dbfx.Task(t, leadID, testutil.Cols{
		"runtime_id": claudeRuntimeID,
		"issue_id":   issueB,
		"status":     "running",
		"session_id": "ses-lead-running",
	})
	var chatB string
	dbfx.QueryRow(t, `
		INSERT INTO chat_session (workspace_id, agent_id, creator_id, title, status, runtime_id, session_id, work_dir)
		VALUES ($1, $2, $3, 'tier chat B', 'active', $4, 'chat-ses-b', '/tmp/tier-b')
		RETURNING id::text
	`, testWorkspaceID, leadID, testUserID, claudeRuntimeID).Scan(&chatB)
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM chat_session WHERE id = $1`, chatB)
	})

	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "flagship",
		"roles": map[string]any{
			"coder": map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5"},
			"lead":  map[string]any{"runtime_id": codexRuntimeID},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	retiredOf := func(taskID string) string {
		var retired string
		dbfx.QueryRow(t, `SELECT COALESCE(retired_session_id, '') FROM agent_task_queue WHERE id = $1`, taskID).Scan(&retired)
		return retired
	}
	if got := retiredOf(completedTaskA); got != "ses-coder-completed" {
		t.Fatalf("coder completed retired_session_id = %q, want ses-coder-completed", got)
	}
	if got := retiredOf(runningTaskA); got != "ses-coder-running" {
		t.Fatalf("coder running retired_session_id = %q, want ses-coder-running", got)
	}
	if got := retiredOf(completedTaskB); got != "ses-lead-completed" {
		t.Fatalf("lead completed retired_session_id = %q, want ses-lead-completed", got)
	}
	if got := retiredOf(runningTaskB); got != "" {
		t.Fatalf("lead running retired_session_id = %q, want empty on runtime-only change", got)
	}

	var chatASes, chatARt, chatBSes string
	dbfx.QueryRow(t, `SELECT COALESCE(session_id, ''), COALESCE(runtime_id::text, '') FROM chat_session WHERE id = $1`, chatA).Scan(&chatASes, &chatARt)
	if chatASes != "" || chatARt != "" {
		t.Fatalf("chatA pointers after model change = (session=%q, runtime=%q), want both empty", chatASes, chatARt)
	}
	dbfx.QueryRow(t, `SELECT COALESCE(session_id, '') FROM chat_session WHERE id = $1`, chatB).Scan(&chatBSes)
	if chatBSes != "chat-ses-b" {
		t.Fatalf("chatB session_id after runtime-only change = %q, want chat-ses-b", chatBSes)
	}
}

func TestApplyRelayTeamTier_RejectsPrivateRuntimeInaccessibleToAgentOwner(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	_, _, initial := setupRelayTeamWithProviders(t)

	nonce := time.Now().UnixNano()
	adminUser := dbfx.User(t, "Relay Tier Private Admin", fmt.Sprintf("relay-tier-priv-admin-%d@multica.ai", nonce))
	dbfx.Member(t, testWorkspaceID, adminUser, "admin")

	// Runtime is owned by adminUser and private, so testUserID (owner of the
	// relay agents) does NOT have access to it.
	adminPrivateRT := dbfx.Runtime(t, "Admin Private Runtime", testutil.Cols{
		"owner_id":   adminUser,
		"visibility": "private",
		"provider":   "claude",
		"status":     "online",
	})

	w := callApplyRelayTeamTierAs(t, adminUser, map[string]any{
		"tier_name": "economy",
		"roles": map[string]any{
			"manager":  map[string]any{"runtime_id": adminPrivateRT, "max_concurrent_tasks": 2},
			"lead":     map[string]any{"runtime_id": adminPrivateRT, "max_concurrent_tasks": 2},
			"coder":    map[string]any{"runtime_id": adminPrivateRT, "max_concurrent_tasks": 2},
			"reviewer": map[string]any{"runtime_id": adminPrivateRT, "max_concurrent_tasks": 2},
		},
	})
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when agent owner lacks private runtime access, got %d: %s", w.Code, w.Body.String())
	}

	for _, sysKey := range relayTeamSystemKeys {
		orig := initial[sysKey]
		rtID, model, maxConc := readAgentTierSnapshot(t, orig.ID)
		if rtID != orig.RuntimeID || model != orig.Model || maxConc != orig.MaxConcurrentTasks {
			t.Fatalf("role %s mutated despite 403 rollback", sysKey)
		}
	}
}

func TestApplyRelayTeamTier_EnrichesUnchangedAgentsInResponse(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	_, codexRuntimeID, initial := setupRelayTeamWithProviders(t)

	reviewerID := initial[service.RelayReviewerSystemKey].ID
	var skillID string
	dbfx.QueryRow(t, `
		INSERT INTO skill (workspace_id, name, description, content, config, created_by)
		VALUES ($1, $2, 'tier test skill', 'body', '{}'::jsonb, $3)
		RETURNING id::text
	`, testWorkspaceID, fmt.Sprintf("relay-tier-skill-%d", time.Now().UnixNano()), testUserID).Scan(&skillID)
	dbfx.Exec(t, `INSERT INTO agent_skill (agent_id, skill_id) VALUES ($1, $2)`, reviewerID, skillID)
	dbfx.Exec(t, `UPDATE agent SET permission_mode = 'public_to', visibility = 'workspace' WHERE id = $1`, reviewerID)
	dbfx.Exec(t, `
		INSERT INTO agent_invocation_target (agent_id, target_type, target_id, created_by)
		VALUES ($1, 'workspace', $2, $3)
	`, reviewerID, testWorkspaceID, testUserID)
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM agent_invocation_target WHERE agent_id = $1`, reviewerID)
		dbfx.Exec(t, `DELETE FROM agent_skill WHERE agent_id = $1 AND skill_id = $2`, reviewerID, skillID)
		dbfx.Exec(t, `DELETE FROM skill WHERE id = $1`, skillID)
	})

	// Update only coder; reviewer stays unchanged.
	w := callApplyRelayTeamTierAs(t, testUserID, map[string]any{
		"tier_name": "custom",
		"roles": map[string]any{
			"coder": map[string]any{"runtime_id": codexRuntimeID, "model": "gpt-5.5"},
		},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
	}

	var resp ApplyRelayTeamTierResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	rev := relayTeamAgent(resp.Agents, service.RelayReviewerSystemKey)
	if len(rev.Skills) != 1 || rev.Skills[0].ID != skillID {
		t.Fatalf("unchanged reviewer skills = %+v, want skill %s", rev.Skills, skillID)
	}
	if len(rev.InvocationTargets) != 1 || rev.InvocationTargets[0].TargetType != "workspace" {
		t.Fatalf("unchanged reviewer invocation_targets = %+v, want workspace target", rev.InvocationTargets)
	}
}

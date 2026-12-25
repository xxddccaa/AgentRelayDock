package handler

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func advanceRelayToFullTestPass(t *testing.T, f relayFixture, metadata map[string]any) (db.AgentTaskQueue, db.IssueRelayRun) {
	t.Helper()
	completeRelayTask(t, uuidToString(f.run(t).ActiveTaskID), "implemented")

	router := relayMCPTestRouter()
	reviewerTask := f.latestTaskFor(t, f.reviewerID)
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, reviewerTask), issuerelay.ToolSubmitReview,
		map[string]any{"verdict": "APPROVE"}); report.Result.IsError {
		t.Fatalf("review submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(reviewerTask.ID), "no protocol lines in this reply")
	if run := f.run(t); run.Stage != issuerelay.StageFullTesting {
		t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageFullTesting)
	}

	fullTestTask := f.latestTaskFor(t, f.coderID)
	arguments := map[string]any{"status": "PASS", "summary": "focused tests passed"}
	for key, value := range metadata {
		arguments[key] = value
	}
	if report := relayMCPInvokeTool(t, router, relayTaskToken(t, fullTestTask), issuerelay.ToolSubmitFullTest, arguments); report.Result.IsError {
		t.Fatalf("full-test submission rejected: %s", relayMCPText(report))
	}
	completeRelayTask(t, uuidToString(fullTestTask.ID), "no protocol lines in this reply")
	return fullTestTask, f.run(t)
}

func TestIssueRelayGuardrailDisabledByDefault(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(relayEnvProtectedPaths, "")

	f := newRelayFixture(t)
	f.start(t, false, "go test ./...")
	_, run := advanceRelayToFullTestPass(t, f, map[string]any{
		"commit_sha": "abc123",
		"branch":     "selfdev/default-guardrail",
		"diff_stat":  "server/migrations/001.sql | 10 ++++++++++",
	})
	if run.Stage != issuerelay.StageApproved {
		t.Fatalf("stage = %q, want %q when env is unset", run.Stage, issuerelay.StageApproved)
	}
	if decisions := f.decisions(t, uuidToString(run.ID)); len(decisions) != 0 {
		t.Fatalf("unexpected decisions when guardrail disabled: %+v", decisions)
	}
}

func TestIssueRelayGuardrailBlocksAndAllowsHumanRelease(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv(relayEnvProtectedPaths, "server/migrations/**, .github/**, **/auth/**")

	t.Run("non-matching delivery passes through", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		_, run := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha":   "safe123",
			"branch":       "selfdev/safe",
			"diff_stat":    "server/internal/issuerelay/notes.go | 3 +++",
			"diff_preview": "diff --git a/server/internal/issuerelay/notes.go b/server/internal/issuerelay/notes.go\n+// ok",
			"dirty_files":  []string{"M server/internal/issuerelay/notes.go"},
		})
		if run.Stage != issuerelay.StageApproved {
			t.Fatalf("stage = %q, want %q", run.Stage, issuerelay.StageApproved)
		}
	})

	t.Run("option A releases delivery and prevents re-blocking on same run", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		fullTestTask, run := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha":   "mig123",
			"branch":       "selfdev/migration",
			"diff_stat":    "server/migrations/001.sql | 8 ++++++++",
			"diff_preview": "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n+# change",
			"dirty_files":  []string{"M server/internal/auth/jwt.go"},
			"test_summary": "go test PASS",
		})
		if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
			t.Fatalf("expected b2_blocked with no active task, got %+v", run)
		}
		for _, wantPath := range []string{"server/migrations/001.sql", ".github/workflows/ci.yml", "server/internal/auth/jwt.go"} {
			if !strings.Contains(run.BlockedReason.String, wantPath) {
				t.Fatalf("blocked_reason %q missing %q", run.BlockedReason.String, wantPath)
			}
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Title != relayProtectedPathTitle {
			t.Fatalf("decisions = %+v", decisions)
		}
		for _, wantPath := range []string{"server/migrations/001.sql", ".github/workflows/ci.yml", "server/internal/auth/jwt.go"} {
			if !strings.Contains(decisions[0].ContextSummary, wantPath) {
				t.Fatalf("decision context %q missing %q", decisions[0].ContextSummary, wantPath)
			}
		}
		var opts []issuerelay.Option
		if err := json.Unmarshal(decisions[0].OptionsJson, &opts); err != nil || len(opts) != 2 || opts[0].ID != "A" || opts[1].ID != "B" {
			t.Fatalf("options = %s (%v)", string(decisions[0].OptionsJson), err)
		}
		if f.relayInboxCount(t) != 1 {
			t.Fatalf("relay inbox count = %d, want 1", f.relayInboxCount(t))
		}

		// Human selects Option A -> approves immediately and keeps delivery metadata.
		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option":   "A",
			"resolution_note": "approved migration and workflow change",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option A: %d %s", w.Code, w.Body.String())
		}
		approved := f.run(t)
		if approved.Stage != issuerelay.StageApproved || approved.ActiveTaskID.Valid {
			t.Fatalf("expected approved with no active task, got %+v", approved)
		}
		var card issuerelay.Delivery
		if err := json.Unmarshal(approved.DeliveryJson, &card); err != nil {
			t.Fatalf("decode delivery card: %v", err)
		}
		if card.CommitSHA != "mig123" || card.Branch != "selfdev/migration" || card.TestSummary != "go test PASS" {
			t.Fatalf("delivery card lost metadata: %+v", card)
		}

		// Re-evaluating the guardrail on the same run must not block again.
		recheckRun := approved
		recheckRun.Stage = issuerelay.StageFullTesting
		recheckPlan := issuerelay.Plan{
			Stage:    issuerelay.StageApproved,
			Round:    int(approved.Round),
			Delivery: &card,
		}
		gotPlan := testHandler.applyRelayProtectedPathGuardrail(context.Background(), recheckRun, recheckPlan)
		if gotPlan.Stage != issuerelay.StageApproved {
			t.Fatalf("expected guardrail override to stay approved, got %+v (task=%v)", gotPlan, fullTestTask.ID)
		}
	})

	t.Run("accept_approved releases delivery and prevents re-blocking on same run", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		_, run := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha": "acc123",
			"branch":     "selfdev/accept",
			"diff_stat":  "server/migrations/002.sql | 4 ++++",
		})
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("expected b2_blocked, got %+v", run)
		}
		decisions := f.decisions(t, uuidToString(run.ID))

		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"accept_approved": true,
			"resolution_note": "accepted as-is",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("accept_approved: %d %s", w.Code, w.Body.String())
		}
		approved := f.run(t)
		if approved.Stage != issuerelay.StageApproved {
			t.Fatalf("expected approved after accept_approved, got %+v", approved)
		}
		var card issuerelay.Delivery
		if err := json.Unmarshal(approved.DeliveryJson, &card); err != nil {
			t.Fatalf("decode delivery card: %v", err)
		}
		if card.CommitSHA != "acc123" || card.Branch != "selfdev/accept" {
			t.Fatalf("delivery card lost metadata: %+v", card)
		}

		recheckRun := approved
		recheckRun.Stage = issuerelay.StageFullTesting
		recheckPlan := issuerelay.Plan{
			Stage:    issuerelay.StageApproved,
			Round:    int(approved.Round),
			Delivery: &card,
		}
		if got := testHandler.applyRelayProtectedPathGuardrail(context.Background(), recheckRun, recheckPlan); got.Stage != issuerelay.StageApproved {
			t.Fatalf("expected accept_approved override to allow recheck, got %+v", got)
		}
	})

	t.Run("option B returns to coding without granting override", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		_, run := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha": "ret123",
			"diff_stat":  "server/migrations/003.sql | 5 +++++",
		})
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("expected b2_blocked, got %+v", run)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		coderCount := f.taskCountFor(t, f.coderID)

		w := httptest.NewRecorder()
		testHandler.ResolveIssueRelayDecision(w, relayURLParam("POST", map[string]any{
			"chosen_option":   "B",
			"resolution_note": "remove migration edit",
		}, map[string]string{"id": f.issueID, "decisionId": uuidToString(decisions[0].ID)}))
		if w.Code != http.StatusOK {
			t.Fatalf("resolve option B: %d %s", w.Code, w.Body.String())
		}
		returned := f.run(t)
		if returned.Stage != issuerelay.StageCoding || returned.Round != 2 || !returned.ActiveTaskID.Valid {
			t.Fatalf("expected coding round 2 with active task, got %+v", returned)
		}
		if f.taskCountFor(t, f.coderID) != coderCount+1 {
			t.Fatalf("expected Option B to dispatch a new coding task")
		}

		// Still touching protected path -> must block again.
		_, blockedAgain := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha": "ret456",
			"diff_stat":  "server/migrations/003.sql | 2 ++",
		})
		if blockedAgain.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("expected Option B not to grant override, got %+v", blockedAgain)
		}
	})
}

func TestIssueRelayBudgetGuardrailEstimatesUncostedUsage(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	t.Setenv("MULTICA_RELAY_MAX_COST_USD", "0.50")
	t.Setenv("MULTICA_RELAY_MAX_DURATION_MINUTES", "0")

	t.Run("builtin rate trips budget guardrail for null cost_usd_ticks", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		// 400_000 input tokens at $1.5/M = $0.60 > $0.50 limit.
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 400_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
			t.Fatalf("expected b2_blocked for uncosted built-in estimate, got %+v", run)
		}
		if !strings.Contains(run.BlockedReason.String, "cost $0.6000 exceeded limit $0.5000") {
			t.Fatalf("blocked_reason = %q, want $0.6000 exceeded $0.5000", run.BlockedReason.String)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 || decisions[0].Category != issuerelay.DecisionB2 || decisions[0].Title != relayBudgetExceededTitle {
			t.Fatalf("decisions = %+v", decisions)
		}
		if !strings.Contains(decisions[0].ContextSummary, "$0.6000") {
			t.Fatalf("decision context = %q, want $0.6000", decisions[0].ContextSummary)
		}
	})

	t.Run("runtime model_pricing override takes precedence over builtin rate", func(t *testing.T) {
		f := newRelayFixture(t)
		dbfx.Exec(t, `UPDATE agent_runtime SET model_pricing = $2::jsonb WHERE id = $1`,
			f.runtimeID, `{"gemini-helium-high":{"input":10,"output":0,"cache_read":0,"cache_write":0,"source_url":"https://example.test/pricing"}}`)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		// 100_000 input tokens: $0.15 built-in (under limit) vs $1.00 custom override (over limit).
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 100_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || run.ActiveTaskID.Valid {
			t.Fatalf("expected b2_blocked for custom model_pricing override, got %+v", run)
		}
		if !strings.Contains(run.BlockedReason.String, "cost $1.0000 exceeded limit $0.5000") {
			t.Fatalf("blocked_reason = %q, want $1.0000 exceeded $0.5000", run.BlockedReason.String)
		}
	})

	t.Run("explicit zero cost_usd_ticks is preserved", func(t *testing.T) {
		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":        uuidToString(coderTask.ID),
			"provider":       "antigravity",
			"model":          "gemini-helium-high",
			"input_tokens":   400_000,
			"cost_usd_ticks": 0,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageReviewing {
			t.Fatalf("expected reviewing when cost_usd_ticks explicitly 0, got %+v", run)
		}
	})
}

func setTestWorkspaceSettingsForTest(t *testing.T, settingsJSON string) {
	t.Helper()
	var prev []byte
	dbfx.QueryRow(t, `SELECT settings FROM workspace WHERE id = $1`, testWorkspaceID).Scan(&prev)
	t.Cleanup(func() {
		dbfx.Exec(t, `UPDATE workspace SET settings = $2::jsonb WHERE id = $1`, testWorkspaceID, string(prev))
	})
	dbfx.Exec(t, `UPDATE workspace SET settings = $2::jsonb WHERE id = $1`, testWorkspaceID, settingsJSON)
}

func TestUpdateWorkspaceRelayGuardrailsValidation(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	wsID := dbfx.Workspace(t, "Guardrails Validation", "relay-guardrails-validation-"+uuid.NewString()[:8])
	dbfx.Member(t, wsID, testUserID, "owner")

	t.Run("accepts valid relay_guardrails config", func(t *testing.T) {
		req := withURLParam(newRequest(http.MethodPatch, "/api/workspaces/"+wsID, map[string]any{
			"settings": map[string]any{
				"theme": "dark",
				"relay_guardrails": map[string]any{
					"max_cost_usd":         5.5,
					"max_duration_minutes": 90,
					"protected_paths":      []string{"migrations/", "scripts/dock-engine.sh"},
					"webhook_url":          "http://127.0.0.1:9000/relay",
				},
			},
		}), "id", wsID)
		testutil.Call(t, testHandler.UpdateWorkspace, req).Want(http.StatusOK)

		var raw []byte
		dbfx.QueryRow(t, `SELECT settings FROM workspace WHERE id = $1`, wsID).Scan(&raw)
		cfg, err := ParseWorkspaceRelayGuardrails(raw)
		if err != nil {
			t.Fatalf("stored settings invalid: %v (%s)", err, string(raw))
		}
		if cfg.MaxCostUSD == nil || *cfg.MaxCostUSD != 5.5 {
			t.Fatalf("max_cost_usd = %v, want 5.5", cfg.MaxCostUSD)
		}
		if cfg.MaxDurationMinutes == nil || *cfg.MaxDurationMinutes != 90 {
			t.Fatalf("max_duration_minutes = %v, want 90", cfg.MaxDurationMinutes)
		}
		if cfg.WebhookURL != "http://127.0.0.1:9000/relay" {
			t.Fatalf("webhook_url = %q, want http://127.0.0.1:9000/relay", cfg.WebhookURL)
		}
	})

	var baseline []byte
	dbfx.QueryRow(t, `SELECT settings FROM workspace WHERE id = $1`, wsID).Scan(&baseline)

	invalidCases := []struct {
		name     string
		settings map[string]any
	}{
		{"negative max_cost_usd", map[string]any{"relay_guardrails": map[string]any{"max_cost_usd": -1}}},
		{"negative max_duration_minutes", map[string]any{"relay_guardrails": map[string]any{"max_duration_minutes": -5}}},
		{"non-integer max_duration_minutes", map[string]any{"relay_guardrails": map[string]any{"max_duration_minutes": 12.5}}},
		{"http non-local webhook_url", map[string]any{"relay_guardrails": map[string]any{"webhook_url": "http://example.com/hook"}}},
		{"ftp webhook_url", map[string]any{"relay_guardrails": map[string]any{"webhook_url": "ftp://example.com/hook"}}},
	}
	for _, tc := range invalidCases {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			req := withURLParam(newRequest(http.MethodPatch, "/api/workspaces/"+wsID, map[string]any{
				"settings": tc.settings,
			}), "id", wsID)
			testutil.Call(t, testHandler.UpdateWorkspace, req).Want(http.StatusBadRequest)

			var after []byte
			dbfx.QueryRow(t, `SELECT settings FROM workspace WHERE id = $1`, wsID).Scan(&after)
			if string(after) != string(baseline) {
				t.Fatalf("invalid settings persisted: got %s, want %s", string(after), string(baseline))
			}
		})
	}
}

func TestIssueRelayGuardrailWorkspaceSettings(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	t.Run("workspace protected_paths unions with env patterns", func(t *testing.T) {
		t.Setenv(relayEnvProtectedPaths, "server/migrations/**")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"protected_paths":["scripts/dock-engine.sh"]}}`)

		fEnv := newRelayFixture(t)
		fEnv.start(t, false, "go test ./...")
		_, envRun := advanceRelayToFullTestPass(t, fEnv, map[string]any{
			"commit_sha": "env123",
			"diff_stat":  "server/migrations/009.sql | 3 +++",
		})
		if envRun.Stage != issuerelay.StageB2Blocked || !strings.Contains(envRun.BlockedReason.String, "server/migrations/009.sql") {
			t.Fatalf("expected env pattern to stay enforced, got stage=%q reason=%q", envRun.Stage, envRun.BlockedReason.String)
		}

		fWS := newRelayFixture(t)
		fWS.start(t, false, "go test ./...")
		_, wsRun := advanceRelayToFullTestPass(t, fWS, map[string]any{
			"commit_sha": "ws123",
			"diff_stat":  "scripts/dock-engine.sh | 4 ++++",
		})
		if wsRun.Stage != issuerelay.StageB2Blocked || !strings.Contains(wsRun.BlockedReason.String, "scripts/dock-engine.sh") {
			t.Fatalf("expected workspace protected path to block, got stage=%q reason=%q", wsRun.Stage, wsRun.BlockedReason.String)
		}
	})

	t.Run("workspace max_cost_usd triggers block when env is unset", func(t *testing.T) {
		t.Setenv(relayEnvMaxCostUSD, "")
		t.Setenv(relayEnvMaxDurationMin, "")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"max_cost_usd":0.5}}`)

		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 400_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		run := f.run(t)
		if run.Stage != issuerelay.StageB2Blocked || !strings.Contains(run.BlockedReason.String, "cost $0.6000 exceeded limit $0.5000") {
			t.Fatalf("expected workspace cost guardrail block, got stage=%q reason=%q", run.Stage, run.BlockedReason.String)
		}
	})

	t.Run("workspace max_cost_usd overrides env value", func(t *testing.T) {
		t.Setenv(relayEnvMaxCostUSD, "0.10")
		t.Setenv(relayEnvMaxDurationMin, "")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"max_cost_usd":5}}`)

		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 400_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		if run := f.run(t); run.Stage != issuerelay.StageReviewing {
			t.Fatalf("expected workspace max_cost_usd=5 to override env=0.10, got stage=%q reason=%q", run.Stage, run.BlockedReason.String)
		}
	})

	t.Run("workspace explicit zero disables env max_cost_usd", func(t *testing.T) {
		t.Setenv(relayEnvMaxCostUSD, "0.10")
		t.Setenv(relayEnvMaxDurationMin, "")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"max_cost_usd":0}}`)

		f := newRelayFixture(t)
		f.start(t, false, "")
		coderTask := f.latestTaskFor(t, f.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 400_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")

		if run := f.run(t); run.Stage != issuerelay.StageReviewing {
			t.Fatalf("expected workspace max_cost_usd=0 to disable env limit, got stage=%q reason=%q", run.Stage, run.BlockedReason.String)
		}
	})

	t.Run("omitted workspace max_cost_usd falls back to env while workspace duration applies", func(t *testing.T) {
		t.Setenv(relayEnvMaxCostUSD, "0.50")
		t.Setenv(relayEnvMaxDurationMin, "")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"max_duration_minutes":2}}`)

		fCost := newRelayFixture(t)
		fCost.start(t, false, "")
		coderTask := fCost.latestTaskFor(t, fCost.coderID)
		dbfx.Insert(t, "task_usage", testutil.Cols{
			"task_id":      uuidToString(coderTask.ID),
			"provider":     "antigravity",
			"model":        "gemini-helium-high",
			"input_tokens": 400_000,
		})
		completeRelayTask(t, uuidToString(coderTask.ID), "Implemented changes.")
		if run := fCost.run(t); run.Stage != issuerelay.StageB2Blocked || !strings.Contains(run.BlockedReason.String, "cost $0.6000 exceeded limit $0.5000") {
			t.Fatalf("expected omitted max_cost_usd to fall back to env, got stage=%q reason=%q", run.Stage, run.BlockedReason.String)
		}

		t.Setenv(relayEnvMaxCostUSD, "")
		fDur := newRelayFixture(t)
		fDur.start(t, false, "")
		durTask := fDur.latestTaskFor(t, fDur.coderID)
		startedAt := time.Now().Add(-5 * time.Minute)
		dbfx.Exec(t, `UPDATE agent_task_queue SET started_at = $2 WHERE id = $1`, durTask.ID, startedAt)
		completeRelayTask(t, uuidToString(durTask.ID), "Implemented changes.")
		if run := fDur.run(t); run.Stage != issuerelay.StageB2Blocked || !strings.Contains(run.BlockedReason.String, "duration ") {
			t.Fatalf("expected workspace duration limit to block, got stage=%q reason=%q", run.Stage, run.BlockedReason.String)
		}
	})
}

func TestIssueRelayGuardrailBlockedWebhook(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}

	t.Run("delivers JSON payload asynchronously with decision summary", func(t *testing.T) {
		received := make(chan relayBlockedWebhookPayload, 1)
		var contentType atomic.Value
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			contentType.Store(r.Header.Get("Content-Type"))
			body, _ := io.ReadAll(r.Body)
			var payload relayBlockedWebhookPayload
			if err := json.Unmarshal(body, &payload); err == nil {
				received <- payload
			}
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		t.Setenv(relayEnvProtectedPaths, "server/migrations/**")
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"webhook_url":"`+srv.URL+`"}}`)

		f := newRelayFixture(t)
		f.start(t, false, "go test ./...")
		_, run := advanceRelayToFullTestPass(t, f, map[string]any{
			"commit_sha": "wh123",
			"diff_stat":  "server/migrations/010.sql | 2 ++",
		})
		if run.Stage != issuerelay.StageB2Blocked {
			t.Fatalf("expected b2_blocked, got %q", run.Stage)
		}
		decisions := f.decisions(t, uuidToString(run.ID))
		if len(decisions) != 1 {
			t.Fatalf("decisions = %+v, want 1", decisions)
		}

		select {
		case got := <-received:
			if ct, _ := contentType.Load().(string); ct != "application/json" {
				t.Fatalf("Content-Type = %q, want application/json", ct)
			}
			issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
			if err != nil {
				t.Fatalf("load issue: %v", err)
			}
			wantIdentifier := service.IssueIdentifier(testHandler.getIssuePrefix(context.Background(), issue.WorkspaceID), issue.Number)
			if got.Event != "relay.blocked" {
				t.Fatalf("event = %q, want relay.blocked", got.Event)
			}
			if got.WorkspaceID != testWorkspaceID || got.IssueID != f.issueID || got.IssueIdentifier != wantIdentifier || got.IssueTitle != issue.Title {
				t.Fatalf("unexpected issue fields: %+v", got)
			}
			if got.RelayRunID != uuidToString(run.ID) || got.Stage != run.Stage || got.Round != run.Round {
				t.Fatalf("unexpected run fields: %+v", got)
			}
			if !strings.Contains(got.BlockedReason, "server/migrations/010.sql") {
				t.Fatalf("blocked_reason = %q", got.BlockedReason)
			}
			if got.Decision == nil || got.Decision.ID != uuidToString(decisions[0].ID) || got.Decision.Title != decisions[0].Title || got.Decision.Context == "" {
				t.Fatalf("unexpected decision payload: %+v", got.Decision)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for relay.blocked webhook")
		}
	})

	t.Run("slow and failing webhooks do not block notifyRelayBlocked", func(t *testing.T) {
		gate := make(chan struct{})
		done := make(chan struct{})
		var status atomic.Int32
		status.Store(http.StatusInternalServerError)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(done)
			<-gate
			w.WriteHeader(int(status.Load()))
		}))
		defer srv.Close()
		defer func() {
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Error("webhook goroutine did not exit after releasing gate")
			}
		}()

		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"webhook_url":"`+srv.URL+`"}}`)
		f := newRelayFixture(t)
		f.start(t, false, "")
		issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
		if err != nil {
			t.Fatalf("load issue: %v", err)
		}
		run := f.run(t)

		start := time.Now()
		testHandler.notifyRelayBlocked(context.Background(), issue, run, issuerelay.Plan{
			Stage:         issuerelay.StageB2Blocked,
			Round:         int(run.Round),
			BlockedReason: "slow webhook check",
			NewDecision: &issuerelay.DecisionPlan{
				Category: issuerelay.DecisionB2,
				Title:    "Slow webhook decision",
				Context:  "verifying non-blocking delivery",
			},
		}, "dispatch timeout")
		elapsed := time.Since(start)
		close(gate)
		if elapsed > 200*time.Millisecond {
			t.Fatalf("notifyRelayBlocked blocked for %v while webhook waited on gate", elapsed)
		}
	})

	t.Run("invalid stored webhook_url is skipped", func(t *testing.T) {
		var called atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			called.Store(true)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		// Directly persist a non-local http URL bypassing UpdateWorkspace.
		setTestWorkspaceSettingsForTest(t, `{"relay_guardrails":{"webhook_url":"http://example.com/hook"}}`)
		f := newRelayFixture(t)
		f.start(t, false, "")
		issue, err := testHandler.Queries.GetIssue(context.Background(), parseUUID(f.issueID))
		if err != nil {
			t.Fatalf("load issue: %v", err)
		}
		testHandler.notifyRelayBlocked(context.Background(), issue, f.run(t), issuerelay.Plan{
			Stage:         issuerelay.StageB2Blocked,
			Round:         1,
			BlockedReason: "invalid webhook test",
		}, "")
		if called.Load() {
			t.Fatal("unexpected call to test server for invalid stored URL")
		}
	})
}

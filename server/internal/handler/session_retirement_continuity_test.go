package handler

import (
	"context"
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func claimSessionContinuityTask(t *testing.T, runtimeID, daemonID string) *AgentTaskResponse {
	t.Helper()
	var response struct {
		Task *AgentTaskResponse `json:"task"`
	}
	claimForRuntimeExpecting(t, testHandler, runtimeID, daemonID, http.StatusOK).JSON(&response)
	if response.Task == nil {
		t.Fatal("expected a claimed task")
	}
	return response.Task
}

func queueSessionContinuityTask(t *testing.T, agentID, runtimeID, issueID, chatSessionID string) {
	t.Helper()
	cols := testutil.Cols{"runtime_id": runtimeID, "priority": 1000}
	if issueID != "" {
		cols["issue_id"] = issueID
	}
	if chatSessionID != "" {
		cols["chat_session_id"] = chatSessionID
	}
	dbfx.Task(t, agentID, cols)
}

// TestGetLastTaskSession_RetirementContinuityGap covers the Issue claim side:
// a session retired by a model/runtime change or cancel-ack must disclose the
// gap when no newer healthy session outlived the retirement, while a brand-new
// issue or a triage-only retirement must stay silent.
func TestGetLastTaskSession_RetirementContinuityGap(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("retired issue discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "retired issue gap", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"issue_id":           issueID,
			"status":             "completed",
			"session_id":         "ses-old-model",
			"retired_session_id": "ses-old-model",
			"started_at":         testutil.Raw("now() - interval '4 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("retired issue resumed the old session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("retired issue claim must disclose the continuity gap")
		}
	})

	t.Run("brand new issue does not disclose gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "brand new issue", testutil.Cols{"status": "in_progress"})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" || claimed.PriorSessionResumeUnavailable {
			t.Fatalf("brand-new issue claimed with gap: prior=%q unavailable=%v", claimed.PriorSessionID, claimed.PriorSessionResumeUnavailable)
		}
	})

	t.Run("newer healthy issue session clears gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "newer healthy issue", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"issue_id":           issueID,
			"status":             "completed",
			"session_id":         "ses-retired-old",
			"retired_session_id": "ses-retired-old",
			"started_at":         testutil.Raw("now() - interval '6 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":   runtimeID,
			"issue_id":     issueID,
			"status":       "completed",
			"session_id":   "ses-new-healthy",
			"started_at":   testutil.Raw("now() - interval '2 minutes'"),
			"completed_at": testutil.Raw("now() - interval '1 minute'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-new-healthy" {
			t.Fatalf("claim resumed %q, want ses-new-healthy", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a healthy session newer than the retirement must clear the gap")
		}
	})

	t.Run("retirement ledger with older healthy session discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "ledger retirement issue", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":   runtimeID,
			"issue_id":     issueID,
			"status":       "completed",
			"session_id":   "ses-healthy-older",
			"started_at":   testutil.Raw("now() - interval '6 minutes'"),
			"completed_at": testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":   runtimeID,
			"issue_id":     issueID,
			"status":       "completed",
			"context":      testutil.Raw(`'{"retired_session_ids":["ses-ledger-old"]}'::jsonb`),
			"started_at":   testutil.Raw("now() - interval '4 minutes'"),
			"completed_at": testutil.Raw("now() - interval '3 minutes'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-healthy-older" {
			t.Fatalf("claim resumed %q, want the older healthy fallback", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("older healthy fallback must still disclose the newer ledger retirement")
		}
	})

	t.Run("triage retirement does not disclose gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "triage retirement issue", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"issue_id":           issueID,
			"status":             "completed",
			"session_id":         "ses-triage",
			"retired_session_id": "ses-triage",
			"context":            testutil.Raw(`'{"type":"triage"}'::jsonb`),
			"started_at":         testutil.Raw("now() - interval '4 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("triage retirement must never trigger an execution continuity notice")
		}
	})
}

// TestUpdateAgentModelRetiredChatContinuityGap covers the Direct Chat claim
// side of the same rule, including a brand-new chat and a healthy session that
// outlived the retirement.
func TestUpdateAgentModelRetiredChatContinuityGap(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("brand new chat does not disclose gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{"title": "brand new chat"})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" || claimed.PriorSessionResumeUnavailable {
			t.Fatalf("brand-new chat claimed with gap: prior=%q unavailable=%v", claimed.PriorSessionID, claimed.PriorSessionResumeUnavailable)
		}
	})

	t.Run("cleared pointer with retired history discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":    "cleared retired chat",
			"work_dir": "/tmp/cleared-retired-chat",
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"session_id":         "ses-old-model",
			"retired_session_id": "ses-old-model",
			"work_dir":           "/tmp/cleared-retired-chat",
			"started_at":         testutil.Raw("now() - interval '4 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '3 minutes'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("chat resumed retired history: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("chat claim starting after retirement must disclose the continuity gap")
		}
	})

	t.Run("newer healthy fallback clears gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":    "healthy fallback chat",
			"work_dir": "/tmp/healthy-fallback-chat",
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"session_id":         "ses-retired-old",
			"retired_session_id": "ses-retired-old",
			"started_at":         testutil.Raw("now() - interval '6 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "completed",
			"session_id":      "ses-new-healthy",
			"started_at":      testutil.Raw("now() - interval '2 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '1 minute'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-new-healthy" {
			t.Fatalf("chat fallback resumed %q, want ses-new-healthy", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a healthy chat session newer than the retirement must clear the gap")
		}
	})

	t.Run("newer healthy pointer clears gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "healthy pointer chat",
			"session_id": "ses-new-healthy",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/healthy-pointer-chat",
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"session_id":         "ses-retired-old",
			"retired_session_id": "ses-retired-old",
			"started_at":         testutil.Raw("now() - interval '6 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "completed",
			"session_id":      "ses-new-healthy",
			"started_at":      testutil.Raw("now() - interval '2 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '1 minute'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-new-healthy" {
			t.Fatalf("chat pointer resumed %q, want ses-new-healthy", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a healthy chat pointer newer than the retirement must clear the gap")
		}
	})

	t.Run("retirement ledger discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{"title": "ledger retirement chat"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "completed",
			"context":         testutil.Raw(`'{"retired_session_ids":["ses-ledger-old"]}'::jsonb`),
			"started_at":      testutil.Raw("now() - interval '4 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '3 minutes'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("chat claim must disclose a retirement recorded in the context ledger")
		}
	})
}

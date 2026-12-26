package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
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

	t.Run("old runtime late healthy session does not clear gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		otherRuntimeID := createRuntimeGuardRuntime(t, ctx, "kimi")
		issueID := dbfx.Issue(t, "old runtime late healthy issue", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"issue_id":           issueID,
			"status":             "completed",
			"session_id":         "ses-retired-model",
			"retired_session_id": "ses-retired-model",
			"started_at":         testutil.Raw("now() - interval '6 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":   otherRuntimeID,
			"issue_id":     issueID,
			"status":       "completed",
			"session_id":   "ses-old-runtime-newer",
			"started_at":   testutil.Raw("now() - interval '2 minutes'"),
			"completed_at": testutil.Raw("now() - interval '1 minute'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("claim resumed session from another runtime: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a late session on another runtime must not clear the retirement gap")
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

	t.Run("old runtime late healthy session does not clear gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		otherRuntimeID := createRuntimeGuardRuntime(t, ctx, "kimi")
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{"title": "old runtime late healthy chat"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":         runtimeID,
			"chat_session_id":    chatSessionID,
			"status":             "completed",
			"session_id":         "ses-retired-model",
			"retired_session_id": "ses-retired-model",
			"started_at":         testutil.Raw("now() - interval '6 minutes'"),
			"completed_at":       testutil.Raw("now() - interval '5 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      otherRuntimeID,
			"chat_session_id": chatSessionID,
			"status":          "completed",
			"session_id":      "ses-old-runtime-newer",
			"started_at":      testutil.Raw("now() - interval '2 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '1 minute'"),
		})
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("chat claim resumed session from another runtime: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a late chat session on another runtime must not clear the retirement gap")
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

// Manual Continue selects one exact source run. When that run recorded a
// retirement (scalar marker or context ledger) and its session pointer was
// cleared, the cold start must disclose the gap without borrowing another
// run's healthy session. An explicitly fresh rerun stays silent.
func TestGetLastTaskSession_ManualContinueRetirementGap(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	claimManualContinue := func(t *testing.T, agentID, runtimeID, daemonID, issueID string, sourceCols testutil.Cols, fresh bool) *AgentTaskResponse {
		t.Helper()
		sourceCols["agent_id"] = agentID
		sourceCols["runtime_id"] = runtimeID
		sourceCols["issue_id"] = issueID
		if _, ok := sourceCols["status"]; !ok {
			sourceCols["status"] = "failed"
		}
		if _, ok := sourceCols["failure_reason"]; !ok {
			sourceCols["failure_reason"] = "timeout"
		}
		sourceID := dbfx.Task(t, agentID, sourceCols)
		childCols := testutil.Cols{
			"runtime_id":          runtimeID,
			"issue_id":            issueID,
			"priority":            1000,
			"rerun_of_task_id":    sourceID,
			"force_fresh_session": true,
		}
		if fresh {
			childCols["context"] = testutil.Raw(`'{"fresh_rerun":true}'::jsonb`)
		}
		dbfx.Task(t, agentID, childCols)
		return claimSessionContinuityTask(t, runtimeID, daemonID)
	}

	t.Run("ledger retirement with cleared session discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue ledger issue", testutil.Cols{"status": "in_progress"})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":   runtimeID,
			"issue_id":     issueID,
			"status":       "completed",
			"session_id":   "ses-other-healthy",
			"started_at":   testutil.Raw("now() - interval '2 minutes'"),
			"completed_at": testutil.Raw("now() - interval '1 minute'"),
		})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"work_dir":           "/tmp/manual-continue-ledger",
			"retired_session_id": "ses-source-first",
			"context":            testutil.Raw(`'{"retired_session_ids":["ses-source-second"]}'::jsonb`),
		}, false)
		if claimed.PriorSessionID != "" {
			t.Fatalf("manual Continue borrowed a session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if claimed.PriorWorkDir != "/tmp/manual-continue-ledger" {
			t.Fatalf("manual Continue PriorWorkDir=%q, want source workdir", claimed.PriorWorkDir)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("manual Continue of a retired source must disclose the continuity gap")
		}
	})

	t.Run("scalar retirement with cleared session discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue scalar issue", testutil.Cols{"status": "in_progress"})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"retired_session_id": "ses-source-retired",
		}, false)
		if claimed.PriorSessionID != "" {
			t.Fatalf("manual Continue resumed cleared session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("manual Continue of a scalar-retired source must disclose the continuity gap")
		}
	})

	t.Run("explicit fresh rerun stays silent", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue fresh issue", testutil.Cols{"status": "in_progress"})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"work_dir":           "/tmp/manual-continue-fresh",
			"retired_session_id": "ses-source-first",
			"context":            testutil.Raw(`'{"retired_session_ids":["ses-source-second"]}'::jsonb`),
		}, true)
		if claimed.PriorSessionID != "" || claimed.PriorWorkDir != "" {
			t.Fatalf("fresh rerun inherited source pointers: session=%q workdir=%q", claimed.PriorSessionID, claimed.PriorWorkDir)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("an explicitly fresh rerun must not emit a continuity notice")
		}
	})

	t.Run("newer source session still resumes past older retirement marker", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue healthy issue", testutil.Cols{"status": "in_progress"})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"session_id":         "ses-new-model",
			"retired_session_id": "ses-old-model",
		}, false)
		if claimed.PriorSessionID != "ses-new-model" {
			t.Fatalf("manual Continue resumed %q, want ses-new-model", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a resumable source session must not be reported as retired")
		}
	})

	t.Run("legacy retry child inherited ledger does not disclose gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue retry ledger issue", testutil.Cols{"status": "in_progress"})
		ancestorID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "timeout",
			"context":        testutil.Raw(`'{"retired_session_ids":["ses-inherited-old"]}'::jsonb`),
		})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"retry_of_task_id": ancestorID,
			"work_dir":         "/tmp/manual-continue-retry-ledger",
			"context":          testutil.Raw(`'{"retired_session_ids":["ses-inherited-old"]}'::jsonb`),
		}, false)
		if claimed.PriorSessionID != "" {
			t.Fatalf("manual Continue resumed inherited session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if claimed.PriorWorkDir != "/tmp/manual-continue-retry-ledger" {
			t.Fatalf("manual Continue PriorWorkDir=%q, want source workdir", claimed.PriorWorkDir)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("an inherited ledger on a retry child must not disclose a continuity gap")
		}
	})

	t.Run("retry child scalar retirement still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue retry scalar issue", testutil.Cols{"status": "in_progress"})
		ancestorID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "timeout",
		})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"retry_of_task_id":   ancestorID,
			"retired_session_id": "ses-retry-retired",
		}, false)
		if claimed.PriorSessionID != "" {
			t.Fatalf("manual Continue resumed retired session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a retry child's genuine scalar retirement must disclose the continuity gap")
		}
	})

	t.Run("non-retry ledger with cleared session still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "manual continue ledger only issue", testutil.Cols{"status": "in_progress"})
		claimed := claimManualContinue(t, agentID, runtimeID, daemonID, issueID, testutil.Cols{
			"context": testutil.Raw(`'{"retired_session_ids":["ses-source-ledger-only"]}'::jsonb`),
		}, false)
		if claimed.PriorSessionID != "" {
			t.Fatalf("manual Continue resumed cleared session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a real source retirement ledger must still disclose the continuity gap")
		}
	})
}

func TestGetLastTaskSession_AutoRetryFreshSessionContinuityGap(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("relay round 9 retry without session history stays silent", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "round 9 no history issue", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":          runtimeID,
			"issue_id":            issueID,
			"status":              "failed",
			"failure_reason":      "timeout",
			"completed_at":        testutil.Raw("now()"),
			"force_fresh_session": true,
			"handoff_note":        "Relay round 9/10 — Review\nno session was ever created",
			"work_dir":            "/tmp/round9-no-session",
			"attempt":             1,
			"max_attempts":        2,
		})
		dbfx.Insert(t, "issue_relay_run", testutil.Cols{
			"id":                 uuid.NewString(),
			"workspace_id":       testWorkspaceID,
			"issue_id":           issueID,
			"coder_agent_id":     agentID,
			"reviewer_agent_id":  agentID,
			"stage":              "reviewing",
			"round":              9,
			"created_by_user_id": testUserID,
			"active_task_id":     parentID,
		})
		child := createContinuityRetryTask(t, parentID)
		if !child.ForceFreshSession || !child.HandoffNote.Valid {
			t.Fatalf("round 9 retry lost relay fresh context: %+v", child)
		}
		claimed := claimTaskForRuntimeGuardWithCapabilities(t, runtimeID, daemonID, protocol.DaemonCapabilityCheckoutKeepsWorkV1)
		if claimed.PriorSessionID != "" {
			t.Fatalf("retry without history resumed session %q", claimed.PriorSessionID)
		}
		if claimed.PriorWorkDir != "/tmp/round9-no-session" {
			t.Fatalf("PriorWorkDir = %q, want parent workdir", claimed.PriorWorkDir)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a fresh retry of a parent with no session history must not disclose a continuity gap")
		}
	})

	t.Run("parent session history still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "retry parent session history", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "codex_semantic_inactivity",
			"completed_at":   testutil.Raw("now()"),
			"session_id":     "ses-poisoned",
			"work_dir":       "/tmp/retry-parent-session",
			"attempt":        1,
			"max_attempts":   2,
		})
		createContinuityRetryTask(t, parentID)
		claimed := claimTaskForRuntimeGuardWithCapabilities(t, runtimeID, daemonID, protocol.DaemonCapabilityCheckoutKeepsWorkV1)
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a fresh retry that drops the failed parent's session must disclose the gap")
		}
	})

	t.Run("parent retirement ledger still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "retry parent retirement ledger", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "codex_semantic_inactivity",
			"completed_at":   testutil.Raw("now()"),
			"context":        testutil.Raw(`'{"retired_session_ids":["ses-retired-parent"]}'::jsonb`),
			"work_dir":       "/tmp/retry-parent-ledger",
			"attempt":        1,
			"max_attempts":   2,
		})
		createContinuityRetryTask(t, parentID)
		claimed := claimTaskForRuntimeGuardWithCapabilities(t, runtimeID, daemonID, protocol.DaemonCapabilityCheckoutKeepsWorkV1)
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a fresh retry that drops the failed parent's retired ledger must disclose the gap")
		}
	})
}

func TestUpdateAgentModel_ChatAutoRetryFreshSessionWithoutHistoryStaysSilent(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
	chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{"title": "chat retry no history"})
	parentID := dbfx.Task(t, agentID, testutil.Cols{
		"runtime_id":      runtimeID,
		"chat_session_id": chatSessionID,
		"status":          "failed",
		"failure_reason":  "codex_semantic_inactivity",
		"completed_at":    testutil.Raw("now()"),
		"work_dir":        "/tmp/chat-retry-no-history",
		"attempt":         1,
		"max_attempts":    2,
	})
	createContinuityRetryTask(t, parentID)

	claimed := claimTaskForRuntimeGuardWithCapabilities(t, runtimeID, daemonID, protocol.DaemonCapabilityCheckoutKeepsWorkV1)
	if claimed.PriorSessionID != "" {
		t.Fatalf("chat retry without history resumed session %q", claimed.PriorSessionID)
	}
	if claimed.PriorWorkDir != "/tmp/chat-retry-no-history" {
		t.Fatalf("chat retry PriorWorkDir = %q, want parent workdir", claimed.PriorWorkDir)
	}
	if claimed.PriorSessionResumeUnavailable {
		t.Fatal("a fresh chat retry without session history must not disclose a continuity gap")
	}
}

func createContinuityRetryTask(t *testing.T, parentID string) db.AgentTaskQueue {
	t.Helper()
	child, err := testHandler.Queries.CreateRetryTask(context.Background(), db.CreateRetryTaskParams{ID: parseUUID(parentID)})
	if err != nil {
		t.Fatalf("CreateRetryTask: %v", err)
	}
	dbfx.Cleanup(t, `DELETE FROM agent_task_queue WHERE id = $1`, uuidToString(child.ID))
	return child
}

func assertRetryChildDroppedInheritedLedger(t *testing.T, child db.AgentTaskQueue) {
	t.Helper()
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(child.Context, &payload); err != nil {
		t.Fatalf("decode retry child context: %v (%s)", err, child.Context)
	}
	if _, ok := payload["retired_session_ids"]; ok {
		t.Fatalf("retry child inherited parent's retirement ledger: %s", child.Context)
	}
	if string(payload["handoff_marker"]) != `"keep-context"` {
		t.Fatalf("retry child lost unrelated context: %s", child.Context)
	}
}

func TestGetLastTaskSession_RetryChildInheritedRetirementLedger(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("issue retry keeps healthy replacement without gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "retry inherited ledger issue", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "timeout",
			"session_id":     "ses-healthy-replacement",
			"work_dir":       "/tmp/retry-inherited-ledger",
			"context":        testutil.Raw(`'{"retired_session_ids":["ses-old-retired"],"handoff_marker":"keep-context"}'::jsonb`),
			"started_at":     testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":   testutil.Raw("now() - interval '2 minutes'"),
		})
		child := createContinuityRetryTask(t, parentID)
		assertRetryChildDroppedInheritedLedger(t, child)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-healthy-replacement" {
			t.Fatalf("retry child resumed %q, want ses-healthy-replacement", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("an inherited retirement ledger must not hide the newer healthy session")
		}
	})

	t.Run("issue child genuine retirement still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "retry genuine retirement issue", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "timeout",
			"session_id":     "ses-healthy-replacement",
			"context":        testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
			"started_at":     testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":   testutil.Raw("now() - interval '2 minutes'"),
		})
		child := createContinuityRetryTask(t, parentID)
		dbfx.Exec(t, `
			UPDATE agent_task_queue
			SET status = 'failed', completed_at = now(), failure_reason = 'timeout',
				retired_session_id = 'ses-healthy-replacement', session_id = NULL
			WHERE id = $1
		`, uuidToString(child.ID))
		queueSessionContinuityTask(t, agentID, runtimeID, issueID, "")
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("claim resumed a genuinely retired session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a genuine retirement on the retry child must still disclose the gap")
		}
	})

	t.Run("legacy retry child inherited ledger does not count as retirement", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		issueID := dbfx.Issue(t, "legacy inherited ledger issue", testutil.Cols{"status": "in_progress"})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":     runtimeID,
			"issue_id":       issueID,
			"status":         "failed",
			"failure_reason": "timeout",
			"session_id":     "ses-healthy-replacement",
			"context":        testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
			"started_at":     testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":   testutil.Raw("now() - interval '2 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":       runtimeID,
			"issue_id":         issueID,
			"priority":         1000,
			"retry_of_task_id": parentID,
			"session_id":       "ses-healthy-replacement",
			"context":          testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
		})
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-healthy-replacement" {
			t.Fatalf("legacy retry child resumed %q, want ses-healthy-replacement", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a legacy retry child's inherited ledger must not count as a fresh retirement")
		}
	})
}

func TestUpdateAgentModelRetryChildInheritedRetirementLedger(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	ctx := context.Background()

	t.Run("chat retry keeps healthy pointer without gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "retry inherited ledger chat",
			"session_id": "ses-healthy-replacement",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/chat-retry-inherited",
		})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "failed",
			"failure_reason":  "timeout",
			"session_id":      "ses-healthy-replacement",
			"work_dir":        "/tmp/chat-retry-inherited",
			"context":         testutil.Raw(`'{"retired_session_ids":["ses-old-retired"],"handoff_marker":"keep-context"}'::jsonb`),
			"started_at":      testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '2 minutes'"),
		})
		child := createContinuityRetryTask(t, parentID)
		assertRetryChildDroppedInheritedLedger(t, child)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-healthy-replacement" {
			t.Fatalf("chat retry claim resumed %q, want ses-healthy-replacement", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("an inherited chat retirement ledger must not hide the newer healthy pointer")
		}
	})

	t.Run("chat child genuine retirement still discloses gap", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "retry genuine retirement chat",
			"session_id": "ses-healthy-replacement",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/chat-retry-genuine",
		})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "failed",
			"failure_reason":  "timeout",
			"session_id":      "ses-healthy-replacement",
			"work_dir":        "/tmp/chat-retry-genuine",
			"context":         testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
			"started_at":      testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '2 minutes'"),
		})
		child := createContinuityRetryTask(t, parentID)
		dbfx.Exec(t, `
			UPDATE agent_task_queue
			SET status = 'failed', completed_at = now(), failure_reason = 'timeout',
				retired_session_id = 'ses-healthy-replacement', session_id = NULL
			WHERE id = $1
		`, uuidToString(child.ID))
		queueSessionContinuityTask(t, agentID, runtimeID, "", chatSessionID)
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "" {
			t.Fatalf("chat claim resumed a genuinely retired session: PriorSessionID=%q", claimed.PriorSessionID)
		}
		if !claimed.PriorSessionResumeUnavailable {
			t.Fatal("a genuine retirement on the chat retry child must still disclose the gap")
		}
	})

	t.Run("legacy chat retry child inherited ledger does not count as retirement", func(t *testing.T) {
		agentID, runtimeID, daemonID := createRuntimeGuardAgent(t, ctx)
		chatSessionID := dbfx.ChatSession(t, agentID, testutil.Cols{
			"title":      "legacy inherited ledger chat",
			"session_id": "ses-healthy-replacement",
			"runtime_id": runtimeID,
			"work_dir":   "/tmp/legacy-chat-inherited",
		})
		parentID := dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":      runtimeID,
			"chat_session_id": chatSessionID,
			"status":          "failed",
			"failure_reason":  "timeout",
			"session_id":      "ses-healthy-replacement",
			"work_dir":        "/tmp/legacy-chat-inherited",
			"context":         testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
			"started_at":      testutil.Raw("now() - interval '3 minutes'"),
			"completed_at":    testutil.Raw("now() - interval '2 minutes'"),
		})
		dbfx.Task(t, agentID, testutil.Cols{
			"runtime_id":       runtimeID,
			"chat_session_id":  chatSessionID,
			"priority":         1000,
			"retry_of_task_id": parentID,
			"session_id":       "ses-healthy-replacement",
			"context":          testutil.Raw(`'{"retired_session_ids":["ses-old-retired"]}'::jsonb`),
		})
		claimed := claimSessionContinuityTask(t, runtimeID, daemonID)
		if claimed.PriorSessionID != "ses-healthy-replacement" {
			t.Fatalf("legacy chat retry child resumed %q, want ses-healthy-replacement", claimed.PriorSessionID)
		}
		if claimed.PriorSessionResumeUnavailable {
			t.Fatal("a legacy chat retry child's inherited ledger must not count as a fresh retirement")
		}
	})
}

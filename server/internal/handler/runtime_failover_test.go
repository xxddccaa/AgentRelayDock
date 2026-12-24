package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func getWorkspaceRuntimeFailoverAdvisory(t *testing.T, userID, workspaceID string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+workspaceID+"/runtimes/failover-advisory", nil), userID)
	req = withURLParam(req, "id", workspaceID)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRuntimeFailoverAdvisory(w, req)
	return w
}

func decodeRuntimeFailoverAdvisory(t *testing.T, w *httptest.ResponseRecorder) RuntimeFailoverAdvisoryResponse {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("get runtime failover advisory: %d %s", w.Code, w.Body.String())
	}
	var resp RuntimeFailoverAdvisoryResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode runtime failover advisory: %v", err)
	}
	return resp
}

func TestGetWorkspaceRuntimeFailoverAdvisory_RejectsNonMember(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := dbfx.User(t, "Outsider", "failover-outsider-"+uuid.NewString()[:8]+"@test.local")

	w := getWorkspaceRuntimeFailoverAdvisory(t, outsider, f.workspaceID)
	if w.Code != http.StatusForbidden && w.Code != http.StatusNotFound {
		t.Fatalf("expected 403 or 404 for non-member, got %d %s", w.Code, w.Body.String())
	}
}

func TestGetWorkspaceRuntimeFailoverAdvisory_VisibilityAndConsecutiveFailures(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()

	ownerUser := dbfx.User(t, "Owner", "failover-owner-"+uuid.NewString()[:8]+"@test.local")
	memberUser := dbfx.User(t, "Member", "failover-member-"+uuid.NewString()[:8]+"@test.local")
	adminUser := dbfx.User(t, "Admin", "failover-admin-"+uuid.NewString()[:8]+"@test.local")

	dbfx.Member(t, f.workspaceID, ownerUser, "member")
	dbfx.Member(t, f.workspaceID, memberUser, "member")
	dbfx.Member(t, f.workspaceID, adminUser, "admin")

	// Hide fixture's default runtime from unrelated members.
	dbfx.Exec(t, `UPDATE agent_runtime SET owner_id = $2, visibility = 'private', status = 'online', provider = 'claude' WHERE id = $1`, f.runtimeID, ownerUser)

	// Other member's private offline runtime (must NEVER leak to memberUser or adminUser).
	privateOfflineRT := dbfx.Runtime(t, "Owner Private Offline", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "claude",
		"status":       "offline",
		"visibility":   "private",
		"last_seen_at": now.Add(-10 * time.Minute),
	})

	// Shared public backup runtimes.
	publicOfflineRT := dbfx.Runtime(t, "Public Claude Offline", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "claude",
		"status":       "offline",
		"visibility":   "public",
		"last_seen_at": now.Add(-15 * time.Minute),
	})
	publicBackupSame := dbfx.Runtime(t, "Public Claude Backup", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "claude",
		"status":       "online",
		"visibility":   "public",
		"last_seen_at": now,
	})
	publicBackupOther := dbfx.Runtime(t, "Public Codex Backup", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "codex",
		"status":       "online",
		"visibility":   "public",
		"last_seen_at": now,
	})
	publicFlakyRT := dbfx.Runtime(t, "Public Codex Flaky", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "codex",
		"status":       "online",
		"visibility":   "public",
		"last_seen_at": now,
	})
	publicRecoveredRT := dbfx.Runtime(t, "Public Claude Recovered", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
		"provider":     "claude",
		"status":       "online",
		"visibility":   "public",
		"last_seen_at": now,
	})

	// Agents and issues for task history.
	issue := dbfx.Issue(t, "failover task history", testutil.Cols{
		"workspace_id": f.workspaceID,
		"status":       "in_progress",
	})
	flakyAgent := dbfx.Agent(t, "Flaky Agent", publicFlakyRT, testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
	})
	recoveredAgent := dbfx.Agent(t, "Recovered Agent", publicRecoveredRT, testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     ownerUser,
	})

	// publicFlakyRT: oldest completed, then 3 consecutive failed (with a cancelled in between which must not break the streak).
	dbfx.Task(t, flakyAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicFlakyRT,
		"status":       "completed",
		"completed_at": now.Add(-60 * time.Minute),
		"created_at":   now.Add(-61 * time.Minute),
	})
	dbfx.Task(t, flakyAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicFlakyRT,
		"status":       "failed",
		"completed_at": now.Add(-50 * time.Minute),
		"created_at":   now.Add(-51 * time.Minute),
	})
	dbfx.Task(t, flakyAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicFlakyRT,
		"status":       "cancelled",
		"completed_at": now.Add(-40 * time.Minute),
		"created_at":   now.Add(-41 * time.Minute),
	})
	dbfx.Task(t, flakyAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicFlakyRT,
		"status":       "failed",
		"completed_at": now.Add(-30 * time.Minute),
		"created_at":   now.Add(-31 * time.Minute),
	})
	dbfx.Task(t, flakyAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicFlakyRT,
		"status":       "failed",
		"completed_at": now.Add(-20 * time.Minute),
		"created_at":   now.Add(-21 * time.Minute),
	})

	// publicRecoveredRT: 3 failed followed by 1 newer completed -> streak broken (0 consecutive failures).
	for i := 3; i >= 1; i-- {
		dbfx.Task(t, recoveredAgent, testutil.Cols{
			"issue_id":     issue,
			"runtime_id":   publicRecoveredRT,
			"status":       "failed",
			"completed_at": now.Add(-time.Duration(i*10) * time.Minute),
			"created_at":   now.Add(-time.Duration(i*10+1) * time.Minute),
		})
	}
	dbfx.Task(t, recoveredAgent, testutil.Cols{
		"issue_id":     issue,
		"runtime_id":   publicRecoveredRT,
		"status":       "completed",
		"completed_at": now.Add(-2 * time.Minute),
		"created_at":   now.Add(-3 * time.Minute),
	})

	// Plain member sees only public runtimes (never privateOfflineRT or f.runtimeID).
	memberResp := decodeRuntimeFailoverAdvisory(t, getWorkspaceRuntimeFailoverAdvisory(t, memberUser, f.workspaceID))
	if memberResp.TotalRuntimes != 5 {
		t.Fatalf("expected 5 visible public runtimes for member, got %d: %+v", memberResp.TotalRuntimes, memberResp)
	}
	if memberResp.AffectedRuntimes != 2 {
		t.Fatalf("expected 2 advisories for member (offline + flaky), got %d: %+v", memberResp.AffectedRuntimes, memberResp.Advisories)
	}
	for _, adv := range memberResp.Advisories {
		if adv.RuntimeID == privateOfflineRT || adv.RuntimeID == f.runtimeID {
			t.Fatalf("private runtime %s leaked to member: %+v", adv.RuntimeID, adv)
		}
		for _, cand := range adv.Candidates {
			if cand.ID == privateOfflineRT || cand.ID == f.runtimeID {
				t.Fatalf("private candidate %s leaked to member: %+v", cand.ID, cand)
			}
		}
	}

	// Verify offline advisory recommends same-provider publicBackupSame before Codex.
	offAdv := memberResp.Advisories[0]
	if offAdv.RuntimeID != publicOfflineRT || offAdv.Reason != service.RuntimeFailoverReasonOffline {
		t.Fatalf("unexpected offline advisory: %+v", offAdv)
	}
	if offAdv.Recommended == nil || offAdv.Recommended.ID != publicBackupSame || !offAdv.Recommended.SameProvider {
		t.Fatalf("expected same-provider backup %s, got %+v", publicBackupSame, offAdv.Recommended)
	}

	// Verify consecutive failure advisory recommends same-provider Codex backup.
	flakyAdv := memberResp.Advisories[1]
	if flakyAdv.RuntimeID != publicFlakyRT || flakyAdv.Reason != service.RuntimeFailoverReasonConsecutiveFailures {
		t.Fatalf("unexpected flaky advisory: %+v", flakyAdv)
	}
	if flakyAdv.ConsecutiveFailures != 3 {
		t.Fatalf("expected 3 consecutive failures, got %d", flakyAdv.ConsecutiveFailures)
	}
	if flakyAdv.Recommended == nil || flakyAdv.Recommended.ID != publicBackupOther || !flakyAdv.Recommended.SameProvider {
		t.Fatalf("expected same-provider codex backup %s, got %+v", publicBackupOther, flakyAdv.Recommended)
	}

	// Admin also must not see another member's private runtime in failover advisories.
	adminResp := decodeRuntimeFailoverAdvisory(t, getWorkspaceRuntimeFailoverAdvisory(t, adminUser, f.workspaceID))
	for _, adv := range adminResp.Advisories {
		if adv.RuntimeID == privateOfflineRT || adv.RuntimeID == f.runtimeID {
			t.Fatalf("private runtime %s leaked to admin: %+v", adv.RuntimeID, adv)
		}
		for _, cand := range adv.Candidates {
			if cand.ID == privateOfflineRT || cand.ID == f.runtimeID {
				t.Fatalf("private candidate %s leaked to admin: %+v", cand.ID, cand)
			}
		}
	}

	// Owner DOES see their own private offline runtime.
	ownerResp := decodeRuntimeFailoverAdvisory(t, getWorkspaceRuntimeFailoverAdvisory(t, ownerUser, f.workspaceID))
	if ownerResp.TotalRuntimes != 7 {
		t.Fatalf("expected 7 visible runtimes for owner, got %d", ownerResp.TotalRuntimes)
	}
	foundPrivate := false
	for _, adv := range ownerResp.Advisories {
		if adv.RuntimeID == privateOfflineRT {
			foundPrivate = true
			break
		}
	}
	if !foundPrivate {
		t.Fatalf("expected owner to see advisory for own private offline runtime %s", privateOfflineRT)
	}
}

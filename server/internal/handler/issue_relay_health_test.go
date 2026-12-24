package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func getWorkspaceRelayHealth(t *testing.T, userID, workspaceID string) *httptest.ResponseRecorder {
	t.Helper()
	req := asUser(newRequest(http.MethodGet, "/api/workspaces/"+workspaceID+"/relays/health", nil), userID)
	req = withURLParam(req, "id", workspaceID)
	w := httptest.NewRecorder()
	testHandler.GetWorkspaceRelayHealth(w, req)
	return w
}

func decodeWorkspaceRelayHealth(t *testing.T, w *httptest.ResponseRecorder) WorkspaceRelayHealthResponse {
	t.Helper()
	if w.Code != http.StatusOK {
		t.Fatalf("get workspace relay health: %d %s", w.Code, w.Body.String())
	}
	var resp WorkspaceRelayHealthResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode workspace relay health: %v", err)
	}
	return resp
}

func TestWorkspaceRelayHealthReportsRuntimesLocksAndAlerts(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	rawPath := "/Users/alice/Developer/dock-hardening"

	onlineRT := f.runtimeID
	dbfx.Exec(t, `
		UPDATE agent_runtime
		SET daemon_id = $2,
		    owner_id = $3,
		    status = 'online',
		    visibility = 'public',
		    provider = 'claude',
		    metadata = jsonb_build_object('cli_version', '0.5.3'),
		    last_seen_at = $4
		WHERE id = $1`, onlineRT, daemonID, testUserID, now)

	offlineRT := dbfx.Runtime(t, "offline-codex", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     testUserID,
		"daemon_id":    daemonID,
		"provider":     "codex",
		"status":       "offline",
		"visibility":   "public",
		"metadata":     testutil.Raw(`'{"cli_version":"0.4.9"}'::jsonb`),
	})

	project := dbfx.Project(t, "Dock Hardening", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})
	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     rawPath,
		DaemonID:      daemonID,
		Label:         "",
		ExecutionMode: "in_place",
	})
	dbfx.Insert(t, "project_resource", testutil.Cols{
		"id":            uuid.NewString(),
		"project_id":    project,
		"workspace_id":  f.workspaceID,
		"resource_type": "local_directory",
		"resource_ref":  string(refBytes),
		"position":      0,
		"created_by":    testUserID,
	})

	holderIssue := dbfx.Issue(t, "holder issue", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	waiterIssue := dbfx.Issue(t, "waiter issue", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	orphanIssue := dbfx.Issue(t, "orphan issue", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	b2Issue := dbfx.Issue(t, "b2 issue", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})

	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": onlineRT,
		"issue_id":   holderIssue,
		"status":     "running",
		"work_dir":   rawPath,
		"started_at": now.Add(-2 * time.Minute),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": onlineRT,
		"issue_id":   waiterIssue,
		"status":     "waiting_local_directory",
		"work_dir":   rawPath,
		"wait_reason": rawPath + " (holder: task-1)",
	})

	// Orphaned working relay past the grace window (no active task bound).
	staleTime := now.Add(-5 * time.Minute)
	orphanRun := insertMetricRelayRun(t, f, orphanIssue, issuerelay.StageCoding, 1, 8)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = $2 WHERE id = $1`, orphanRun, staleTime)

	// Working relay with a pending B2 decision must NOT count as orphaned,
	// only as a pending B2 decision.
	b2Run := insertMetricRelayRun(t, f, b2Issue, issuerelay.StageB2Blocked, 2, 8)
	insertWorkspaceRelayDecision(t, f, b2Issue, b2Run, issuerelay.DecisionB2, issuerelay.StatusPending, "human redline", staleTime)
	b2WorkingIssue := dbfx.Issue(t, "b2 working issue", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	b2WorkingRun := insertMetricRelayRun(t, f, b2WorkingIssue, issuerelay.StageCoding, 2, 8)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = $2 WHERE id = $1`, b2WorkingRun, staleTime)
	insertWorkspaceRelayDecision(t, f, b2WorkingIssue, b2WorkingRun, issuerelay.DecisionB2, issuerelay.StatusPending, "pending redline", staleTime)

	w := getWorkspaceRelayHealth(t, testUserID, f.workspaceID)
	body := w.Body.String()
	if strings.Contains(body, "/Users/alice") {
		t.Fatalf("health response leaked raw host path: %s", body)
	}
	health := decodeWorkspaceRelayHealth(t, w)

	if health.Summary.OnlineRuntimes != 1 || health.Summary.TotalRuntimes != 2 ||
		health.Summary.ActiveTasks != 2 || health.Summary.WaitingDirectoryTasks != 1 ||
		health.Summary.OrphanedRelays != 1 || health.Summary.PendingB2Decisions != 2 {
		t.Fatalf("summary = %+v, want online=1 total=2 active=2 waiting=1 orphan=1 b2=2", health.Summary)
	}

	var sawOnline, sawOffline bool
	for _, rt := range health.Runtimes {
		switch rt.ID {
		case onlineRT:
			sawOnline = true
			if rt.CLIVersion != "0.5.3" || rt.Status != "online" || rt.ActiveTaskCount != 2 || rt.LastSeenAt == nil {
				t.Fatalf("online runtime = %+v", rt)
			}
		case offlineRT:
			sawOffline = true
			if rt.CLIVersion != "0.4.9" || rt.Status != "offline" || rt.ActiveTaskCount != 0 {
				t.Fatalf("offline runtime = %+v", rt)
			}
		}
	}
	if !sawOnline || !sawOffline {
		t.Fatalf("expected both runtimes in %+v", health.Runtimes)
	}

	if len(health.DirectoryLocks) != 1 {
		t.Fatalf("directory_locks len = %d, want 1: %+v", len(health.DirectoryLocks), health.DirectoryLocks)
	}
	lock := health.DirectoryLocks[0]
	if !strings.HasPrefix(lock.LockKey, "dir-") {
		t.Fatalf("lock_key = %q, want hashed dir- prefix", lock.LockKey)
	}
	if lock.Label != "Developer/dock-hardening" {
		t.Fatalf("owner lock label = %q, want Developer/dock-hardening", lock.Label)
	}
	if lock.Restricted || lock.HolderIssueID == nil || *lock.HolderIssueID != holderIssue ||
		lock.HolderIssueIdentifier == nil || lock.HolderTaskStatus == nil || *lock.HolderTaskStatus != "running" {
		t.Fatalf("lock holder = %+v, want visible holder %s", lock, holderIssue)
	}
	if len(lock.WaitingIssueIDs) != 1 || lock.WaitingIssueIDs[0] != waiterIssue || len(lock.WaitingIssueIdentifiers) != 1 {
		t.Fatalf("lock waiters = %+v, want waiter %s", lock, waiterIssue)
	}

	// A non-owner workspace member must NOT see the owner's intermediate home directory path.
	member := createPlainMember(t, "relay-health-member-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, member, "member")
	memberResp := getWorkspaceRelayHealth(t, member, f.workspaceID)
	memberBody := memberResp.Body.String()
	if strings.Contains(memberBody, "/Users/alice") || strings.Contains(memberBody, "Developer/") {
		t.Fatalf("non-owner health response leaked owner folder layout: %s", memberBody)
	}
	memberHealth := decodeWorkspaceRelayHealth(t, memberResp)
	if len(memberHealth.DirectoryLocks) != 1 || memberHealth.DirectoryLocks[0].Label != "Dock Hardening" {
		t.Fatalf("non-owner lock = %+v, want redacted project title label", memberHealth.DirectoryLocks)
	}
}

func TestWorkspaceRelayHealthHidesPrivateProjectsAndRedactsHiddenHolders(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	sharedPath := "/srv/private-vault/monorepo"

	dbfx.Exec(t, `UPDATE agent_runtime SET daemon_id = $2, owner_id = $3, status = 'online', visibility = 'public' WHERE id = $1`,
		f.runtimeID, daemonID, testUserID)

	outsider := createPlainMember(t, "relay-health-outsider-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	secretProject := dbfx.Project(t, "Top Secret Vault", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   secretProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", secretProject, testUserID)
	publicProject := dbfx.Project(t, "Public App", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})

	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     sharedPath,
		DaemonID:      daemonID,
		ExecutionMode: "in_place",
	})
	for _, pid := range []string{secretProject, publicProject} {
		dbfx.Insert(t, "project_resource", testutil.Cols{
			"id":            uuid.NewString(),
			"project_id":    pid,
			"workspace_id":  f.workspaceID,
			"resource_type": "local_directory",
			"resource_ref":  string(refBytes),
			"position":      0,
			"created_by":    testUserID,
		})
	}

	secretIssue := dbfx.Issue(t, "secret holder", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   secretProject,
		"status":       "in_progress",
	})
	publicWaiter := dbfx.Issue(t, "public waiter", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   publicProject,
		"status":       "in_progress",
	})
	secretRun := insertMetricRelayRun(t, f, secretIssue, issuerelay.StageCoding, 1, 8)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = $2 WHERE id = $1`, secretRun, now.Add(-5*time.Minute))
	insertWorkspaceRelayDecision(t, f, secretIssue, secretRun, issuerelay.DecisionB2, issuerelay.StatusPending, "secret b2", now)
	secretOrphanIssue := dbfx.Issue(t, "secret orphan", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   secretProject,
		"status":       "in_progress",
	})
	secretOrphanRun := insertMetricRelayRun(t, f, secretOrphanIssue, issuerelay.StageCoding, 1, 8)
	dbfx.Exec(t, `UPDATE issue_relay_run SET active_task_id = NULL, updated_at = $2 WHERE id = $1`, secretOrphanRun, now.Add(-5*time.Minute))

	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   secretIssue,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-time.Minute),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   publicWaiter,
		"status":     "waiting_local_directory",
		"work_dir":   sharedPath,
	})

	w := getWorkspaceRelayHealth(t, outsider, f.workspaceID)
	body := w.Body.String()
	for _, forbidden := range []string{"Top Secret Vault", "private-vault", sharedPath, secretIssue} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("outsider health response leaked %q: %s", forbidden, body)
		}
	}
	health := decodeWorkspaceRelayHealth(t, w)
	if health.Summary.ActiveTasks != 1 || health.Summary.WaitingDirectoryTasks != 1 ||
		health.Summary.OrphanedRelays != 0 || health.Summary.PendingB2Decisions != 0 {
		t.Fatalf("outsider summary = %+v, want only visible waiting task counted", health.Summary)
	}
	if len(health.Runtimes) != 1 || health.Runtimes[0].ActiveTaskCount != 1 {
		t.Fatalf("outsider runtime counts = %+v, want active_task_count=1", health.Runtimes)
	}
	if len(health.DirectoryLocks) != 1 {
		t.Fatalf("outsider locks = %+v, want 1", health.DirectoryLocks)
	}
	lock := health.DirectoryLocks[0]
	if !lock.Restricted || lock.HolderIssueID != nil || lock.HolderIssueIdentifier != nil || lock.HolderTaskStatus != nil {
		t.Fatalf("outsider lock should redact hidden holder: %+v", lock)
	}
	if lock.Label != "Public App" || len(lock.WaitingIssueIDs) != 1 || lock.WaitingIssueIDs[0] != publicWaiter {
		t.Fatalf("outsider lock waiter = %+v, want Public App and public waiter", lock)
	}

	// Project member sees the private orphan relay, pending B2, and both active tasks.
	memberHealth := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, testUserID, f.workspaceID))
	if memberHealth.Summary.ActiveTasks != 2 || memberHealth.Summary.WaitingDirectoryTasks != 1 ||
		memberHealth.Summary.OrphanedRelays != 1 || memberHealth.Summary.PendingB2Decisions != 1 {
		t.Fatalf("member summary = %+v, want active=2 waiting=1 orphan=1 b2=1", memberHealth.Summary)
	}
}

func TestWorkspaceRelayHealthBlocksNonWorkspaceMembers(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	outsider := createPlainMember(t, "relay-health-nonmember-"+uuid.NewString()+"@example.test")

	if w := getWorkspaceRelayHealth(t, outsider, f.workspaceID); w.Code != http.StatusNotFound && w.Code != http.StatusForbidden {
		t.Fatalf("non-member health access = %d %s, want 403 or 404", w.Code, w.Body.String())
	}
	if w := getWorkspaceRelayHealth(t, testUserID, uuid.NewString()); w.Code != http.StatusNotFound {
		t.Fatalf("missing workspace health access = %d %s, want 404", w.Code, w.Body.String())
	}
}

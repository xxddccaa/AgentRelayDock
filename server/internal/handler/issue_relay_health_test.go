package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

func TestRelayHealthCLIVersionState(t *testing.T) {
	tests := []struct {
		name      string
		version   string
		wantOK    bool
		wantState string
	}{
		{name: "git-describe dev build", version: "v0.5.0-68-gae72a6a", wantOK: true, wantState: "ok"},
		{name: "semver above floor", version: "0.3.0", wantOK: true, wantState: "ok"},
		{name: "semver at floor", version: "0.2.21", wantOK: true, wantState: "ok"},
		{name: "semver below floor", version: "0.2.18", wantOK: false, wantState: "too_old"},
		{name: "bare commit sha", version: "a39a4be", wantOK: false, wantState: "missing"},
		{name: "empty version", version: "", wantOK: false, wantState: "missing"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotOK, gotState := relayHealthCLIVersionState(tc.version)
			if gotOK != tc.wantOK || gotState != tc.wantState {
				t.Fatalf("relayHealthCLIVersionState(%q) = (%v, %q), want (%v, %q)",
					tc.version, gotOK, gotState, tc.wantOK, tc.wantState)
			}
		})
	}
}

func TestProbeLocalDockReleaseInfo(t *testing.T) {
	t.Run("empty runtime home returns nil and omits json field", func(t *testing.T) {
		got := probeLocalDockReleaseInfo("   ")
		if got != nil {
			t.Fatalf("probeLocalDockReleaseInfo(blank) = %+v, want nil", got)
		}
		raw, err := json.Marshal(WorkspaceRelayHealthResponse{
			Runtimes:       []RelayHealthRuntime{},
			DirectoryLocks: []RelayHealthDirectoryLock{},
			ReleaseInfo:    got,
		})
		if err != nil {
			t.Fatalf("marshal response: %v", err)
		}
		if strings.Contains(string(raw), "release_info") {
			t.Fatalf("expected release_info omitted from %s", string(raw))
		}
	})

	t.Run("missing current symlink returns nil and omits json field", func(t *testing.T) {
		root := t.TempDir()
		got := probeLocalDockReleaseInfo(root)
		if got != nil {
			t.Fatalf("probeLocalDockReleaseInfo(missing current) = %+v, want nil", got)
		}
		raw, err := json.Marshal(WorkspaceRelayHealthResponse{
			Runtimes:       []RelayHealthRuntime{},
			DirectoryLocks: []RelayHealthDirectoryLock{},
			ReleaseInfo:    got,
		})
		if err != nil {
			t.Fatalf("marshal response: %v", err)
		}
		if strings.Contains(string(raw), "release_info") {
			t.Fatalf("expected release_info omitted from %s", string(raw))
		}
	})

	t.Run("invalid dot symlink target returns nil", func(t *testing.T) {
		root := t.TempDir()
		releasesDir := filepath.Join(root, "releases")
		if err := os.MkdirAll(releasesDir, 0o755); err != nil {
			t.Fatalf("mkdir releases: %v", err)
		}
		if err := os.Symlink(".", filepath.Join(releasesDir, "current")); err != nil {
			t.Fatalf("symlink current: %v", err)
		}
		if got := probeLocalDockReleaseInfo(root); got != nil {
			t.Fatalf("probeLocalDockReleaseInfo(.) = %+v, want nil", got)
		}
	})

	t.Run("full release info strips paths and manifest secrets and sorts sandboxes", func(t *testing.T) {
		root := t.TempDir()
		releasesDir := filepath.Join(root, "releases")
		currentTarget := filepath.Join(releasesDir, "rel-20261225-02")
		if err := os.MkdirAll(currentTarget, 0o755); err != nil {
			t.Fatalf("mkdir current target: %v", err)
		}
		manifest := `{
			"release_id": "rel-20261225-02",
			"commit": "c11467f999999999999999999999999999999999",
			"short_commit": "c11467f",
			"source_dir": "/Users/alice/secret-source",
			"lock_hash": "deadbeeflockhash"
		}`
		if err := os.WriteFile(filepath.Join(currentTarget, "manifest.json"), []byte(manifest), 0o600); err != nil {
			t.Fatalf("write manifest: %v", err)
		}
		if err := os.Symlink(currentTarget, filepath.Join(releasesDir, "current")); err != nil {
			t.Fatalf("symlink current: %v", err)
		}
		if err := os.Symlink("/Users/alice/releases/rel-20261225-01", filepath.Join(releasesDir, "previous")); err != nil {
			t.Fatalf("symlink previous: %v", err)
		}

		wtDir := filepath.Join(root, "selfdev", "worktrees")
		for _, sub := range []string{"w8-zebra", "w8-alpha", ".hidden-wt", "w8-mid"} {
			if err := os.MkdirAll(filepath.Join(wtDir, sub), 0o755); err != nil {
				t.Fatalf("mkdir worktree %s: %v", sub, err)
			}
		}
		if err := os.WriteFile(filepath.Join(wtDir, "not-a-dir.txt"), []byte("x"), 0o600); err != nil {
			t.Fatalf("write file: %v", err)
		}

		got := probeLocalDockReleaseInfo(root)
		if got == nil {
			t.Fatal("probeLocalDockReleaseInfo() = nil, want non-nil")
		}
		if got.CurrentRelease != "rel-20261225-02" {
			t.Fatalf("CurrentRelease = %q, want rel-20261225-02", got.CurrentRelease)
		}
		if got.PreviousRelease != "rel-20261225-01" {
			t.Fatalf("PreviousRelease = %q, want rel-20261225-01", got.PreviousRelease)
		}
		if got.Commit != "c11467f" {
			t.Fatalf("Commit = %q, want c11467f", got.Commit)
		}
		wantSandboxes := "w8-alpha,w8-mid,w8-zebra"
		if strings.Join(got.ActiveSandboxes, ",") != wantSandboxes {
			t.Fatalf("ActiveSandboxes = %v, want [%s]", got.ActiveSandboxes, wantSandboxes)
		}

		raw, err := json.Marshal(WorkspaceRelayHealthResponse{
			Runtimes:       []RelayHealthRuntime{},
			DirectoryLocks: []RelayHealthDirectoryLock{},
			ReleaseInfo:    got,
		})
		if err != nil {
			t.Fatalf("marshal response: %v", err)
		}
		body := string(raw)
		for _, forbidden := range []string{"/Users/", root, "source_dir", "secret-source", "lock_hash", "deadbeeflockhash"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("release_info JSON leaked %q: %s", forbidden, body)
			}
		}
	})

	t.Run("falls back to commit when short_commit is blank", func(t *testing.T) {
		root := t.TempDir()
		releasesDir := filepath.Join(root, "releases")
		currentTarget := filepath.Join(releasesDir, "rel-20261225-03")
		if err := os.MkdirAll(currentTarget, 0o755); err != nil {
			t.Fatalf("mkdir current target: %v", err)
		}
		manifest := `{"short_commit":"  ","commit":"abcdef1234567890"}`
		if err := os.WriteFile(filepath.Join(currentTarget, "manifest.json"), []byte(manifest), 0o600); err != nil {
			t.Fatalf("write manifest: %v", err)
		}
		if err := os.Symlink(currentTarget, filepath.Join(releasesDir, "current")); err != nil {
			t.Fatalf("symlink current: %v", err)
		}

		got := probeLocalDockReleaseInfo(root)
		if got == nil {
			t.Fatal("probeLocalDockReleaseInfo() = nil, want non-nil")
		}
		if got.Commit != "abcdef1234567890" {
			t.Fatalf("Commit = %q, want abcdef1234567890", got.Commit)
		}
		if got.ActiveSandboxes == nil || len(got.ActiveSandboxes) != 0 {
			t.Fatalf("ActiveSandboxes = %#v, want non-nil empty slice", got.ActiveSandboxes)
		}
	})

	t.Run("missing manifest previous and worktrees returns empty slice", func(t *testing.T) {
		root := t.TempDir()
		releasesDir := filepath.Join(root, "releases")
		if err := os.MkdirAll(releasesDir, 0o755); err != nil {
			t.Fatalf("mkdir releases: %v", err)
		}
		if err := os.Symlink(`C:\dock\releases\rel-win-01\`, filepath.Join(releasesDir, "current")); err != nil {
			t.Fatalf("symlink current: %v", err)
		}

		got := probeLocalDockReleaseInfo(root)
		if got == nil {
			t.Fatal("probeLocalDockReleaseInfo() = nil, want non-nil")
		}
		if got.CurrentRelease != "rel-win-01" {
			t.Fatalf("CurrentRelease = %q, want rel-win-01", got.CurrentRelease)
		}
		if got.PreviousRelease != "" {
			t.Fatalf("PreviousRelease = %q, want empty", got.PreviousRelease)
		}
		if got.Commit != "" {
			t.Fatalf("Commit = %q, want empty", got.Commit)
		}
		if got.ActiveSandboxes == nil || len(got.ActiveSandboxes) != 0 {
			t.Fatalf("ActiveSandboxes = %#v, want non-nil empty slice", got.ActiveSandboxes)
		}
		raw, err := json.Marshal(got)
		if err != nil {
			t.Fatalf("marshal release info: %v", err)
		}
		if !strings.Contains(string(raw), `"active_sandboxes":[]`) {
			t.Fatalf("expected empty active_sandboxes array in %s", string(raw))
		}
	})

	t.Run("malformed manifest leaves commit empty", func(t *testing.T) {
		root := t.TempDir()
		releasesDir := filepath.Join(root, "releases")
		currentTarget := filepath.Join(releasesDir, "rel-bad-manifest")
		if err := os.MkdirAll(currentTarget, 0o755); err != nil {
			t.Fatalf("mkdir current target: %v", err)
		}
		if err := os.WriteFile(filepath.Join(currentTarget, "manifest.json"), []byte("{not-json"), 0o600); err != nil {
			t.Fatalf("write manifest: %v", err)
		}
		if err := os.Symlink(currentTarget, filepath.Join(releasesDir, "current")); err != nil {
			t.Fatalf("symlink current: %v", err)
		}

		got := probeLocalDockReleaseInfo(root)
		if got == nil || got.CurrentRelease != "rel-bad-manifest" || got.Commit != "" {
			t.Fatalf("probeLocalDockReleaseInfo(malformed manifest) = %+v", got)
		}
	})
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
			if rt.CLIVersion != "0.5.3" || !rt.CLIVersionOK || rt.CLIVersionState != "ok" || rt.Status != "online" || rt.ActiveTaskCount != 2 || rt.LastSeenAt == nil {
				t.Fatalf("online runtime = %+v", rt)
			}
		case offlineRT:
			sawOffline = true
			if rt.CLIVersion != "0.4.9" || !rt.CLIVersionOK || rt.CLIVersionState != "ok" || rt.Status != "offline" || rt.ActiveTaskCount != 0 {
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

func TestWorkspaceRelayHealthFiltersPrivateRuntimeFromLocks(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	sharedPath := "/srv/shared/private-rt-repo"

	// f.runtimeID is private and owned by testUserID; publicRT is visible to member.
	dbfx.Exec(t, `UPDATE agent_runtime SET daemon_id = $2, owner_id = $3, status = 'online', visibility = 'private' WHERE id = $1`,
		f.runtimeID, daemonID, testUserID)
	publicRT := dbfx.Runtime(t, "public-rt", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     testUserID,
		"daemon_id":    daemonID,
		"provider":     "codex",
		"status":       "online",
		"visibility":   "public",
	})

	member := createPlainMember(t, "relay-health-priv-rt-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, member, "member")

	project := dbfx.Project(t, "Shared Public Repo", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})
	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     sharedPath,
		DaemonID:      daemonID,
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

	privateRTHolder := dbfx.Issue(t, "held on private runtime", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   privateRTHolder,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-time.Minute),
	})

	// With only the private runtime's task active, an ordinary member sees no lock and 0 active tasks.
	before := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, member, f.workspaceID))
	if before.Summary.ActiveTasks != 0 || len(before.DirectoryLocks) != 0 {
		t.Fatalf("member before waiter = summary %+v locks %+v, want 0 active and no locks", before.Summary, before.DirectoryLocks)
	}

	// Once a visible runtime waits on the same directory, the private runtime's holder is redacted.
	publicAgent := dbfx.Agent(t, "public rt agent "+uuid.NewString()[:8], publicRT, testutil.Cols{"workspace_id": f.workspaceID})
	publicWaiter := dbfx.Issue(t, "waiting on public runtime", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	dbfx.Task(t, publicAgent, testutil.Cols{
		"runtime_id": publicRT,
		"issue_id":   publicWaiter,
		"status":     "waiting_local_directory",
		"work_dir":   sharedPath,
	})

	w := getWorkspaceRelayHealth(t, member, f.workspaceID)
	if strings.Contains(w.Body.String(), privateRTHolder) {
		t.Fatalf("member response leaked private runtime holder issue: %s", w.Body.String())
	}
	after := decodeWorkspaceRelayHealth(t, w)
	if after.Summary.ActiveTasks != 1 || after.Summary.WaitingDirectoryTasks != 1 {
		t.Fatalf("member summary = %+v, want active=1 waiting=1", after.Summary)
	}
	if len(after.DirectoryLocks) != 1 {
		t.Fatalf("member locks = %+v, want 1", after.DirectoryLocks)
	}
	lock := after.DirectoryLocks[0]
	if !lock.Restricted || lock.HolderIssueID != nil || lock.HolderIssueIdentifier != nil || lock.HolderTaskStatus != nil {
		t.Fatalf("private runtime holder must be redacted: %+v", lock)
	}
	if len(lock.WaitingIssueIDs) != 1 || lock.WaitingIssueIDs[0] != publicWaiter {
		t.Fatalf("member lock waiters = %+v, want [%s]", lock.WaitingIssueIDs, publicWaiter)
	}
}

func TestWorkspaceRelayHealthKeepsWaitingIssueSlicesAligned(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	sharedPath := "/srv/shared/aligned-repo"

	dbfx.Exec(t, `UPDATE agent_runtime SET daemon_id = $2, owner_id = $3, status = 'online', visibility = 'public' WHERE id = $1`,
		f.runtimeID, daemonID, testUserID)
	project := dbfx.Project(t, "Aligned Repo", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})
	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     sharedPath,
		DaemonID:      daemonID,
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

	holderIssue := dbfx.Issue(t, "aligned holder", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	validWaiter := dbfx.Issue(t, "aligned waiter", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   project,
		"status":       "in_progress",
	})
	otherWS := dbfx.Workspace(t, "Other WS", "other-ws-"+uuid.NewString()[:8])
	otherWSIssueID := dbfx.Issue(t, "other workspace issue", testutil.Cols{
		"workspace_id": otherWS,
		"status":       "in_progress",
	})

	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   holderIssue,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-2 * time.Minute),
	})
	// Older waiting task references an issue from another workspace, so the
	// workspace-scoped LEFT JOIN returns IssueID.Valid && !IssueNumber.Valid.
	dbfx.Task(t, f.leadID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   otherWSIssueID,
		"status":     "waiting_local_directory",
		"work_dir":   sharedPath,
		"created_at": now.Add(-90 * time.Second),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   validWaiter,
		"status":     "waiting_local_directory",
		"work_dir":   sharedPath,
		"created_at": now.Add(-30 * time.Second),
	})

	health := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, testUserID, f.workspaceID))
	if len(health.DirectoryLocks) != 1 {
		t.Fatalf("directory_locks = %+v, want 1", health.DirectoryLocks)
	}
	lock := health.DirectoryLocks[0]
	if len(lock.WaitingIssueIDs) != 1 || len(lock.WaitingIssueIdentifiers) != 1 {
		t.Fatalf("waiting slices misaligned: ids=%+v idents=%+v", lock.WaitingIssueIDs, lock.WaitingIssueIdentifiers)
	}
	if lock.WaitingIssueIDs[0] != validWaiter {
		t.Fatalf("waiting_issue_ids[0] = %q, want %q", lock.WaitingIssueIDs[0], validWaiter)
	}
}

func TestWorkspaceRelayHealthMergesResourceAndWorkDirOnSamePath(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	sharedPath := "/Users/alice/repos/shared-mono"

	dbfx.Exec(t, `UPDATE agent_runtime SET daemon_id = $2, owner_id = $3, status = 'online', visibility = 'public' WHERE id = $1`,
		f.runtimeID, daemonID, testUserID)
	boundProject := dbfx.Project(t, "Bound Mono", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})
	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     sharedPath,
		DaemonID:      daemonID,
		ExecutionMode: "in_place",
	})
	dbfx.Insert(t, "project_resource", testutil.Cols{
		"id":            uuid.NewString(),
		"project_id":    boundProject,
		"workspace_id":  f.workspaceID,
		"resource_type": "local_directory",
		"resource_ref":  string(refBytes),
		"position":      0,
		"created_by":    testUserID,
	})

	holderIssue := dbfx.Issue(t, "bound holder", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   boundProject,
		"status":       "in_progress",
	})
	unboundWaiter := dbfx.Issue(t, "unbound waiter", testutil.Cols{
		"workspace_id": f.workspaceID,
		"status":       "in_progress",
	})

	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   holderIssue,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-time.Minute),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   unboundWaiter,
		"status":     "waiting_local_directory",
		"work_dir":   sharedPath + "/",
	})

	health := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, testUserID, f.workspaceID))
	if len(health.DirectoryLocks) != 1 {
		t.Fatalf("expected resource and work_dir tasks merged into 1 lock, got %+v", health.DirectoryLocks)
	}
	lock := health.DirectoryLocks[0]
	if lock.HolderIssueID == nil || *lock.HolderIssueID != holderIssue {
		t.Fatalf("holder_issue_id = %v, want %s", lock.HolderIssueID, holderIssue)
	}
	if len(lock.WaitingIssueIDs) != 1 || lock.WaitingIssueIDs[0] != unboundWaiter {
		t.Fatalf("waiting_issue_ids = %+v, want [%s]", lock.WaitingIssueIDs, unboundWaiter)
	}
}

func TestWorkspaceRelayHealthSkipsWorktreeGroupsWithoutWaiters(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC()
	daemonID := "daemon-" + uuid.NewString()[:8]
	sharedPath := "/srv/worktree-mono"

	dbfx.Exec(t, `UPDATE agent_runtime SET daemon_id = $2, owner_id = $3, status = 'online', visibility = 'public' WHERE id = $1`,
		f.runtimeID, daemonID, testUserID)
	outsider := createPlainMember(t, "relay-health-wt-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, f.workspaceID, outsider, "member")

	secretProject := dbfx.Project(t, "Secret WT", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityPrivate,
	})
	dbfx.InsertNoID(t, "project_member", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   secretProject,
		"user_id":      testUserID,
	}, "project_id = $1 AND user_id = $2", secretProject, testUserID)
	publicProject := dbfx.Project(t, "Public WT", testutil.Cols{
		"workspace_id": f.workspaceID,
		"visibility":   projectaccess.VisibilityWorkspace,
	})

	refBytes, _ := json.Marshal(localDirectoryRef{
		LocalPath:     sharedPath,
		DaemonID:      daemonID,
		ExecutionMode: "worktree",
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

	secretIssue := dbfx.Issue(t, "secret wt running", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   secretProject,
		"status":       "in_progress",
	})
	publicIssue := dbfx.Issue(t, "public wt running", testutil.Cols{
		"workspace_id": f.workspaceID,
		"project_id":   publicProject,
		"status":       "in_progress",
	})

	dbfx.Task(t, f.coderID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   secretIssue,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-2 * time.Minute),
	})
	dbfx.Task(t, f.reviewerID, testutil.Cols{
		"runtime_id": f.runtimeID,
		"issue_id":   publicIssue,
		"status":     "running",
		"work_dir":   sharedPath,
		"started_at": now.Add(-time.Minute),
	})

	health := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, outsider, f.workspaceID))
	if len(health.DirectoryLocks) != 0 {
		t.Fatalf("worktree group with no waiters should not emit spurious lock entry: %+v", health.DirectoryLocks)
	}
	if health.Summary.ActiveTasks != 1 || health.Summary.WaitingDirectoryTasks != 0 {
		t.Fatalf("outsider summary = %+v, want active=1 waiting=0", health.Summary)
	}
}

func TestWorkspaceRelayHealthRateLimitFieldsAndOmitEmpty(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	futureReset := now.Add(25 * time.Minute)

	// f.runtimeID has no rate limit row -> fields must be omitted for API compatibility.
	dbfx.Exec(t, `UPDATE agent_runtime SET owner_id = $2, visibility = 'public', status = 'online' WHERE id = $1`, f.runtimeID, testUserID)
	limitedRT := dbfx.Runtime(t, "limited-rt", testutil.Cols{
		"workspace_id": f.workspaceID,
		"owner_id":     testUserID,
		"provider":     "claude",
		"status":       "online",
		"visibility":   "public",
	})
	seedRuntimeRateLimit(t, limitedRT, f.workspaceID, runtimeRateLimitSnapshot{
		Status:     "warning",
		ObservedAt: now,
		Windows: []runtimeRateLimitWindow{
			{Kind: "session", UsedPercent: floatPtr(91), ResetsAt: &futureReset, Status: "warning"},
		},
	})

	w := getWorkspaceRelayHealth(t, testUserID, f.workspaceID)
	health := decodeWorkspaceRelayHealth(t, w)
	var rawResp struct {
		Runtimes []map[string]any `json:"runtimes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rawResp); err != nil {
		t.Fatalf("decode raw health json: %v", err)
	}
	for _, rt := range rawResp.Runtimes {
		if rt["id"] == f.runtimeID {
			for _, field := range []string{"rate_limit_status", "rate_limit_used_percent", "rate_limit_resets_at"} {
				if _, exists := rt[field]; exists {
					t.Fatalf("expected %s omitted when runtime has no rate limit row: %+v", field, rt)
				}
			}
		}
	}
	found := false
	for _, rt := range health.Runtimes {
		if rt.ID == limitedRT {
			found = true
			if rt.RateLimitStatus != "warning" || rt.RateLimitUsedPercent == nil || *rt.RateLimitUsedPercent != 91 || rt.RateLimitResetsAt == nil || *rt.RateLimitResetsAt != futureReset.Format(time.RFC3339) {
				t.Fatalf("limited runtime health = %+v", rt)
			}
		}
	}
	if !found {
		t.Fatalf("limited runtime %s missing from health response", limitedRT)
	}
}

func TestGetWorkspaceRelayHealthConcurrencyAndDaemonCap(t *testing.T) {
	if got := readRuntimeDaemonMaxConcurrentTasks(nil); got != nil {
		t.Fatalf("nil metadata = %v, want nil", got)
	}
	for _, raw := range []string{`{}`, `{"daemon_max_concurrent_tasks":0}`, `{"daemon_max_concurrent_tasks":-3}`, `{"daemon_max_concurrent_tasks":"20"}`, `{"daemon_max_concurrent_tasks":1.5}`, `{"daemon_max_concurrent_tasks":null}`, `not-json`} {
		if got := readRuntimeDaemonMaxConcurrentTasks([]byte(raw)); got != nil {
			t.Fatalf("readRuntimeDaemonMaxConcurrentTasks(%s) = %v, want nil", raw, *got)
		}
	}
	if got := readRuntimeDaemonMaxConcurrentTasks([]byte(`{"daemon_max_concurrent_tasks":24}`)); got == nil || *got != 24 {
		t.Fatalf("readRuntimeDaemonMaxConcurrentTasks(24) = %v, want 24", got)
	}

	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	futureReset := now.Add(30 * time.Minute)

	// f.runtimeID: no runtime cap, no daemon cap reported.
	dbfx.Exec(t, `UPDATE agent_runtime SET owner_id = $2, visibility = 'public', status = 'online', max_concurrent_tasks = NULL, metadata = '{"cli_version":"0.5.3"}'::jsonb WHERE id = $1`, f.runtimeID, testUserID)

	// cappedRT: register via DaemonRegister with daemon_max_concurrent_tasks=32 and set max_concurrent_tasks=100.
	daemonID := "daemon-cap-" + uuid.NewString()
	regReq := asUser(newRequest(http.MethodPost, "/api/daemon/register", map[string]any{
		"workspace_id":                f.workspaceID,
		"daemon_id":                   daemonID,
		"device_name":                 "CapBox",
		"cli_version":                 "0.5.3",
		"daemon_max_concurrent_tasks": 32,
		"runtimes": []map[string]any{
			{"name": "claude-cap", "runtime_mode": "local", "type": "claude", "version": "1.0.0", "status": "online"},
		},
	}), testUserID)
	regW := httptest.NewRecorder()
	testHandler.DaemonRegister(regW, regReq)
	if regW.Code != http.StatusOK {
		t.Fatalf("DaemonRegister status = %d: %s", regW.Code, regW.Body.String())
	}
	var regResp struct {
		Runtimes []AgentRuntimeResponse `json:"runtimes"`
	}
	if err := json.Unmarshal(regW.Body.Bytes(), &regResp); err != nil || len(regResp.Runtimes) != 1 {
		t.Fatalf("decode DaemonRegister response: err=%v body=%s", err, regW.Body.String())
	}
	cappedRT := regResp.Runtimes[0].ID
	dbfx.Cleanup(t, `DELETE FROM agent_runtime WHERE id = $1`, cappedRT)
	dbfx.Exec(t, `UPDATE agent_runtime SET visibility = 'public', max_concurrent_tasks = 100 WHERE id = $1`, cappedRT)
	seedRuntimeRateLimit(t, cappedRT, f.workspaceID, runtimeRateLimitSnapshot{
		Status:     "warning",
		ObservedAt: now,
		Windows: []runtimeRateLimitWindow{
			{Kind: "session", UsedPercent: floatPtr(88), ResetsAt: &futureReset, Status: "warning"},
		},
	})

	// Legacy daemon registration omitting daemon_max_concurrent_tasks must not write the key.
	legacyDaemonID := "daemon-legacy-" + uuid.NewString()
	legacyReq := asUser(newRequest(http.MethodPost, "/api/daemon/register", map[string]any{
		"workspace_id": f.workspaceID,
		"daemon_id":    legacyDaemonID,
		"device_name":  "LegacyBox",
		"cli_version":  "0.5.3",
		"runtimes": []map[string]any{
			{"name": "claude-legacy", "runtime_mode": "local", "type": "claude", "version": "1.0.0", "status": "online"},
		},
	}), testUserID)
	legacyW := httptest.NewRecorder()
	testHandler.DaemonRegister(legacyW, legacyReq)
	if legacyW.Code != http.StatusOK {
		t.Fatalf("legacy DaemonRegister status = %d: %s", legacyW.Code, legacyW.Body.String())
	}
	var legacyResp struct {
		Runtimes []AgentRuntimeResponse `json:"runtimes"`
	}
	if err := json.Unmarshal(legacyW.Body.Bytes(), &legacyResp); err != nil || len(legacyResp.Runtimes) != 1 {
		t.Fatalf("decode legacy DaemonRegister response: err=%v body=%s", err, legacyW.Body.String())
	}
	legacyRT := legacyResp.Runtimes[0].ID
	dbfx.Cleanup(t, `DELETE FROM agent_runtime WHERE id = $1`, legacyRT)
	dbfx.Exec(t, `UPDATE agent_runtime SET visibility = 'public' WHERE id = $1`, legacyRT)

	w := getWorkspaceRelayHealth(t, testUserID, f.workspaceID)
	health := decodeWorkspaceRelayHealth(t, w)
	var rawResp struct {
		Runtimes []map[string]any `json:"runtimes"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &rawResp); err != nil {
		t.Fatalf("decode raw health json: %v", err)
	}
	for _, rawRT := range rawResp.Runtimes {
		if rawRT["id"] == legacyRT {
			if _, exists := rawRT["daemon_max_concurrent_tasks"]; exists {
				t.Fatalf("expected daemon_max_concurrent_tasks omitted for legacy daemon: %+v", rawRT)
			}
			if val, exists := rawRT["max_concurrent_tasks"]; !exists || val != nil {
				t.Fatalf("expected max_concurrent_tasks null for uncapped runtime: %+v", rawRT)
			}
		}
	}

	var sawCapped, sawLegacy bool
	for _, rt := range health.Runtimes {
		switch rt.ID {
		case cappedRT:
			sawCapped = true
			if rt.MaxConcurrentTasks == nil || *rt.MaxConcurrentTasks != 100 {
				t.Fatalf("capped runtime MaxConcurrentTasks = %v, want 100", rt.MaxConcurrentTasks)
			}
			if rt.DaemonMaxConcurrentTasks == nil || *rt.DaemonMaxConcurrentTasks != 32 {
				t.Fatalf("capped runtime DaemonMaxConcurrentTasks = %v, want 32", rt.DaemonMaxConcurrentTasks)
			}
			if rt.RateLimitStatus != "warning" || rt.RateLimitUsedPercent == nil || *rt.RateLimitUsedPercent != 88 || rt.RateLimitResetsAt == nil || *rt.RateLimitResetsAt != futureReset.Format(time.RFC3339) {
				t.Fatalf("capped runtime rate limit = %+v", rt)
			}
		case legacyRT:
			sawLegacy = true
			if rt.MaxConcurrentTasks != nil || rt.DaemonMaxConcurrentTasks != nil {
				t.Fatalf("legacy runtime caps = (%v, %v), want (nil, nil)", rt.MaxConcurrentTasks, rt.DaemonMaxConcurrentTasks)
			}
		}
	}
	if !sawCapped || !sawLegacy {
		t.Fatalf("missing expected runtimes in health response: sawCapped=%v sawLegacy=%v", sawCapped, sawLegacy)
	}
}

func TestWorkspaceRelayHealthExcludesClosedPausedPendingB2(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	f := newWorkspaceRelayFixture(t)
	now := time.Now().UTC().Add(-time.Hour)

	donePaused := dbfx.Issue(t, "health done paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "done"})
	cancelledPaused := dbfx.Issue(t, "health cancelled paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "cancelled"})
	openBlocked := dbfx.Issue(t, "health open blocked", testutil.Cols{"workspace_id": f.workspaceID, "status": "in_progress"})
	openPaused := dbfx.Issue(t, "health open paused", testutil.Cols{"workspace_id": f.workspaceID, "status": "todo"})

	donePausedRun := insertMetricRelayRun(t, f, donePaused, issuerelay.StagePaused, 2, 8)
	cancelledPausedRun := insertMetricRelayRun(t, f, cancelledPaused, issuerelay.StagePaused, 2, 8)
	openBlockedRun := insertMetricRelayRun(t, f, openBlocked, issuerelay.StageB2Blocked, 2, 8)
	openPausedRun := insertMetricRelayRun(t, f, openPaused, issuerelay.StagePaused, 2, 8)

	insertWorkspaceRelayDecision(t, f, donePaused, donePausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "done paused redline", now)
	insertWorkspaceRelayDecision(t, f, cancelledPaused, cancelledPausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "cancelled paused redline", now)
	insertWorkspaceRelayDecision(t, f, openBlocked, openBlockedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open blocked redline", now)
	insertWorkspaceRelayDecision(t, f, openPaused, openPausedRun, issuerelay.DecisionB2, issuerelay.StatusPending, "open paused redline", now)

	health := decodeWorkspaceRelayHealth(t, getWorkspaceRelayHealth(t, testUserID, f.workspaceID))
	if health.Summary.PendingB2Decisions != 2 {
		t.Fatalf("pending_b2_decisions = %d, want 2 (closed paused excluded, open pending B2 kept)", health.Summary.PendingB2Decisions)
	}
	if health.Summary.OrphanedRelays != 0 {
		t.Fatalf("orphaned_relays = %d, want 0", health.Summary.OrphanedRelays)
	}
}

package handler

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	agentpkg "github.com/multica-ai/multica/server/pkg/agent"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// RelayHealthRuntime is one runtime row in the workspace Dock health summary.
type RelayHealthRuntime struct {
	ID                       string   `json:"id"`
	Name                     string   `json:"name"`
	Provider                 string   `json:"provider"`
	Status                   string   `json:"status"`
	CLIVersion               string   `json:"cli_version"`
	CLIVersionOK             bool     `json:"cli_version_ok"`
	CLIVersionState          string   `json:"cli_version_state"`
	LastSeenAt               *string  `json:"last_seen_at"`
	ActiveTaskCount          int      `json:"active_task_count"`
	MaxConcurrentTasks       *int32   `json:"max_concurrent_tasks"`
	DaemonMaxConcurrentTasks *int     `json:"daemon_max_concurrent_tasks,omitempty"`
	RateLimitStatus          string   `json:"rate_limit_status,omitempty"`
	RateLimitUsedPercent     *float64 `json:"rate_limit_used_percent,omitempty"`
	RateLimitResetsAt        *string  `json:"rate_limit_resets_at,omitempty"`
}

// RelayHealthDirectoryLock describes active/queued tasks sharing a local
// directory lock without ever returning raw host paths or hidden project data.
type RelayHealthDirectoryLock struct {
	LockKey                 string   `json:"lock_key"`
	Label                   string   `json:"label"`
	ProjectName             *string  `json:"project_name"`
	RuntimeID               *string  `json:"runtime_id"`
	RuntimeName             *string  `json:"runtime_name"`
	ExecutionMode           string   `json:"execution_mode"`
	Restricted              bool     `json:"restricted"`
	HolderIssueID           *string  `json:"holder_issue_id"`
	HolderIssueIdentifier   *string  `json:"holder_issue_identifier"`
	HolderTaskStatus        *string  `json:"holder_task_status"`
	WaitingIssueIDs         []string `json:"waiting_issue_ids"`
	WaitingIssueIdentifiers []string `json:"waiting_issue_identifiers"`
}

// RelayHealthSummary holds workspace-wide Dock runtime, lock, and alert counts.
type RelayHealthSummary struct {
	OnlineRuntimes        int   `json:"online_runtimes"`
	TotalRuntimes         int   `json:"total_runtimes"`
	ActiveTasks           int   `json:"active_tasks"`
	WaitingDirectoryTasks int   `json:"waiting_directory_tasks"`
	OrphanedRelays        int64 `json:"orphaned_relays"`
	PendingB2Decisions    int64 `json:"pending_b2_decisions"`
}

// RelayHealthReleaseInfo reports read-only local Dock release and active
// sandbox metadata with host paths and manifest internals stripped.
type RelayHealthReleaseInfo struct {
	CurrentRelease  string   `json:"current_release"`
	PreviousRelease string   `json:"previous_release,omitempty"`
	Commit          string   `json:"commit,omitempty"`
	ActiveSandboxes []string `json:"active_sandboxes"`
}

// WorkspaceRelayHealthResponse is returned by GET /api/workspaces/{id}/relays/health.
type WorkspaceRelayHealthResponse struct {
	Runtimes       []RelayHealthRuntime       `json:"runtimes"`
	DirectoryLocks []RelayHealthDirectoryLock `json:"directory_locks"`
	Summary        RelayHealthSummary         `json:"summary"`
	ReleaseInfo    *RelayHealthReleaseInfo    `json:"release_info,omitempty"`
}

type healthLocalDirInfo struct {
	normalizedPath string
	label          string
	executionMode  string
}

type healthLockTask struct {
	row           db.ListWorkspaceActiveTasksForRelayHealthRow
	visible       bool
	fromResource  bool
	executionMode string
	rawLabel      string
}

type healthLockGroup struct {
	key           string
	fromResource  bool
	executionMode string
	tasks         []healthLockTask
}

// GetWorkspaceRelayHealth returns visible runtimes (with CLI version,
// heartbeat, and active task count), active/queued local_directory lock groups
// with host paths redacted, and orphan/B2 alert counts.
func (h *Handler) GetWorkspaceRelayHealth(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	member, ok := h.workspaceMember(w, r, workspaceID)
	if !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}

	userID := requestUserID(r)
	actorType, _ := h.resolveActor(r, userID, workspaceID)

	ctx := r.Context()
	var (
		runtimes []db.AgentRuntime
		err      error
	)
	if actorType != "agent" && roleAllowed(member.Role, "owner", "admin") {
		runtimes, err = h.Queries.ListAgentRuntimes(ctx, wsUUID)
	} else {
		runtimes, err = h.Queries.ListVisibleAgentRuntimes(ctx, db.ListVisibleAgentRuntimesParams{
			WorkspaceID: wsUUID,
			OwnerID:     member.UserID,
		})
	}
	if err != nil {
		slog.Warn("relay health: list runtimes failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay health")
		return
	}

	tasks, err := h.Queries.ListWorkspaceActiveTasksForRelayHealth(ctx, wsUUID)
	if err != nil {
		slog.Warn("relay health: list active tasks failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay health")
		return
	}

	orphanCutoff := pgtype.Timestamptz{Time: time.Now().Add(-relayOrphanGracePeriod), Valid: true}
	counts, err := h.Queries.GetWorkspaceRelayHealthCounts(ctx, db.GetWorkspaceRelayHealthCountsParams{
		WorkspaceID:      wsUUID,
		HiddenProjectIds: hidden.Param(),
		OrphanCutoff:     orphanCutoff,
	})
	if err != nil {
		slog.Warn("relay health: load counts failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay health")
		return
	}

	projectIDSet := make(map[string]pgtype.UUID)
	for _, t := range tasks {
		if t.ProjectID.Valid {
			projectIDSet[uuidToString(t.ProjectID)] = t.ProjectID
		}
	}
	projectLocalDirs := make(map[string]map[string]healthLocalDirInfo)
	if len(projectIDSet) > 0 {
		projectIDs := make([]pgtype.UUID, 0, len(projectIDSet))
		for _, pid := range projectIDSet {
			projectIDs = append(projectIDs, pid)
		}
		resources, resErr := h.Queries.ListProjectResourcesForProjects(ctx, projectIDs)
		if resErr != nil {
			slog.Warn("relay health: list project resources failed", "workspace_id", workspaceID, "error", resErr)
			writeError(w, http.StatusInternalServerError, "failed to load relay health")
			return
		}
		for _, res := range resources {
			if res.WorkspaceID != wsUUID || res.ResourceType != "local_directory" {
				continue
			}
			var ref localDirectoryRef
			if err := json.Unmarshal(res.ResourceRef, &ref); err != nil {
				continue
			}
			normPath := cleanNormalizedPath(ref.LocalPath)
			daemonID := strings.TrimSpace(ref.DaemonID)
			if normPath == "" || daemonID == "" {
				continue
			}
			mode := strings.TrimSpace(ref.ExecutionMode)
			if mode == "" {
				mode = "in_place"
			}
			label := strings.TrimSpace(res.Label.String)
			if !res.Label.Valid || label == "" {
				label = strings.TrimSpace(ref.Label)
			}
			pidKey := uuidToString(res.ProjectID)
			if projectLocalDirs[pidKey] == nil {
				projectLocalDirs[pidKey] = make(map[string]healthLocalDirInfo)
			}
			projectLocalDirs[pidKey][daemonID] = healthLocalDirInfo{
				normalizedPath: normPath,
				label:          label,
				executionMode:  mode,
			}
		}
	}

	runtimeIDs := make([]pgtype.UUID, len(runtimes))
	for i, rt := range runtimes {
		runtimeIDs[i] = rt.ID
	}
	rateLimits, err := h.queryRuntimeRateLimitSummaries(ctx, runtimeIDs, time.Now().UTC())
	if err != nil {
		slog.Warn("relay health: load rate limits failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay health")
		return
	}

	runtimeResp := make([]RelayHealthRuntime, len(runtimes))
	runtimeIndexByID := make(map[string]int, len(runtimes))
	onlineRuntimes := 0
	for i, rt := range runtimes {
		rtID := uuidToString(rt.ID)
		name := rt.Name
		if rt.CustomName.Valid && strings.TrimSpace(rt.CustomName.String) != "" {
			name = strings.TrimSpace(rt.CustomName.String)
		}
		cliVersion := readRuntimeCLIVersion(rt.Metadata)
		cliVersionOK, cliVersionState := relayHealthCLIVersionState(cliVersion)
		rl := rateLimits[rtID]
		runtimeResp[i] = RelayHealthRuntime{
			ID:                       rtID,
			Name:                     name,
			Provider:                 rt.Provider,
			Status:                   rt.Status,
			CLIVersion:               cliVersion,
			CLIVersionOK:             cliVersionOK,
			CLIVersionState:          cliVersionState,
			LastSeenAt:               timestampToPtr(rt.LastSeenAt),
			MaxConcurrentTasks:       int4ToPtr(rt.MaxConcurrentTasks),
			DaemonMaxConcurrentTasks: readRuntimeDaemonMaxConcurrentTasks(rt.Metadata),
			RateLimitStatus:          rl.Status,
			RateLimitUsedPercent:     rl.UsedPercent,
			RateLimitResetsAt:        rl.resetsAtPtr(),
		}
		runtimeIndexByID[rtID] = i
		if rt.Status == "online" {
			onlineRuntimes++
		}
	}

	activeTasks := 0
	waitingDirectoryTasks := 0
	groups := make(map[string]*healthLockGroup)
	groupOrder := make([]string, 0)

	for _, t := range tasks {
		projectVisible := hidden.CanSeeProject(t.ProjectID)
		rtID := uuidToString(t.RuntimeID)
		idx, rtVisible := runtimeIndexByID[rtID]
		visible := projectVisible && rtVisible
		if visible {
			runtimeResp[idx].ActiveTaskCount++
			activeTasks++
			if t.Status == "waiting_local_directory" {
				waitingDirectoryTasks++
			}
		}

		machineScope := strings.TrimSpace(t.RuntimeDaemonID.String)
		if !t.RuntimeDaemonID.Valid || machineScope == "" {
			machineScope = rtID
		}

		var (
			groupKey      string
			fromResource  bool
			executionMode = "in_place"
			rawLabel      string
		)
		if t.ProjectID.Valid {
			if byDaemon := projectLocalDirs[uuidToString(t.ProjectID)]; byDaemon != nil {
				if dir, ok := byDaemon[machineScope]; ok {
					groupKey = machineScope + "|path|" + dir.normalizedPath
					fromResource = true
					executionMode = dir.executionMode
					rawLabel = dir.label
					if rawLabel == "" {
						rawLabel = dir.normalizedPath
					}
				}
			}
		}
		if !fromResource {
			normWD := cleanNormalizedPath(t.WorkDir.String)
			if t.WorkDir.Valid && normWD != "" {
				groupKey = machineScope + "|path|" + normWD
				rawLabel = t.WorkDir.String
			} else if t.Status == "waiting_local_directory" {
				scopeID := rtID
				if t.ProjectID.Valid {
					scopeID = uuidToString(t.ProjectID)
				}
				groupKey = machineScope + "|wait|" + scopeID
				fromResource = true
			}
		}
		if groupKey == "" {
			continue
		}

		grp, exists := groups[groupKey]
		if !exists {
			grp = &healthLockGroup{
				key:           groupKey,
				fromResource:  fromResource,
				executionMode: executionMode,
			}
			groups[groupKey] = grp
			groupOrder = append(groupOrder, groupKey)
		} else {
			if fromResource {
				grp.fromResource = true
			}
			if executionMode == "in_place" {
				grp.executionMode = "in_place"
			}
		}
		grp.tasks = append(grp.tasks, healthLockTask{
			row:           t,
			visible:       visible,
			fromResource:  fromResource,
			executionMode: executionMode,
			rawLabel:      rawLabel,
		})
	}

	directoryLocks := make([]RelayHealthDirectoryLock, 0, len(groupOrder))
	for _, key := range groupOrder {
		grp := groups[key]
		hasVisible := false
		hasWaiter := false
		for _, task := range grp.tasks {
			if task.visible {
				hasVisible = true
				if task.row.Status == "waiting_local_directory" {
					hasWaiter = true
				}
			}
		}
		if !hasVisible {
			continue
		}
		if grp.executionMode == "worktree" && !hasWaiter {
			continue
		}
		if !grp.fromResource && len(grp.tasks) < 2 && !hasWaiter {
			continue
		}

		// SQL orders running -> dispatched -> waiting_local_directory, oldest first.
		var holder *healthLockTask
		if grp.tasks[0].row.Status == "running" || grp.tasks[0].row.Status == "dispatched" {
			holder = &grp.tasks[0]
		}
		hasHiddenHolder := holder != nil && !holder.visible

		var rep *healthLockTask
		if holder != nil && holder.visible {
			rep = holder
		} else {
			for i := range grp.tasks {
				if grp.tasks[i].visible {
					rep = &grp.tasks[i]
					break
				}
			}
		}
		if rep == nil {
			continue
		}

		isPrivate := false
		for _, task := range grp.tasks {
			if task.visible && task.row.ProjectVisibility.Valid &&
				task.row.ProjectVisibility.String == projectaccess.VisibilityPrivate {
				isPrivate = true
			}
		}
		isOwner := actorType != "agent" &&
			!hasHiddenHolder &&
			rep.row.RuntimeOwnerID.Valid &&
			rep.row.RuntimeOwnerID == member.UserID
		restricted := hasHiddenHolder || (isPrivate && !isOwner)

		var projectName *string
		if rep.row.ProjectTitle.Valid && strings.TrimSpace(rep.row.ProjectTitle.String) != "" {
			title := strings.TrimSpace(rep.row.ProjectTitle.String)
			projectName = &title
		}

		label := buildRelayHealthLockLabel(
			workspaceID,
			uuidToString(rep.row.ID),
			rep.rawLabel,
			projectName,
			isOwner,
			hasHiddenHolder,
			isPrivate,
		)

		lock := RelayHealthDirectoryLock{
			LockKey:                 hashLockKey(grp.key),
			Label:                   label,
			ProjectName:             projectName,
			ExecutionMode:           grp.executionMode,
			Restricted:              restricted,
			WaitingIssueIDs:         []string{},
			WaitingIssueIdentifiers: []string{},
		}

		if idx, ok := runtimeIndexByID[uuidToString(rep.row.RuntimeID)]; ok {
			rtID := runtimeResp[idx].ID
			rtName := runtimeResp[idx].Name
			lock.RuntimeID = &rtID
			lock.RuntimeName = &rtName
		}

		if holder != nil && holder.visible {
			status := holder.row.Status
			lock.HolderTaskStatus = &status
			if holder.row.IssueID.Valid && holder.row.IssueNumber.Valid {
				issueID := uuidToString(holder.row.IssueID)
				ident := service.IssueIdentifier(holder.row.IssuePrefix, holder.row.IssueNumber.Int32)
				lock.HolderIssueID = &issueID
				lock.HolderIssueIdentifier = &ident
			}
		}

		for i := range grp.tasks {
			task := &grp.tasks[i]
			if !task.visible || (holder != nil && task.row.ID == holder.row.ID) {
				continue
			}
			if grp.executionMode == "worktree" && task.row.Status != "waiting_local_directory" {
				continue
			}
			if task.row.IssueID.Valid && task.row.IssueNumber.Valid {
				lock.WaitingIssueIDs = append(lock.WaitingIssueIDs, uuidToString(task.row.IssueID))
				lock.WaitingIssueIdentifiers = append(
					lock.WaitingIssueIdentifiers,
					service.IssueIdentifier(task.row.IssuePrefix, task.row.IssueNumber.Int32),
				)
			}
		}

		directoryLocks = append(directoryLocks, lock)
	}

	sort.Slice(directoryLocks, func(i, j int) bool {
		a, b := directoryLocks[i], directoryLocks[j]
		if len(a.WaitingIssueIDs) != len(b.WaitingIssueIDs) {
			return len(a.WaitingIssueIDs) > len(b.WaitingIssueIDs)
		}
		if a.ExecutionMode != b.ExecutionMode {
			return a.ExecutionMode == "in_place"
		}
		if a.Label != b.Label {
			return a.Label < b.Label
		}
		return a.LockKey < b.LockKey
	})

	writeJSON(w, http.StatusOK, WorkspaceRelayHealthResponse{
		Runtimes:       runtimeResp,
		DirectoryLocks: directoryLocks,
		Summary: RelayHealthSummary{
			OnlineRuntimes:        onlineRuntimes,
			TotalRuntimes:         len(runtimeResp),
			ActiveTasks:           activeTasks,
			WaitingDirectoryTasks: waitingDirectoryTasks,
			OrphanedRelays:        counts.OrphanedRelays,
			PendingB2Decisions:    counts.PendingB2Decisions,
		},
		ReleaseInfo: probeLocalDockReleaseInfo(resolveDockRuntimeHome()),
	})
}

func resolveDockRuntimeHome() string {
	if configured := strings.TrimSpace(os.Getenv("DOCK_RUNTIME_HOME")); configured != "" {
		return configured
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	home = strings.TrimSpace(home)
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "agentrelaydock")
}

func releaseBasename(target string) string {
	norm := strings.ReplaceAll(strings.TrimSpace(target), "\\", "/")
	name := strings.TrimSpace(basename(norm))
	if name == "" || name == "." || name == ".." || name == "/" {
		return ""
	}
	return name
}

func probeLocalDockReleaseInfo(runtimeHome string) *RelayHealthReleaseInfo {
	root := strings.TrimSpace(runtimeHome)
	if root == "" {
		return nil
	}

	currentTarget, err := os.Readlink(filepath.Join(root, "releases", "current"))
	if err != nil {
		return nil
	}
	currentRelease := releaseBasename(currentTarget)
	if currentRelease == "" {
		return nil
	}

	info := &RelayHealthReleaseInfo{
		CurrentRelease:  currentRelease,
		ActiveSandboxes: []string{},
	}

	if prevTarget, prevErr := os.Readlink(filepath.Join(root, "releases", "previous")); prevErr == nil {
		if prevRelease := releaseBasename(prevTarget); prevRelease != "" {
			info.PreviousRelease = prevRelease
		}
	}

	// Only decode short_commit/commit so manifest fields like source_dir and
	// lock_hash can never leak into the API response.
	if manifestBytes, manErr := os.ReadFile(filepath.Join(root, "releases", "current", "manifest.json")); manErr == nil {
		var manifest struct {
			ShortCommit string `json:"short_commit"`
			Commit      string `json:"commit"`
		}
		if jsonErr := json.Unmarshal(manifestBytes, &manifest); jsonErr == nil {
			if short := strings.TrimSpace(manifest.ShortCommit); short != "" {
				info.Commit = short
			} else if full := strings.TrimSpace(manifest.Commit); full != "" {
				info.Commit = full
			}
		}
	}

	if entries, dirErr := os.ReadDir(filepath.Join(root, "selfdev", "worktrees")); dirErr == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			name := entry.Name()
			if strings.HasPrefix(name, ".") {
				continue
			}
			info.ActiveSandboxes = append(info.ActiveSandboxes, name)
		}
		sort.Strings(info.ActiveSandboxes)
	}

	return info
}

func readRuntimeDaemonMaxConcurrentTasks(metadata []byte) *int {
	if len(metadata) == 0 {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(metadata, &m); err != nil {
		return nil
	}
	raw, ok := m["daemon_max_concurrent_tasks"]
	if !ok {
		return nil
	}
	var v int
	if err := json.Unmarshal(raw, &v); err != nil || v <= 0 {
		return nil
	}
	return &v
}

func relayHealthCLIVersionState(version string) (bool, string) {
	// Reuse the Quick Create gate so health reporting and runtime enforcement
	// cannot drift on dev-describe builds or minimum semver handling.
	err := agentpkg.CheckMinCLIVersion(version)
	if err == nil {
		return true, "ok"
	}
	if errors.Is(err, agentpkg.ErrCLIVersionTooOld) {
		return false, "too_old"
	}
	return false, "missing"
}

func cleanNormalizedPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	norm := strings.ReplaceAll(trimmed, "\\", "/")
	for strings.Contains(norm, "//") {
		norm = strings.ReplaceAll(norm, "//", "/")
	}
	if len(norm) > 1 {
		norm = strings.TrimRight(norm, "/")
	}
	return norm
}

func hashLockKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return "dir-" + hex.EncodeToString(sum[:5])
}

func looksLikeHostPath(raw string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if strings.HasPrefix(norm, "/") || strings.Contains(norm, "/") {
		return true
	}
	return len(norm) >= 2 && norm[1] == ':'
}

func buildRelayHealthLockLabel(
	workspaceID, taskID, rawLabel string,
	projectName *string,
	isOwner, hasHiddenHolder, isPrivate bool,
) string {
	if hasHiddenHolder {
		if projectName != nil && *projectName != "" {
			return *projectName
		}
		return "restricted"
	}

	candidate := strings.TrimSpace(rawLabel)
	// Non-owners and private projects never receive the runtime owner's folder
	// hierarchy: prefer the project title, or collapse any path to basename.
	if !isOwner || isPrivate {
		if projectName != nil && *projectName != "" {
			return *projectName
		}
		if candidate != "" {
			if looksLikeHostPath(candidate) {
				return basename(strings.ReplaceAll(candidate, "\\", "/"))
			}
			return candidate
		}
		return "restricted"
	}

	if candidate != "" {
		if looksLikeHostPath(candidate) {
			rel := relativeWorkDir(candidate, workspaceID, taskID)
			if rel != "" && !looksAbsoluteHostPath(rel) {
				return rel
			}
			return basename(strings.ReplaceAll(candidate, "\\", "/"))
		}
		return candidate
	}
	if projectName != nil && *projectName != "" {
		return *projectName
	}
	return "local_directory"
}

func looksAbsoluteHostPath(raw string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if strings.HasPrefix(norm, "/") {
		return true
	}
	return len(norm) >= 2 && norm[1] == ':'
}

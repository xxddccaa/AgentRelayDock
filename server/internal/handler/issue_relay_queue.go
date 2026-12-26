package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// RelayQueueItem is one entry in the workspace ordered 8+2 relay queue.
type RelayQueueItem struct {
	IssueID           string   `json:"issue_id"`
	IssueIdentifier   string   `json:"issue_identifier"`
	IssueTitle        string   `json:"issue_title"`
	IssueStatus       string   `json:"issue_status"`
	RelayRunID        string   `json:"relay_run_id"`
	Stage             string   `json:"stage"`
	PausedFromStage   *string  `json:"paused_from_stage"`
	Round             int32    `json:"round"`
	MaxTotalRounds    int32    `json:"max_total_rounds"`
	Position          int      `json:"position"`
	BlockedByIssueIDs []string `json:"blocked_by_issue_ids"`
	CanReorder        bool     `json:"can_reorder"`
	CanSkip           bool     `json:"can_skip"`
	PendingB2Count    int      `json:"pending_b2_count"`
	BlockedReason     *string  `json:"blocked_reason"`
}

// WorkspaceRelayQueueResponse is returned by GET /api/workspaces/{id}/relays/queue
// and POST /api/workspaces/{id}/relays/queue/reorder.
type WorkspaceRelayQueueResponse struct {
	Items []RelayQueueItem `json:"items"`
}

// ReorderWorkspaceRelayQueueRequest rewrites the linear blocked_by chain for
// the given reorderable relay issues.
type ReorderWorkspaceRelayQueueRequest struct {
	IssueIDs []string `json:"issue_ids"`
}

// SkipWorkspaceRelayQueueRequest pauses one blocked, failed, paused, or queued
// relay issue and reconnects its downstream queued relays to its predecessors.
type SkipWorkspaceRelayQueueRequest struct {
	IssueID string `json:"issue_id"`
}

// SkipWorkspaceRelayQueueResponse reports what skip changed alongside the fresh
// queue snapshot.
type SkipWorkspaceRelayQueueResponse struct {
	SkippedIssueID string           `json:"skipped_issue_id"`
	SkippedStage   string           `json:"skipped_stage"`
	ReconnectedIDs []string         `json:"reconnected_issue_ids"`
	ReleasedIDs    []string         `json:"released_issue_ids"`
	Items          []RelayQueueItem `json:"items"`
}

type queueEdge struct {
	issueID   [16]byte
	blockerID [16]byte
	via       string
}

func isRelayQueueActiveHead(stage string) bool {
	switch stage {
	case issuerelay.StageCoding, issuerelay.StageReviewing, issuerelay.StageB1Pending, issuerelay.StageFullTesting:
		return true
	default:
		return false
	}
}

func isClosedIssueStatus(status string) bool {
	return status == "done" || status == "cancelled"
}

func isRelayQueueReorderable(stage string) bool {
	switch stage {
	case issuerelay.StageQueuedDependency, issuerelay.StagePaused, issuerelay.StageFailed:
		return true
	default:
		return false
	}
}

func isRelayQueueSkippable(stage string) bool {
	switch stage {
	case issuerelay.StageQueuedDependency, issuerelay.StagePaused, issuerelay.StageFailed, issuerelay.StageB2Blocked:
		return true
	default:
		return false
	}
}

func queueStagePriority(stage string) int {
	switch stage {
	case issuerelay.StageCoding, issuerelay.StageReviewing, issuerelay.StageB1Pending, issuerelay.StageFullTesting:
		return 0
	case issuerelay.StageB2Blocked:
		return 1
	case issuerelay.StageQueuedDependency:
		return 2
	case issuerelay.StagePaused:
		return 3
	case issuerelay.StageFailed:
		return 4
	default:
		return 5
	}
}

func (h *Handler) buildWorkspaceRelayQueue(
	ctx context.Context,
	wsUUID pgtype.UUID,
	projectFilter pgtype.UUID,
	hidden projectaccess.Hidden,
) ([]RelayQueueItem, error) {
	runs, err := h.Queries.ListWorkspaceRelayRuns(ctx, db.ListWorkspaceRelayRunsParams{
		WorkspaceID:      wsUUID,
		HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		return nil, err
	}

	activeRows := make([]db.ListWorkspaceRelayRunsRow, 0, len(runs))
	allIssueIDs := make([]pgtype.UUID, 0, len(runs))
	for _, row := range runs {
		if row.IssueRelayRun.Stage == issuerelay.StageApproved {
			continue
		}
		if isClosedIssueStatus(row.IssueStatus) && !isRelayQueueActiveHead(row.IssueRelayRun.Stage) {
			continue
		}
		activeRows = append(activeRows, row)
		allIssueIDs = append(allIssueIDs, row.IssueRelayRun.IssueID)
	}
	if len(activeRows) == 0 {
		return []RelayQueueItem{}, nil
	}

	if projectFilter.Valid {
		projRows, err := h.Queries.ListIssueProjectIDs(ctx, allIssueIDs)
		if err != nil {
			return nil, err
		}
		allowed := make(map[[16]byte]struct{}, len(projRows))
		for _, pr := range projRows {
			if pr.ProjectID.Valid && pr.ProjectID.Bytes == projectFilter.Bytes {
				allowed[pr.ID.Bytes] = struct{}{}
			}
		}
		filtered := make([]db.ListWorkspaceRelayRunsRow, 0, len(activeRows))
		filteredIDs := make([]pgtype.UUID, 0, len(activeRows))
		for _, row := range activeRows {
			if _, ok := allowed[row.IssueRelayRun.IssueID.Bytes]; ok {
				filtered = append(filtered, row)
				filteredIDs = append(filteredIDs, row.IssueRelayRun.IssueID)
			}
		}
		activeRows = filtered
		allIssueIDs = filteredIDs
		if len(activeRows) == 0 {
			return []RelayQueueItem{}, nil
		}
	}

	runIDs := make([]pgtype.UUID, len(activeRows))
	for i, row := range activeRows {
		runIDs[i] = row.IssueRelayRun.ID
	}
	decisions, err := h.Queries.ListWorkspaceRelayDecisions(ctx, runIDs)
	if err != nil {
		return nil, err
	}
	pendingB2ByRun := make(map[[16]byte]int)
	for _, d := range decisions {
		if d.Category == issuerelay.CategoryB2 && d.Status == issuerelay.StatusPending {
			pendingB2ByRun[d.RelayRunID.Bytes]++
		}
	}

	blockedBy, _ := h.boardBlockersByIssue(ctx, wsUUID, allIssueIDs, nil, hidden)

	type node struct {
		row db.ListWorkspaceRelayRunsRow
		id  string
	}
	nodes := make(map[string]node, len(activeRows))
	for _, row := range activeRows {
		id := uuidToString(row.IssueRelayRun.IssueID)
		nodes[id] = node{row: row, id: id}
	}

	// Kahn topological sort restricted to the visible queue set.
	// Active heads are prioritized ahead of waiting/paused/failed runs among ready nodes.
	inDegree := make(map[string]int, len(nodes))
	dependents := make(map[string][]string, len(nodes))
	for id := range nodes {
		inDegree[id] = 0
	}
	for id := range nodes {
		seen := make(map[string]struct{})
		for _, blockerID := range blockedBy[id] {
			if blockerID == id {
				continue
			}
			if _, exists := nodes[blockerID]; !exists {
				continue
			}
			if _, dup := seen[blockerID]; dup {
				continue
			}
			seen[blockerID] = struct{}{}
			inDegree[id]++
			dependents[blockerID] = append(dependents[blockerID], id)
		}
	}

	lessNode := func(a, b string) bool {
		na := nodes[a].row
		nb := nodes[b].row
		pa := queueStagePriority(na.IssueRelayRun.Stage)
		pb := queueStagePriority(nb.IssueRelayRun.Stage)
		if pa != pb {
			return pa < pb
		}
		if na.IssueNumber != nb.IssueNumber {
			return na.IssueNumber < nb.IssueNumber
		}
		if !na.IssueRelayRun.CreatedAt.Time.Equal(nb.IssueRelayRun.CreatedAt.Time) {
			return na.IssueRelayRun.CreatedAt.Time.Before(nb.IssueRelayRun.CreatedAt.Time)
		}
		return a < b
	}

	ready := make([]string, 0, len(nodes))
	for id, deg := range inDegree {
		if deg == 0 {
			ready = append(ready, id)
		}
	}
	orderedIDs := make([]string, 0, len(nodes))
	visited := make(map[string]struct{}, len(nodes))
	for len(ready) > 0 {
		sort.Slice(ready, func(i, j int) bool { return lessNode(ready[i], ready[j]) })
		curr := ready[0]
		ready = ready[1:]
		if _, done := visited[curr]; done {
			continue
		}
		visited[curr] = struct{}{}
		orderedIDs = append(orderedIDs, curr)
		for _, dep := range dependents[curr] {
			inDegree[dep]--
			if inDegree[dep] == 0 {
				ready = append(ready, dep)
			}
		}
	}
	if len(orderedIDs) < len(nodes) {
		remaining := make([]string, 0, len(nodes)-len(orderedIDs))
		for id := range nodes {
			if _, done := visited[id]; !done {
				remaining = append(remaining, id)
			}
		}
		sort.Slice(remaining, func(i, j int) bool { return lessNode(remaining[i], remaining[j]) })
		orderedIDs = append(orderedIDs, remaining...)
	}

	items := make([]RelayQueueItem, 0, len(orderedIDs))
	for idx, id := range orderedIDs {
		row := nodes[id].row
		run := row.IssueRelayRun
		bList := blockedBy[id]
		if bList == nil {
			bList = []string{}
		}
		items = append(items, RelayQueueItem{
			IssueID:           id,
			IssueIdentifier:   service.IssueIdentifier(row.IssuePrefix, row.IssueNumber),
			IssueTitle:        row.IssueTitle,
			IssueStatus:       row.IssueStatus,
			RelayRunID:        uuidToString(run.ID),
			Stage:             run.Stage,
			PausedFromStage:   textToPtr(run.PausedFromStage),
			Round:             run.Round,
			MaxTotalRounds:    run.MaxTotalRounds,
			Position:          idx + 1,
			BlockedByIssueIDs: bList,
			CanReorder:        isRelayQueueReorderable(run.Stage),
			CanSkip:           isRelayQueueSkippable(run.Stage),
			PendingB2Count:    pendingB2ByRun[run.ID.Bytes],
			BlockedReason:     textToPtr(run.BlockedReason),
		})
	}
	return items, nil
}

// GetWorkspaceRelayQueue returns the ordered active and queued 8+2 relays in a
// workspace, optionally filtered by project_id.
func (h *Handler) GetWorkspaceRelayQueue(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	var projectFilter pgtype.UUID
	if rawProject := strings.TrimSpace(r.URL.Query().Get("project_id")); rawProject != "" {
		parsed, ok := parseUUIDOrBadRequest(w, rawProject, "project_id")
		if !ok {
			return
		}
		projectFilter = parsed
	}
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	items, err := h.buildWorkspaceRelayQueue(r.Context(), wsUUID, projectFilter, hidden)
	if err != nil {
		slog.Warn("get workspace relay queue failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay queue")
		return
	}
	writeJSON(w, http.StatusOK, WorkspaceRelayQueueResponse{Items: items})
}

func (h *Handler) relayQueueActor(r *http.Request) (string, pgtype.UUID) {
	userID := requestUserID(r)
	if agentID := strings.TrimSpace(r.Header.Get("X-Agent-ID")); agentID != "" && isMachineCredentialActor(r) {
		if parsed, err := parseUUIDSafe(agentID); err == nil {
			return "agent", parsed
		}
	}
	if parsed, err := parseUUIDSafe(userID); err == nil {
		return "member", parsed
	}
	return "member", pgtype.UUID{}
}

func parseUUIDSafe(s string) (pgtype.UUID, error) {
	var id pgtype.UUID
	err := id.Scan(strings.TrimSpace(s))
	return id, err
}

func loadWorkspaceQueueEdges(ctx context.Context, tx pgx.Tx, wsUUID pgtype.UUID) ([]queueEdge, error) {
	rows, err := tx.Query(ctx, `SELECT issue_id, blocker_issue_id, via FROM effective_issue_blocker WHERE workspace_id = $1`, wsUUID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var edges []queueEdge
	for rows.Next() {
		var issueID, blockerID pgtype.UUID
		var via string
		if err := rows.Scan(&issueID, &blockerID, &via); err != nil {
			return nil, err
		}
		edges = append(edges, queueEdge{
			issueID:   issueID.Bytes,
			blockerID: blockerID.Bytes,
			via:       via,
		})
	}
	return edges, rows.Err()
}

func hasCycleInEdgeSet(adj map[[16]byte][][16]byte, seeds [][16]byte) bool {
	// 0 = unvisited, 1 = visiting, 2 = done
	state := make(map[[16]byte]uint8, len(adj))
	var dfs func(u [16]byte) bool
	dfs = func(u [16]byte) bool {
		state[u] = 1
		for _, v := range adj[u] {
			switch state[v] {
			case 1:
				return true
			case 0:
				if dfs(v) {
					return true
				}
			}
		}
		state[u] = 2
		return false
	}
	for _, s := range seeds {
		if state[s] == 0 && dfs(s) {
			return true
		}
	}
	return false
}

// ReorderWorkspaceRelayQueue atomically rewrites the linear blocked_by chain
// for the supplied queued/paused/failed relay issues without disturbing active
// running heads.
func (h *Handler) ReorderWorkspaceRelayQueue(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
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
	var req ReorderWorkspaceRelayQueueRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if len(req.IssueIDs) == 0 {
		writeError(w, http.StatusBadRequest, "issue_ids is required")
		return
	}

	orderedUUIDs := make([]pgtype.UUID, 0, len(req.IssueIDs))
	inSet := make(map[[16]byte]struct{}, len(req.IssueIDs))
	for _, rawID := range req.IssueIDs {
		parsed, ok := parseUUIDOrBadRequest(w, rawID, "issue_ids")
		if !ok {
			return
		}
		if _, dup := inSet[parsed.Bytes]; dup {
			writeError(w, http.StatusBadRequest, "duplicate issue_id in issue_ids")
			return
		}
		inSet[parsed.Bytes] = struct{}{}
		orderedUUIDs = append(orderedUUIDs, parsed)
	}

	actorType, actorID := h.relayQueueActor(r)
	ctx := r.Context()
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start transaction")
		return
	}
	defer tx.Rollback(ctx)

	qtx := h.Queries.WithTx(tx)
	if err := qtx.LockIssueBlockerGraph(ctx, wsUUID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to lock blocker graph")
		return
	}

	issues := make([]db.Issue, len(orderedUUIDs))
	runs := make([]db.IssueRelayRun, len(orderedUUIDs))
	for i, id := range orderedUUIDs {
		issue, err := qtx.GetIssue(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && issue.WorkspaceID.Bytes != wsUUID.Bytes) {
			writeError(w, http.StatusNotFound, "issue not found in this workspace")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load issue")
			return
		}
		if !hidden.CanSeeProject(issue.ProjectID) {
			writeError(w, http.StatusNotFound, "issue not found in this workspace")
			return
		}
		run, err := qtx.GetIssueRelayRunByIssue(ctx, issue.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusConflict, "every issue must have an active relay run")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load relay run")
			return
		}
		if !isRelayQueueReorderable(run.Stage) {
			writeError(w, http.StatusConflict, "cannot reorder relay in stage "+run.Stage)
			return
		}
		issues[i] = issue
		runs[i] = run
	}

	existingEdges, err := loadWorkspaceQueueEdges(ctx, tx, wsUUID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load blocker graph")
		return
	}

	type edgePair struct {
		issueID   [16]byte
		blockerID [16]byte
	}
	existingManual := make(map[edgePair]struct{})
	hasInternalBlocker := make(map[[16]byte]bool, len(inSet))
	for _, e := range existingEdges {
		_, issueIn := inSet[e.issueID]
		_, blockerIn := inSet[e.blockerID]
		if issueIn && blockerIn {
			if e.via == "stage" {
				writeError(w, http.StatusConflict, "cannot reorder issues constrained by sibling stage order")
				return
			}
			hasInternalBlocker[e.issueID] = true
		}
		if e.via == "manual" {
			existingManual[edgePair{issueID: e.issueID, blockerID: e.blockerID}] = struct{}{}
		}
	}

	// Preserve anchor edges from outside S (for example an active running head)
	// by transferring external manual blockers from the previous head(s) of S to
	// the new head so reordering cannot jump past the active head.
	newHead := orderedUUIDs[0].Bytes
	desiredRemove := make(map[edgePair]struct{})
	desiredAdd := make(map[edgePair]struct{})

	for _, e := range existingEdges {
		if e.via != "manual" {
			continue
		}
		_, issueIn := inSet[e.issueID]
		_, blockerIn := inSet[e.blockerID]
		if issueIn && blockerIn {
			desiredRemove[edgePair{issueID: e.issueID, blockerID: e.blockerID}] = struct{}{}
			continue
		}
		if issueIn && !blockerIn && !hasInternalBlocker[e.issueID] && e.issueID != newHead {
			desiredRemove[edgePair{issueID: e.issueID, blockerID: e.blockerID}] = struct{}{}
			desiredAdd[edgePair{issueID: newHead, blockerID: e.blockerID}] = struct{}{}
		}
	}

	for i := 1; i < len(orderedUUIDs); i++ {
		desiredAdd[edgePair{issueID: orderedUUIDs[i].Bytes, blockerID: orderedUUIDs[i-1].Bytes}] = struct{}{}
	}

	// Normalize diffs so edges kept in place are neither deleted nor re-inserted.
	for pair := range desiredAdd {
		if _, wasRemoved := desiredRemove[pair]; wasRemoved {
			delete(desiredRemove, pair)
			delete(desiredAdd, pair)
			continue
		}
		if _, alreadyExists := existingManual[pair]; alreadyExists {
			delete(desiredAdd, pair)
		}
	}

	// Validate the proposed graph is cycle-free.
	adj := make(map[[16]byte][][16]byte, len(existingEdges)+len(desiredAdd))
	for _, e := range existingEdges {
		pair := edgePair{issueID: e.issueID, blockerID: e.blockerID}
		if e.via == "manual" {
			if _, drop := desiredRemove[pair]; drop {
				continue
			}
		}
		adj[e.issueID] = append(adj[e.issueID], e.blockerID)
	}
	for pair := range desiredAdd {
		adj[pair.issueID] = append(adj[pair.issueID], pair.blockerID)
	}
	seeds := make([][16]byte, len(orderedUUIDs))
	for i, id := range orderedUUIDs {
		seeds[i] = id.Bytes
	}
	if hasCycleInEdgeSet(adj, seeds) {
		writeError(w, http.StatusConflict, "reordering these issues would create a dependency cycle")
		return
	}

	changed := len(desiredRemove) > 0 || len(desiredAdd) > 0
	for pair := range desiredRemove {
		if err := qtx.RemoveIssueBlocker(ctx, db.RemoveIssueBlockerParams{
			WorkspaceID:    wsUUID,
			IssueID:        pgtype.UUID{Bytes: pair.issueID, Valid: true},
			BlockerIssueID: pgtype.UUID{Bytes: pair.blockerID, Valid: true},
		}); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to update blocker graph")
			return
		}
	}
	for pair := range desiredAdd {
		if err := service.AddIssueBlocker(
			ctx,
			qtx,
			wsUUID,
			pgtype.UUID{Bytes: pair.issueID, Valid: true},
			pgtype.UUID{Bytes: pair.blockerID, Valid: true},
			actorType,
			actorID,
		); err != nil {
			if errors.Is(err, service.ErrIssueBlockerSelf) || errors.Is(err, service.ErrIssueBlockerNotFound) {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to update blocker graph")
			return
		}
	}
	if changed {
		for _, id := range orderedUUIDs {
			if _, err := tx.Exec(ctx, `UPDATE issue SET revision = revision + 1, updated_at = clock_timestamp(), last_activity_at = clock_timestamp() WHERE id = $1 AND workspace_id = $2`, id, wsUUID); err != nil {
				writeError(w, http.StatusInternalServerError, "failed to update issue revision")
				return
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit queue reorder")
		return
	}

	if changed {
		for i := range issues {
			h.publishRelayUpdated(ctx, issues[i], runs[i])
		}
	}

	items, err := h.buildWorkspaceRelayQueue(ctx, wsUUID, pgtype.UUID{}, hidden)
	if err != nil {
		slog.Warn("reorder relay queue: reload queue failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay queue")
		return
	}
	writeJSON(w, http.StatusOK, WorkspaceRelayQueueResponse{Items: items})
}

// SkipWorkspaceRelayQueueItem safely pauses a queued, paused, failed, or
// b2_blocked relay (without resolving any pending B2 decision), reconnects its
// direct downstream queued relays to its predecessors, and immediately tries to
// release those downstream relays.
func (h *Handler) SkipWorkspaceRelayQueueItem(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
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
	var req SkipWorkspaceRelayQueueRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	targetUUID, ok := parseUUIDOrBadRequest(w, req.IssueID, "issue_id")
	if !ok {
		return
	}

	actorType, actorID := h.relayQueueActor(r)
	ctx := r.Context()
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start transaction")
		return
	}
	defer tx.Rollback(ctx)

	qtx := h.Queries.WithTx(tx)
	if err := qtx.LockIssueBlockerGraph(ctx, wsUUID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to lock blocker graph")
		return
	}

	targetIssue, err := qtx.GetIssue(ctx, targetUUID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && targetIssue.WorkspaceID.Bytes != wsUUID.Bytes) {
		writeError(w, http.StatusNotFound, "issue not found in this workspace")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load issue")
		return
	}
	if !hidden.CanSeeProject(targetIssue.ProjectID) {
		writeError(w, http.StatusNotFound, "issue not found in this workspace")
		return
	}

	targetRun, err := qtx.GetIssueRelayRunByIssue(ctx, targetIssue.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay run")
		return
	}
	if !isRelayQueueSkippable(targetRun.Stage) {
		writeError(w, http.StatusConflict, "cannot skip relay in stage "+targetRun.Stage)
		return
	}

	updatedTarget := targetRun
	if targetRun.Stage != issuerelay.StagePaused {
		row := tx.QueryRow(ctx, `
			UPDATE issue_relay_run
			SET paused_from_stage = stage,
				stage = 'paused',
				revision = revision + 1,
				updated_at = now()
			WHERE id = $1
			  AND revision = $2
			  AND stage IN ('queued_dependency', 'b2_blocked', 'failed')
			RETURNING id, workspace_id, issue_id, coder_agent_id, reviewer_agent_id, lead_agent_id,
				stage, round, max_context_rounds, max_total_rounds,
				focused_test_cmd, full_test_cmd, active_task_id, last_processed_task_id,
				pending_handoff_note, last_summary, blocked_reason, paused_from_stage,
				revision, created_by_user_id, created_at, updated_at,
				delivery_json, delivery_status, delivery_note, delivered_by_user_id, delivered_at
		`, targetRun.ID, targetRun.Revision)
		if err := row.Scan(
			&updatedTarget.ID, &updatedTarget.WorkspaceID, &updatedTarget.IssueID,
			&updatedTarget.CoderAgentID, &updatedTarget.ReviewerAgentID, &updatedTarget.LeadAgentID,
			&updatedTarget.Stage, &updatedTarget.Round, &updatedTarget.MaxContextRounds, &updatedTarget.MaxTotalRounds,
			&updatedTarget.FocusedTestCmd, &updatedTarget.FullTestCmd, &updatedTarget.ActiveTaskID, &updatedTarget.LastProcessedTaskID,
			&updatedTarget.PendingHandoffNote, &updatedTarget.LastSummary, &updatedTarget.BlockedReason, &updatedTarget.PausedFromStage,
			&updatedTarget.Revision, &updatedTarget.CreatedByUserID, &updatedTarget.CreatedAt, &updatedTarget.UpdatedAt,
			&updatedTarget.DeliveryJson, &updatedTarget.DeliveryStatus, &updatedTarget.DeliveryNote,
			&updatedTarget.DeliveredByUserID, &updatedTarget.DeliveredAt,
		); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				writeError(w, http.StatusConflict, "the relay changed while skipping; reload and retry")
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to pause skipped relay")
			return
		}
	}

	predecessors, err := qtx.ListIssueBlockers(ctx, db.ListIssueBlockersParams{
		WorkspaceID: wsUUID,
		IssueIds:    []pgtype.UUID{targetIssue.ID},
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load predecessors")
		return
	}

	dependents, err := qtx.ListIssueDependents(ctx, db.ListIssueDependentsParams{
		WorkspaceID: wsUUID,
		IssueID:     targetIssue.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load dependents")
		return
	}

	manualDepIDs := make([]pgtype.UUID, 0, len(dependents))
	for _, dep := range dependents {
		if dep.Via == "manual" && hidden.CanSeeProject(dep.ProjectID) {
			manualDepIDs = append(manualDepIDs, dep.ID)
		}
	}

	var queuedRuns []db.IssueRelayRun
	if len(manualDepIDs) > 0 {
		queuedRuns, err = qtx.ListQueuedIssueRelayRunsByIssueIDs(ctx, db.ListQueuedIssueRelayRunsByIssueIDsParams{
			WorkspaceID: wsUUID,
			IssueIds:    manualDepIDs,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load dependent queued relays")
			return
		}
	}

	reconnectedIDs := make([]string, 0, len(queuedRuns))
	for _, depRun := range queuedRuns {
		if err := qtx.RemoveIssueBlocker(ctx, db.RemoveIssueBlockerParams{
			WorkspaceID:    wsUUID,
			IssueID:        depRun.IssueID,
			BlockerIssueID: targetIssue.ID,
		}); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to detach skipped dependency")
			return
		}
		for _, pred := range predecessors {
			if pred.ID.Bytes == depRun.IssueID.Bytes {
				continue
			}
			if err := service.AddIssueBlocker(ctx, qtx, wsUUID, depRun.IssueID, pred.ID, actorType, actorID); err != nil {
				if !errors.Is(err, service.ErrIssueBlockerSelf) {
					writeError(w, http.StatusInternalServerError, "failed to reconnect predecessor dependency")
					return
				}
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE issue SET revision = revision + 1, updated_at = clock_timestamp(), last_activity_at = clock_timestamp() WHERE id = $1 AND workspace_id = $2`, depRun.IssueID, wsUUID); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to update dependent issue revision")
			return
		}
		reconnectedIDs = append(reconnectedIDs, uuidToString(depRun.IssueID))
	}

	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit skip")
		return
	}

	h.publishRelayUpdated(ctx, targetIssue, updatedTarget)

	releasedIDs := make([]string, 0, len(queuedRuns))
	for _, depRun := range queuedRuns {
		depIssue, loadErr := h.Queries.GetIssue(ctx, depRun.IssueID)
		if loadErr != nil {
			slog.Warn("skip relay queue: load dependent issue failed", "issue_id", uuidToString(depRun.IssueID), "error", loadErr)
			continue
		}
		released, relErr := h.releaseQueuedRelay(ctx, depIssue, depRun, depRun.CreatedByUserID)
		if relErr != nil {
			slog.Warn("skip relay queue: release dependent relay failed", "issue_id", uuidToString(depIssue.ID), "error", relErr)
			// The run may still have transitioned to coding before dispatch failed.
			if reloaded, found, err := h.loadIssueRelayRun(ctx, depIssue.ID); err == nil && found {
				released = reloaded
			}
		}
		h.publishRelayUpdated(ctx, depIssue, released)
		if released.Revision != depRun.Revision && released.Stage != issuerelay.StageQueuedDependency {
			releasedIDs = append(releasedIDs, uuidToString(depIssue.ID))
		}
	}

	items, err := h.buildWorkspaceRelayQueue(ctx, wsUUID, pgtype.UUID{}, hidden)
	if err != nil {
		slog.Warn("skip relay queue: reload queue failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay queue")
		return
	}
	writeJSON(w, http.StatusOK, SkipWorkspaceRelayQueueResponse{
		SkippedIssueID: uuidToString(targetIssue.ID),
		SkippedStage:   updatedTarget.Stage,
		ReconnectedIDs: reconnectedIDs,
		ReleasedIDs:    releasedIDs,
		Items:          items,
	})
}

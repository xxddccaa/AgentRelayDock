package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/inbox"
	"github.com/multica-ai/multica/server/internal/issuerelay"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// relayInboxType is the notification a blocked relay sends the people who can
// unblock it.
const (
	relayInboxType           = "relay_b2_blocked"
	relayBudgetExceededTitle = "Relay budget threshold exceeded"
	relayProtectedPathTitle  = "Protected path guardrail triggered"
	relayEnvMaxCostUSD       = "MULTICA_RELAY_MAX_COST_USD"
	relayEnvMaxDurationMin   = "MULTICA_RELAY_MAX_DURATION_MINUTES"
	relayEnvProtectedPaths   = "MULTICA_RELAY_PROTECTED_PATHS"
	relayDeferredPlanPrefix  = "[[RELAY_DEFERRED_PLAN]]\n"
)

// errRelayRunMoved reports that the run changed between computing a transition
// and acting on it.
var errRelayRunMoved = errors.New("relay run changed while dispatching")

// The two transitions a person can trigger on an existing decision share their
// CAS outcome between the HTTP route and the Lark card action: the decision may
// already have been settled by someone else, or the run may have moved under
// the decision. Both are conflicts the caller reports without retrying.
var (
	errRelayDecisionChanged = errors.New("relay decision changed while resolving")
	errRelayRunChanged      = errors.New("relay run changed while resolving")
)

// RelayRunResponse is the relay view clients render.
type RelayRunResponse struct {
	ID                string  `json:"id"`
	IssueID           string  `json:"issue_id"`
	CoderAgentID      string  `json:"coder_agent_id"`
	ReviewerAgentID   string  `json:"reviewer_agent_id"`
	LeadAgentID       *string `json:"lead_agent_id"`
	Stage             string  `json:"stage"`
	Round             int32   `json:"round"`
	MaxContextRounds  int32   `json:"max_context_rounds"`
	MaxTotalRounds    int32   `json:"max_total_rounds"`
	FocusedTestCmd    *string `json:"focused_test_cmd"`
	FullTestCmd       *string `json:"full_test_cmd"`
	ActiveTaskID      *string `json:"active_task_id"`
	PendingHandoff    *string `json:"pending_handoff_note"`
	LastSummary       *string `json:"last_summary"`
	BlockedReason     *string `json:"blocked_reason"`
	PausedFromStage   *string `json:"paused_from_stage"`
	Revision          int32   `json:"revision"`
	CreatedByUserID   string  `json:"created_by_user_id"`
	CreatedAt         string  `json:"created_at"`
	UpdatedAt         string  `json:"updated_at"`
	ForceFreshSession bool    `json:"force_fresh_session"`
	CanResume         bool    `json:"can_resume"`
	// WaitingOnBlockers lists the direct prerequisites a queued run still
	// waits on; empty for every other stage.
	WaitingOnBlockers []RelayWaitingBlocker `json:"waiting_on_blockers"`
	// Delivery is the structured Git card recorded on approval, null before
	// the run reaches it.
	Delivery *RelayDeliveryResponse `json:"delivery"`
	// ActiveTask anchors the run to the live task behind its working stage so a
	// person can find the branch and work dir to inspect; null when no task is
	// bound.
	ActiveTask *RelayActiveTaskResponse `json:"active_task"`
	Decisions  []RelayDecisionResponse  `json:"-"`
}

// RelayActiveTaskResponse is the troubleshooting anchor for a working run: the
// task, the agent and runtime executing it, and where it works.
type RelayActiveTaskResponse struct {
	ID         string  `json:"id"`
	Status     string  `json:"status"`
	AgentID    string  `json:"agent_id"`
	RuntimeID  string  `json:"runtime_id"`
	BranchName *string `json:"branch_name"`
	WorkDir    *string `json:"work_dir"`
	StartedAt  *string `json:"started_at"`
	CreatedAt  string  `json:"created_at"`
}

// RelayDeliveryResponse is the structured Git delivery card an approved relay
// run carries: what was committed, on which branch, which tests ran, and who
// confirmed or dismissed it.
type RelayDeliveryResponse struct {
	Status            string   `json:"status"`
	CommitSHA         string   `json:"commit_sha"`
	Branch            string   `json:"branch"`
	DiffStat          string   `json:"diff_stat"`
	DiffPreview       string   `json:"diff_preview,omitempty"`
	DirtyFiles        []string `json:"dirty_files"`
	TestSummary       string   `json:"test_summary"`
	Note              *string  `json:"note"`
	DeliveredByUserID *string  `json:"delivered_by_user_id"`
	DeliveredAt       *string  `json:"delivered_at"`
}

// RelayDecisionResponse is one B1/B2 record.
type RelayDecisionResponse struct {
	ID                  string          `json:"id"`
	RelayRunID          string          `json:"relay_run_id"`
	Round               int32           `json:"round"`
	Category            string          `json:"category"`
	Title               string          `json:"title"`
	ContextSummary      string          `json:"context_summary"`
	Options             json.RawMessage `json:"options"`
	Status              string          `json:"status"`
	DecisionSource      *string         `json:"decision_source"`
	ChosenOption        *string         `json:"chosen_option"`
	ResolutionNote      *string         `json:"resolution_note"`
	ResolvedByActorType *string         `json:"resolved_by_actor_type"`
	ResolvedByActorID   *string         `json:"resolved_by_actor_id"`
	CreatedAt           string          `json:"created_at"`
	ResolvedAt          *string         `json:"resolved_at"`
}

func relayRunResponse(run db.IssueRelayRun, decisions []db.IssueRelayDecision) RelayRunResponse {
	out := RelayRunResponse{
		ID:                uuidToString(run.ID),
		IssueID:           uuidToString(run.IssueID),
		CoderAgentID:      uuidToString(run.CoderAgentID),
		ReviewerAgentID:   uuidToString(run.ReviewerAgentID),
		LeadAgentID:       uuidToPtr(run.LeadAgentID),
		Stage:             run.Stage,
		Round:             run.Round,
		MaxContextRounds:  run.MaxContextRounds,
		MaxTotalRounds:    run.MaxTotalRounds,
		FocusedTestCmd:    textToPtr(run.FocusedTestCmd),
		FullTestCmd:       textToPtr(run.FullTestCmd),
		ActiveTaskID:      uuidToPtr(run.ActiveTaskID),
		PendingHandoff:    textToPtr(run.PendingHandoffNote),
		LastSummary:       textToPtr(run.LastSummary),
		BlockedReason:     textToPtr(run.BlockedReason),
		PausedFromStage:   textToPtr(run.PausedFromStage),
		Revision:          run.Revision,
		CreatedByUserID:   uuidToString(run.CreatedByUserID),
		CreatedAt:         timestampToString(run.CreatedAt),
		UpdatedAt:         timestampToString(run.UpdatedAt),
		ForceFreshSession: run.Stage == issuerelay.StageReviewing && issuerelay.FreshForReview(int(run.Round), int(run.MaxContextRounds)),
		CanResume:         relayCanResume(run),
		WaitingOnBlockers: []RelayWaitingBlocker{},
		Delivery:          relayDeliveryResponse(run),
		Decisions:         make([]RelayDecisionResponse, 0, len(decisions)),
	}
	for _, d := range decisions {
		out.Decisions = append(out.Decisions, relayDecisionResponse(d))
	}
	return out
}

// relayActiveTaskResponse renders one task row as the anchor a client links
// back to.
func relayActiveTaskResponse(task db.ListRelayActiveTasksByIDsRow) *RelayActiveTaskResponse {
	return &RelayActiveTaskResponse{
		ID:         uuidToString(task.ID),
		Status:     task.Status,
		AgentID:    uuidToString(task.AgentID),
		RuntimeID:  uuidToString(task.RuntimeID),
		BranchName: textToPtr(task.BranchName),
		WorkDir:    textToPtr(task.WorkDir),
		StartedAt:  timestampToPtr(task.StartedAt),
		CreatedAt:  timestampToString(task.CreatedAt),
	}
}

// relayActiveTasksByRun loads every bound task in one query and indexes it by
// run id. The boolean reports whether the lookup succeeded so callers can tell
// a missing task row (orphaned) apart from a transient DB error.
func (h *Handler) relayActiveTasksByRun(ctx context.Context, runs []db.IssueRelayRun) (map[string]*RelayActiveTaskResponse, bool) {
	taskIDs := make([]pgtype.UUID, 0, len(runs))
	for _, run := range runs {
		if run.ActiveTaskID.Valid {
			taskIDs = append(taskIDs, run.ActiveTaskID)
		}
	}
	if len(taskIDs) == 0 {
		return nil, true
	}
	tasks, err := h.Queries.ListRelayActiveTasksByIDs(ctx, taskIDs)
	if err != nil {
		slog.Warn("load relay active tasks failed", "task_count", len(taskIDs), "error", err)
		return nil, false
	}
	byTaskID := make(map[string]*RelayActiveTaskResponse, len(tasks))
	for _, task := range tasks {
		byTaskID[uuidToString(task.ID)] = relayActiveTaskResponse(task)
	}
	byRunID := make(map[string]*RelayActiveTaskResponse, len(runs))
	for _, run := range runs {
		if task := byTaskID[uuidToString(run.ActiveTaskID)]; task != nil {
			byRunID[uuidToString(run.ID)] = task
		}
	}
	return byRunID, true
}

// relayDeliveryResponse renders the stored delivery card. A run that never
// reached approval has neither a status nor a payload, which is the null card
// clients hide.
func relayDeliveryResponse(run db.IssueRelayRun) *RelayDeliveryResponse {
	if !run.DeliveryStatus.Valid && len(run.DeliveryJson) == 0 {
		return nil
	}
	out := &RelayDeliveryResponse{
		Status:            run.DeliveryStatus.String,
		DirtyFiles:        []string{},
		Note:              textToPtr(run.DeliveryNote),
		DeliveredByUserID: uuidToPtr(run.DeliveredByUserID),
		DeliveredAt:       timestampToPtr(run.DeliveredAt),
	}
	if len(run.DeliveryJson) > 0 {
		var payload issuerelay.Delivery
		if err := json.Unmarshal(run.DeliveryJson, &payload); err == nil {
			out.CommitSHA = payload.CommitSHA
			out.Branch = payload.Branch
			out.DiffStat = payload.DiffStat
			out.DiffPreview = payload.DiffPreview
			out.TestSummary = payload.TestSummary
			if len(payload.DirtyFiles) > 0 {
				out.DirtyFiles = payload.DirtyFiles
			}
		}
	}
	return out
}

// redactPrivateDeliveryDiffPreviews omits delivery.diff_preview whenever the
// issue belongs to a private project so source snippets never leave the DB on
// restricted project relays. Failures to resolve privacy fail closed.
func (h *Handler) redactPrivateDeliveryDiffPreviews(ctx context.Context, workspaceID pgtype.UUID, targets []*RelayRunResponse) {
	var issueIDs []pgtype.UUID
	for i := range targets {
		if targets[i] != nil && targets[i].Delivery != nil && targets[i].Delivery.DiffPreview != "" {
			if id, err := util.ParseUUID(targets[i].IssueID); err == nil {
				issueIDs = append(issueIDs, id)
			} else {
				targets[i].Delivery.DiffPreview = ""
			}
		}
	}
	if len(issueIDs) == 0 {
		return
	}
	clearAll := func() {
		for i := range targets {
			if targets[i] != nil && targets[i].Delivery != nil {
				targets[i].Delivery.DiffPreview = ""
			}
		}
	}
	privateIDs, err := h.Queries.ListPrivateProjectIDs(ctx, workspaceID)
	if err != nil {
		slog.Warn("relay delivery: list private projects failed; redacting diff previews", "workspace_id", uuidToString(workspaceID), "error", err)
		clearAll()
		return
	}
	if len(privateIDs) == 0 {
		return
	}
	privateSet := make(map[pgtype.UUID]struct{}, len(privateIDs))
	for _, id := range privateIDs {
		privateSet[id] = struct{}{}
	}
	rows, err := h.Queries.ListIssueProjectIDs(ctx, issueIDs)
	if err != nil {
		slog.Warn("relay delivery: load issue projects failed; redacting diff previews", "workspace_id", uuidToString(workspaceID), "error", err)
		clearAll()
		return
	}
	projectByIssue := make(map[string]pgtype.UUID, len(rows))
	for _, row := range rows {
		projectByIssue[uuidToString(row.ID)] = row.ProjectID
	}
	for i := range targets {
		if targets[i] == nil || targets[i].Delivery == nil || targets[i].Delivery.DiffPreview == "" {
			continue
		}
		projectID, found := projectByIssue[targets[i].IssueID]
		if !found {
			targets[i].Delivery.DiffPreview = ""
			continue
		}
		if _, isPrivate := privateSet[projectID]; isPrivate {
			targets[i].Delivery.DiffPreview = ""
		}
	}
}

func relayDecisionResponse(d db.IssueRelayDecision) RelayDecisionResponse {
	return RelayDecisionResponse{
		ID:                  uuidToString(d.ID),
		RelayRunID:          uuidToString(d.RelayRunID),
		Round:               d.Round,
		Category:            d.Category,
		Title:               d.Title,
		ContextSummary:      d.ContextSummary,
		Options:             json.RawMessage(d.OptionsJson),
		Status:              d.Status,
		DecisionSource:      textToPtr(d.DecisionSource),
		ChosenOption:        textToPtr(d.ChosenOption),
		ResolutionNote:      textToPtr(d.ResolutionNote),
		ResolvedByActorType: textToPtr(d.ResolvedByActorType),
		ResolvedByActorID:   uuidToPtr(d.ResolvedByActorID),
		CreatedAt:           timestampToString(d.CreatedAt),
		ResolvedAt:          timestampToPtr(d.ResolvedAt),
	}
}

// WorkspaceRelaySummary is one board row: the run, the issue it works on, and
// the decisions the overview panel renders without a second request.
type WorkspaceRelaySummary struct {
	RelayRunResponse
	IssueIdentifier   string                  `json:"issue_identifier"`
	IssueTitle        string                  `json:"issue_title"`
	IssueStatus       string                  `json:"issue_status"`
	ProjectID         *string                 `json:"project_id,omitempty"`
	ProjectTitle      *string                 `json:"project_title,omitempty"`
	PendingB2Count    int                     `json:"pending_b2_count"`
	PendingB2Decision *RelayDecisionResponse  `json:"pending_b2_decision"`
	B1Decisions       []RelayDecisionResponse `json:"b1_decisions"`
	BlockedByIssueIDs []string                `json:"blocked_by_issue_ids"`
}

// ListWorkspaceRelays returns every relay run the caller may see in a
// workspace, ordered with blocked red lines first.
func (h *Handler) ListWorkspaceRelays(w http.ResponseWriter, r *http.Request) {
	workspaceID := workspaceIDFromURL(r, "id")
	if _, ok := h.workspaceMember(w, r, workspaceID); !ok {
		return
	}
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	var stageFilter pgtype.Text
	if raw := strings.TrimSpace(r.URL.Query().Get("stage")); raw != "" {
		if !relayStageKnown(raw) {
			writeError(w, http.StatusBadRequest, "invalid stage")
			return
		}
		stageFilter = pgtype.Text{String: raw, Valid: true}
	}
	// A hidden private project must hide its relay rows and their decisions
	// exactly like a missing one; failing to resolve access fails closed.
	hidden, ok := h.requestHiddenProjects(w, r, workspaceID)
	if !ok {
		return
	}
	runs, err := h.Queries.ListWorkspaceRelayRuns(r.Context(), db.ListWorkspaceRelayRunsParams{
		WorkspaceID:      wsUUID,
		Stage:            stageFilter,
		HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		slog.Warn("list workspace relays failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list relays")
		return
	}
	decisions := []db.IssueRelayDecision{}
	if len(runs) > 0 {
		runIDs := make([]pgtype.UUID, len(runs))
		for i, row := range runs {
			runIDs[i] = row.IssueRelayRun.ID
		}
		decisions, err = h.Queries.ListWorkspaceRelayDecisions(r.Context(), runIDs)
		if err != nil {
			slog.Warn("list workspace relay decisions failed", "workspace_id", workspaceID, "error", err)
			writeError(w, http.StatusInternalServerError, "failed to list relays")
			return
		}
	}

	summaries := make([]WorkspaceRelaySummary, len(runs))
	byRun := make(map[string]*WorkspaceRelaySummary, len(runs))
	allIssueIDs := make([]pgtype.UUID, len(runs))
	queuedIssueIDs := make([]pgtype.UUID, 0, len(runs))
	for i, row := range runs {
		summaries[i] = WorkspaceRelaySummary{
			RelayRunResponse:  relayRunResponse(row.IssueRelayRun, nil),
			IssueIdentifier:   service.IssueIdentifier(row.IssuePrefix, row.IssueNumber),
			IssueTitle:        row.IssueTitle,
			IssueStatus:       row.IssueStatus,
			ProjectID:         uuidToPtr(row.ProjectID),
			ProjectTitle:      textToPtr(row.ProjectTitle),
			B1Decisions:       []RelayDecisionResponse{},
			BlockedByIssueIDs: []string{},
		}
		allIssueIDs[i] = row.IssueRelayRun.IssueID
		if relayShowsWaiting(row.IssueRelayRun) {
			queuedIssueIDs = append(queuedIssueIDs, row.IssueRelayRun.IssueID)
		}
		byRun[uuidToString(row.IssueRelayRun.ID)] = &summaries[i]
	}
	if len(allIssueIDs) > 0 {
		blockedBy, waiting := h.boardBlockersByIssue(r.Context(), wsUUID, allIssueIDs, queuedIssueIDs, hidden)
		for i, row := range runs {
			issueKey := uuidToString(row.IssueRelayRun.IssueID)
			if ids := blockedBy[issueKey]; len(ids) > 0 {
				summaries[i].BlockedByIssueIDs = ids
			}
			if !relayShowsWaiting(row.IssueRelayRun) {
				continue
			}
			// A batch with nothing to show for this issue keeps the empty
			// slice: a null list would fail the client schema for the board.
			if items := waiting[issueKey]; len(items) > 0 {
				summaries[i].WaitingOnBlockers = items
			}
		}
	}
	// Decisions arrive newest first, so the first pending B2 seen for a run is
	// the latest one to show in the queue.
	for _, d := range decisions {
		summary := byRun[uuidToString(d.RelayRunID)]
		if summary == nil {
			continue
		}
		decision := relayDecisionResponse(d)
		switch d.Category {
		case issuerelay.DecisionB2:
			if d.Status != issuerelay.StatusPending {
				continue
			}
			if isClosedIssueStatus(summary.IssueStatus) &&
				(summary.Stage == issuerelay.StagePaused || summary.Stage == issuerelay.StageApproved) {
				continue
			}
			summary.PendingB2Count++
			if summary.PendingB2Decision == nil {
				summary.PendingB2Decision = &decision
			}
		case issuerelay.DecisionB1:
			summary.B1Decisions = append(summary.B1Decisions, decision)
		}
	}
	boundRuns := make([]db.IssueRelayRun, len(runs))
	for i, row := range runs {
		boundRuns[i] = row.IssueRelayRun
	}
	active, activeOK := h.relayActiveTasksByRun(r.Context(), boundRuns)
	for i, row := range runs {
		var task *RelayActiveTaskResponse
		if active != nil {
			task = active[summaries[i].ID]
			summaries[i].ActiveTask = task
		}
		if activeOK {
			summaries[i].CanResume = relayCanResumeWithTask(row.IssueRelayRun, task, true)
		}
		if relayStageWorking(row.IssueRelayRun.Stage) && summaries[i].PendingB2Count > 0 {
			summaries[i].CanResume = false
		}
	}
	includeDiffPreview := strings.EqualFold(strings.TrimSpace(r.URL.Query().Get("include_diff_preview")), "true")
	if len(summaries) > 0 {
		if includeDiffPreview {
			targets := make([]*RelayRunResponse, len(summaries))
			for i := range summaries {
				targets[i] = &summaries[i].RelayRunResponse
			}
			h.redactPrivateDeliveryDiffPreviews(r.Context(), wsUUID, targets)
		} else {
			// Omit large diff previews from list payloads unless explicitly requested.
			for i := range summaries {
				if summaries[i].Delivery != nil {
					summaries[i].Delivery.DiffPreview = ""
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"relays": summaries})
}

// relayStageKnown reports whether stage is one the relay can hold, so an
// unknown filter is rejected instead of silently returning nothing.
func relayStageKnown(stage string) bool {
	switch stage {
	case issuerelay.StageCoding, issuerelay.StageReviewing, issuerelay.StageB1Pending,
		issuerelay.StageB2Blocked, issuerelay.StageFullTesting, issuerelay.StageApproved,
		issuerelay.StagePaused, issuerelay.StageFailed, issuerelay.StageQueuedDependency:
		return true
	}
	return false
}

// relayCanResume reports whether Resume has work to do: a paused, blocked or
// failed run, or a working stage left without a task after a dispatch failed
// between committing the transition and binding the new task.
func relayCanResume(run db.IssueRelayRun) bool {
	switch run.Stage {
	case issuerelay.StagePaused, issuerelay.StageB2Blocked, issuerelay.StageFailed, issuerelay.StageQueuedDependency:
		// A queued run resumes on demand: it rechecks its prerequisites and
		// releases when they are ready.
		return true
	}
	return relayStageWorking(run.Stage) && !run.ActiveTaskID.Valid
}

// relayStageWorking reports whether the stage has an agent that can be
// dispatched to work it.
func relayStageWorking(stage string) bool {
	switch stage {
	case issuerelay.StageCoding, issuerelay.StageReviewing, issuerelay.StageB1Pending, issuerelay.StageFullTesting:
		return true
	}
	return false
}

// relayCanResumeWithTask refines relayCanResume once the bound active task has
// been looked up. When the lookup succeeded and the task is missing or already
// terminal, a working stage is orphaned and can be resumed.
func relayCanResumeWithTask(run db.IssueRelayRun, task *RelayActiveTaskResponse, taskLookupOK bool) bool {
	if relayCanResume(run) {
		return true
	}
	return taskLookupOK && relayStageWorking(run.Stage) && (task == nil || !relayTaskStatusLive(task.Status))
}

func hasPendingB2Decision(decisions []db.IssueRelayDecision) bool {
	for _, d := range decisions {
		if strings.EqualFold(d.Category, issuerelay.DecisionB2) && d.Status == issuerelay.StatusPending {
			return true
		}
	}
	return false
}

// respondRelay writes the run and its decisions as {run, decisions}.
func (h *Handler) respondRelay(r *http.Request, w http.ResponseWriter, status int, run db.IssueRelayRun) {
	decisions, err := h.Queries.ListIssueRelayDecisionsByRun(r.Context(), run.ID)
	if err != nil {
		slog.Warn("list issue relay decisions failed", "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	resp := relayRunResponse(run, decisions)
	if active, activeOK := h.relayActiveTasksByRun(r.Context(), []db.IssueRelayRun{run}); activeOK {
		task := active[uuidToString(run.ID)]
		resp.ActiveTask = task
		resp.CanResume = relayCanResumeWithTask(run, task, true)
	}
	if relayStageWorking(run.Stage) && hasPendingB2Decision(decisions) {
		resp.CanResume = false
	}
	if relayShowsWaiting(run) {
		resp.WaitingOnBlockers = h.waitingBlockerResponsesForRequest(r, run)
	}
	h.redactPrivateDeliveryDiffPreviews(r.Context(), run.WorkspaceID, []*RelayRunResponse{&resp})
	writeJSON(w, status, map[string]any{"run": resp, "decisions": resp.Decisions})
}

// loadIssueRelayRun reads the run for issueID. ok is false with no error when
// the issue has never started a relay.
func (h *Handler) loadIssueRelayRun(ctx context.Context, issueID pgtype.UUID) (db.IssueRelayRun, bool, error) {
	run, err := h.Queries.GetIssueRelayRunByIssue(ctx, issueID)
	if errors.Is(err, pgx.ErrNoRows) {
		return db.IssueRelayRun{}, false, nil
	}
	if err != nil {
		return db.IssueRelayRun{}, false, err
	}
	return run, true, nil
}

// GetIssueRelay returns the issue's relay, or nulls before one starts.
func (h *Handler) GetIssueRelay(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		slog.Warn("get issue relay failed", "issue_id", uuidToString(issue.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeJSON(w, http.StatusOK, map[string]any{"run": nil, "decisions": []RelayDecisionResponse{}})
		return
	}
	h.respondRelay(r, w, http.StatusOK, run)
}

// StartIssueRelayRequest configures and starts the 8+2 relay on an issue.
// A nil test command means the caller omitted it; a management restart then
// keeps the stored one instead of silently dropping a safety gate.
type StartIssueRelayRequest struct {
	CoderAgentID    string  `json:"coder_agent_id"`
	ReviewerAgentID string  `json:"reviewer_agent_id"`
	LeadAgentID     string  `json:"lead_agent_id"`
	FocusedTestCmd  *string `json:"focused_test_cmd"`
	FullTestCmd     *string `json:"full_test_cmd"`
	// WaitForBlockers queues the relay until every direct prerequisite is
	// closed or approved instead of dispatching coding now. Absent keeps the
	// historical start behaviour.
	WaitForBlockers bool `json:"wait_for_blockers"`
}

// StartIssueRelay starts, restarts, or reconfigures the issue's relay and
// dispatches its first coding round.
func (h *Handler) StartIssueRelay(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	var req StartIssueRelayRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(req.CoderAgentID) == "" || strings.TrimSpace(req.ReviewerAgentID) == "" {
		writeError(w, http.StatusBadRequest, "coder_agent_id and reviewer_agent_id are required")
		return
	}
	agents, ok := h.validateRelayAgents(w, r, issue.WorkspaceID, req)
	if !ok {
		return
	}
	// Compare the resolved agents, not the raw strings: the same UUID can arrive
	// in a different case or spelling and must still be refused.
	if sameUUID(agents["coder"].ID, agents["reviewer"].ID) {
		writeError(w, http.StatusBadRequest, "coder and reviewer must be different agents")
		return
	}
	if lead, ok := agents["lead"]; ok {
		if sameUUID(lead.ID, agents["coder"].ID) {
			writeError(w, http.StatusBadRequest, "lead_agent_id must differ from coder_agent_id")
			return
		}
		if sameUUID(lead.ID, agents["reviewer"].ID) {
			writeError(w, http.StatusBadRequest, "lead_agent_id must differ from reviewer_agent_id")
			return
		}
	}
	userID, _ := requireUserID(w, r)
	actorUserID := parseUUID(userID)

	// The dependency queue is decided before the run exists: a start that waits
	// on unmet prerequisites lands in queued_dependency and dispatches nothing.
	var blockers []relayBlocker
	if req.WaitForBlockers {
		loaded, err := h.loadRelayBlockers(r.Context(), issue.WorkspaceID, issue.ID)
		if err != nil {
			slog.Warn("start issue relay: load blockers failed", "issue_id", uuidToString(issue.ID), "error", err)
			writeError(w, http.StatusInternalServerError, "failed to start relay")
			return
		}
		blockers = loaded
	}
	queueForBlockers := req.WaitForBlockers && !relayBlockersReady(blockers)
	startStage := issuerelay.StageCoding
	blockedReason := ""
	if queueForBlockers {
		startStage = issuerelay.StageQueuedDependency
		blockedReason = relayBlockedReason(blockers)
	}

	// A run that is still working a stage keeps its task; restarting it would
	// orphan that task, so a person pauses it first.
	existing, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if found && !relayStageRestartable(existing.Stage) {
		writeError(w, http.StatusConflict, "the relay is already running; pause it before restarting")
		return
	}
	if found && existing.ActiveTaskID.Valid && h.relayTaskLive(r.Context(), existing.ActiveTaskID) {
		writeError(w, http.StatusConflict, "the relay's run is still active; pause it before restarting")
		return
	}
	focusedTestCmd, fullTestCmd := "", ""
	if req.FocusedTestCmd != nil {
		focusedTestCmd = *req.FocusedTestCmd
	}
	if req.FullTestCmd != nil {
		fullTestCmd = *req.FullTestCmd
	}
	if found && isMachineCredentialActor(r) {
		// A pending red line is a question only a person can answer; a machine
		// restart would let the run past it. Restarting also keeps the stored
		// commands unless the caller sent new ones, so an omission cannot erase
		// the full-test gate the relay depends on.
		if _, err := h.Queries.GetLatestPendingIssueRelayDecision(r.Context(), existing.ID); err == nil {
			writeError(w, http.StatusConflict, "resolve the pending B2 decision before restarting")
			return
		} else if !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("start issue relay: load pending decision failed", "relay_run_id", uuidToString(existing.ID), "error", err)
			writeError(w, http.StatusInternalServerError, "failed to verify pending B2 decisions")
			return
		}
		if req.FocusedTestCmd == nil && existing.FocusedTestCmd.Valid {
			focusedTestCmd = existing.FocusedTestCmd.String
		}
		if req.FullTestCmd == nil && existing.FullTestCmd.Valid {
			fullTestCmd = existing.FullTestCmd.String
		}
	}

	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start relay")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	assignedIssue, err := qtx.SetIssueRelayIssueAgentAssignee(r.Context(), db.SetIssueRelayIssueAgentAssigneeParams{
		ID: issue.ID, WorkspaceID: issue.WorkspaceID, AssigneeID: agents["coder"].ID,
	})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		// A member owns the issue: keep that assignee. The relay still has its
		// own coder, but replacing a person would stop blocked notices from
		// reaching them.
	case err != nil:
		slog.Warn("start issue relay: bind assignee failed", "issue_id", uuidToString(issue.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to start relay")
		return
	default:
		issue = assignedIssue
	}
	// The dispatched task may name the prerequisites it continues from. The
	// pending note is persisted and returned by every relay read, so it keeps
	// the identity-free start note; per-viewer detail lives in
	// waiting_on_blockers.
	note := issuerelay.StartNote(issuerelay.DefaultMaxTotalRounds, focusedTestCmd)
	dispatchNote := note
	if req.WaitForBlockers && !queueForBlockers && len(blockers) > 0 {
		// Every prerequisite was already ready: start coding with their
		// deliveries as the coder's context instead of queueing.
		dispatchNote = issuerelay.StartNoteWithBlockers(issuerelay.DefaultMaxTotalRounds, focusedTestCmd,
			relayPrerequisiteContext(blockers, h.getIssuePrefix(r.Context(), issue.WorkspaceID)))
	}
	run, err := qtx.UpsertStartIssueRelayRun(r.Context(), db.UpsertStartIssueRelayRunParams{
		ID:                 dbid.NewV7(),
		WorkspaceID:        issue.WorkspaceID,
		IssueID:            issue.ID,
		CoderAgentID:       agents["coder"].ID,
		ReviewerAgentID:    agents["reviewer"].ID,
		LeadAgentID:        agentIDOrInvalid(agents["lead"]),
		Stage:              startStage,
		FocusedTestCmd:     textOrNull(focusedTestCmd),
		FullTestCmd:        textOrNull(fullTestCmd),
		PendingHandoffNote: textOrNull(note),
		BlockedReason:      textOrNull(blockedReason),
		CreatedByUserID:    actorUserID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusConflict, "the relay is already running; pause it before restarting")
		return
	}
	if err != nil {
		slog.Warn("start issue relay: upsert failed", "issue_id", uuidToString(issue.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to start relay")
		return
	}
	if err := qtx.ResolvePendingIssueRelayDecisionsByRun(r.Context(), db.ResolvePendingIssueRelayDecisionsByRunParams{
		RelayRunID:          run.ID,
		ResolutionNote:      "Relay restarted",
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
	}); err != nil {
		slog.Warn("start issue relay: settle decisions failed", "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to start relay")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start relay")
		return
	}

	if queueForBlockers {
		h.publishRelayUpdated(r.Context(), issue, run)
		h.respondRelay(r, w, http.StatusOK, run)
		return
	}

	if req.WaitForBlockers {
		// The relay verified the prerequisites above; an approved prerequisite
		// relay can still be an open issue, which the ordinary admission gate
		// would refuse.
		run, err = h.dispatchReleasedRelayStage(r.Context(), issue, run, actorUserID, dispatchNote)
	} else {
		run, err = h.dispatchRelayStage(r.Context(), issue, run, issuerelay.RoleCoder, false, dispatchNote, actorUserID)
	}
	if err != nil {
		h.writeRelayDispatchError(w, r, issue, run, err)
		return
	}
	h.publishRelayUpdated(r.Context(), issue, run)
	h.respondRelay(r, w, http.StatusOK, run)
}

// PauseIssueRelayRequest configures optional stop-loss behavior when pausing.
type PauseIssueRelayRequest struct {
	CancelActiveTask bool   `json:"cancel_active_task"`
	Reason           string `json:"reason"`
}

// BatchActionWorkspaceRelaysRequest pauses or resumes multiple workspace relays.
type BatchActionWorkspaceRelaysRequest struct {
	IssueIDs         []string `json:"issue_ids"`
	Action           string   `json:"action"`
	CancelActiveTask bool     `json:"cancel_active_task"`
	Reason           string   `json:"reason"`
}

// BatchActionWorkspaceRelayItemResult reports one issue's outcome in a batch relay action.
type BatchActionWorkspaceRelayItemResult struct {
	IssueID         string `json:"issue_id"`
	IssueIdentifier string `json:"issue_identifier,omitempty"`
	Stage           string `json:"stage,omitempty"`
	Code            string `json:"code,omitempty"`
	Message         string `json:"message,omitempty"`
}

// BatchActionWorkspaceRelaysResponse lists succeeded and failed per-issue outcomes.
type BatchActionWorkspaceRelaysResponse struct {
	Succeeded []BatchActionWorkspaceRelayItemResult `json:"succeeded"`
	Failed    []BatchActionWorkspaceRelayItemResult `json:"failed"`
}

type relayActionError struct {
	status      int
	code        string
	message     string
	dispatchErr error
	run         db.IssueRelayRun
}

// PauseIssueRelay pauses a working relay, remembering the stage to restore.
func (h *Handler) PauseIssueRelay(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	var req PauseIssueRelayRequest
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "invalid request body")
			return
		}
	}
	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	paused, err := h.pauseIssueRelayRun(r.Context(), issue, run, req)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusConflict, "the relay is not in a pausable stage; reload and retry")
		return
	}
	if err != nil {
		slog.Warn("pause issue relay failed", "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to pause relay")
		return
	}
	h.respondRelay(r, w, http.StatusOK, paused)
}

func (h *Handler) pauseIssueRelayRun(ctx context.Context, issue db.Issue, run db.IssueRelayRun, req PauseIssueRelayRequest) (db.IssueRelayRun, error) {
	var paused db.IssueRelayRun
	reason := strings.TrimSpace(req.Reason)
	if reason != "" {
		summary := clipText("Paused: "+reason, 600)
		tx, err := h.TxStarter.Begin(ctx)
		if err != nil {
			return run, err
		}
		defer tx.Rollback(ctx)
		qtx := h.Queries.WithTx(tx)
		paused, err = qtx.PauseIssueRelayRun(ctx, db.PauseIssueRelayRunParams{ID: run.ID, Revision: run.Revision})
		if err != nil {
			return run, err
		}
		// Keep paused_from_stage intact rather than routing through AdvanceIssueRelayRunWithRevision, which clears it.
		if _, err := tx.Exec(ctx, `UPDATE issue_relay_run SET last_summary = $2 WHERE id = $1`, paused.ID, summary); err != nil {
			return run, err
		}
		if err := tx.Commit(ctx); err != nil {
			return run, err
		}
		paused.LastSummary = textOrNull(summary)
	} else {
		var err error
		paused, err = h.Queries.PauseIssueRelayRun(ctx, db.PauseIssueRelayRunParams{ID: run.ID, Revision: run.Revision})
		if err != nil {
			return run, err
		}
	}

	// Default pause leaves the running task to finish and be ignored; opt-in
	// stop-loss cancels it after pause commits so the terminal callback sees
	// paused and does not overwrite paused_from_stage.
	if req.CancelActiveTask && run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		if _, err := h.TaskService.CancelTask(ctx, run.ActiveTaskID); err != nil {
			slog.Warn("pause issue relay: cancel active task failed",
				"relay_run_id", uuidToString(run.ID),
				"task_id", uuidToString(run.ActiveTaskID),
				"error", err,
			)
		}
	}
	h.publishRelayUpdated(ctx, issue, paused)
	return paused, nil
}

// BatchActionWorkspaceRelays pauses or resumes multiple workspace relays with
// per-issue visibility, state, and B2 redline checks.
func (h *Handler) BatchActionWorkspaceRelays(w http.ResponseWriter, r *http.Request) {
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
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	actorUserID := parseUUID(userID)

	var req BatchActionWorkspaceRelaysRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action != "pause" && action != "resume" {
		writeError(w, http.StatusBadRequest, `action must be "pause" or "resume"`)
		return
	}
	if len(req.IssueIDs) == 0 {
		writeError(w, http.StatusBadRequest, "issue_ids is required")
		return
	}

	ctx := r.Context()
	issuePrefix := h.getIssuePrefix(ctx, wsUUID)
	resp := BatchActionWorkspaceRelaysResponse{
		Succeeded: []BatchActionWorkspaceRelayItemResult{},
		Failed:    []BatchActionWorkspaceRelayItemResult{},
	}
	seen := make(map[string]struct{}, len(req.IssueIDs))
	for _, raw := range req.IssueIDs {
		rawID := strings.TrimSpace(raw)
		if _, dup := seen[rawID]; dup {
			continue
		}
		seen[rawID] = struct{}{}

		issueUUID, err := util.ParseUUID(rawID)
		if err != nil {
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID: rawID,
				Code:    "invalid_issue_id",
				Message: "invalid issue id",
			})
			continue
		}
		issue, err := h.Queries.GetIssue(ctx, issueUUID)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && (issue.WorkspaceID.Bytes != wsUUID.Bytes || !hidden.CanSeeProject(issue.ProjectID))) {
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID: rawID,
				Code:    "not_found",
				Message: "issue not found in this workspace",
			})
			continue
		}
		if err != nil {
			slog.Warn("batch relay action: load issue failed", "issue_id", rawID, "error", err)
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID: rawID,
				Code:    "internal_error",
				Message: "failed to load issue",
			})
			continue
		}

		canonicalID := uuidToString(issue.ID)
		identifier := service.IssueIdentifier(issuePrefix, issue.Number)
		run, found, err := h.loadIssueRelayRun(ctx, issue.ID)
		if err != nil {
			slog.Warn("batch relay action: load relay failed", "issue_id", canonicalID, "error", err)
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Code:            "internal_error",
				Message:         "failed to load relay",
			})
			continue
		}
		if !found {
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Code:            "relay_not_started",
				Message:         "relay not started",
			})
			continue
		}

		hasB2, b2Err := h.Queries.HasPendingB2IssueRelayDecision(ctx, run.ID)
		if b2Err != nil {
			slog.Warn("batch relay action: check pending B2 failed", "relay_run_id", uuidToString(run.ID), "error", b2Err)
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Code:            "internal_error",
				Message:         "failed to verify pending B2 decisions",
			})
			continue
		}
		if hasB2 {
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Code:            "b2_pending",
				Message:         "resolve the pending B2 decision before changing this relay",
			})
			continue
		}

		if action == "pause" {
			paused, pauseErr := h.pauseIssueRelayRun(ctx, issue, run, PauseIssueRelayRequest{
				CancelActiveTask: req.CancelActiveTask,
				Reason:           req.Reason,
			})
			if errors.Is(pauseErr, pgx.ErrNoRows) {
				resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
					IssueID:         canonicalID,
					IssueIdentifier: identifier,
					Code:            "conflict",
					Message:         "the relay is not in a pausable stage; reload and retry",
				})
				continue
			}
			if pauseErr != nil {
				slog.Warn("batch relay action: pause failed", "relay_run_id", uuidToString(run.ID), "error", pauseErr)
				resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
					IssueID:         canonicalID,
					IssueIdentifier: identifier,
					Code:            "internal_error",
					Message:         "failed to pause relay",
				})
				continue
			}
			resp.Succeeded = append(resp.Succeeded, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Stage:           paused.Stage,
			})
			continue
		}

		resumed, actErr := h.resumeIssueRelayRun(ctx, issue, run, actorUserID)
		if actErr != nil {
			code, msg := actErr.code, actErr.message
			if actErr.dispatchErr != nil {
				switch {
				case errors.Is(actErr.dispatchErr, service.ErrIssueInTriage):
					code = string(ReasonIssueInTriage)
					msg = "issue is in triage"
				case errors.Is(actErr.dispatchErr, service.ErrProjectAccessDenied):
					code = string(ReasonProjectAccessBlocked)
					msg = "project access denied"
				case errors.Is(actErr.dispatchErr, service.ErrDuplicatePendingTask):
					code = "conflict"
					msg = "the agent already has a pending run on this issue; wait for it or cancel it first"
				default:
					slog.Warn("batch relay action: dispatch failed", "issue_id", canonicalID, "relay_run_id", uuidToString(run.ID), "error", actErr.dispatchErr)
					code = "internal_error"
					msg = "failed to dispatch the relay's next run"
				}
			}
			resp.Failed = append(resp.Failed, BatchActionWorkspaceRelayItemResult{
				IssueID:         canonicalID,
				IssueIdentifier: identifier,
				Code:            code,
				Message:         msg,
			})
			continue
		}
		resp.Succeeded = append(resp.Succeeded, BatchActionWorkspaceRelayItemResult{
			IssueID:         canonicalID,
			IssueIdentifier: identifier,
			Stage:           resumed.Stage,
		})
	}

	writeJSON(w, http.StatusOK, resp)
}

// UpdateIssueRelayCommandsRequest changes the relay's test commands. A nil
// field keeps the stored command; an empty or blank one clears it.
type UpdateIssueRelayCommandsRequest struct {
	FocusedTestCmd *string `json:"focused_test_cmd"`
	FullTestCmd    *string `json:"full_test_cmd"`
}

// UpdateIssueRelayCommands replaces the relay's test commands without touching
// its round or stage, so a broken command can be fixed while the run is paused,
// blocked, failed or working instead of restarting it from round 1. An approved
// run is final.
func (h *Handler) UpdateIssueRelayCommands(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	var req UpdateIssueRelayCommandsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.FocusedTestCmd == nil && req.FullTestCmd == nil {
		writeError(w, http.StatusBadRequest, "focused_test_cmd or full_test_cmd is required")
		return
	}
	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	if run.Stage == issuerelay.StageApproved {
		writeError(w, http.StatusConflict, "the relay is approved; its commands can no longer change")
		return
	}
	// A full-test task still running was started with the stored command, so
	// its PASS or ENV_BLOCKED would be counted for a command that never ran.
	// Pausing does not stop that task and a resume keeps it, so a paused run is
	// refused for as long as its full-test task is live. The working stage
	// refuses on the active task alone, which also covers a task that is
	// terminal but whose result the relay has not read yet.
	if req.FullTestCmd != nil {
		fullTestRunning := run.Stage == issuerelay.StageFullTesting && run.ActiveTaskID.Valid
		pausedFullTestRunning := run.Stage == issuerelay.StagePaused &&
			run.PausedFromStage.String == issuerelay.StageFullTesting &&
			h.relayTaskLive(r.Context(), run.ActiveTaskID)
		if fullTestRunning || pausedFullTestRunning {
			writeError(w, http.StatusConflict, "full_test_cmd cannot be replaced while a full test is running; wait for that task to finish or cancel it")
			return
		}
	}
	if isMachineCredentialActor(r) {
		// A pending red line is a question only a person can answer; a machine
		// changing the commands under it would quietly remove the full-test
		// gate the person is being asked about.
		pending, err := h.Queries.GetLatestPendingIssueRelayDecision(r.Context(), run.ID)
		switch {
		case err == nil && pending.Category == issuerelay.DecisionB2:
			writeError(w, http.StatusConflict, "resolve the pending B2 decision before changing the relay's commands")
			return
		case err != nil && !errors.Is(err, pgx.ErrNoRows):
			slog.Warn("update issue relay commands: load pending decision failed", "relay_run_id", uuidToString(run.ID), "error", err)
			writeError(w, http.StatusInternalServerError, "failed to verify pending B2 decisions")
			return
		}
	}
	updated, err := h.Queries.UpdateIssueRelayCommands(r.Context(), db.UpdateIssueRelayCommandsParams{
		ID:             run.ID,
		SetFocused:     req.FocusedTestCmd != nil,
		FocusedTestCmd: relayCommandOrNull(req.FocusedTestCmd),
		SetFull:        req.FullTestCmd != nil,
		FullTestCmd:    relayCommandOrNull(req.FullTestCmd),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusConflict, "the relay was approved before its commands changed; reload and retry")
		return
	}
	if err != nil {
		slog.Warn("update issue relay commands failed", "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to update relay commands")
		return
	}
	h.publishRelayUpdated(r.Context(), issue, updated)
	h.respondRelay(r, w, http.StatusOK, updated)
}

// relayCommandOrNull maps a command the caller sent onto its column value:
// blank clears to NULL.
func relayCommandOrNull(cmd *string) pgtype.Text {
	if cmd == nil {
		return pgtype.Text{}
	}
	return textOrNull(*cmd)
}

// UpdateIssueRelayDeliveryRequest settles the structured delivery card of an
// approved run.
type UpdateIssueRelayDeliveryRequest struct {
	Action    string `json:"action"`
	Note      string `json:"note"`
	CommitSHA string `json:"commit_sha"`
}

// UpdateIssueRelayDelivery records a person's confirmation or dismissal of an
// approved relay's delivery card. Signing off the handoff is a human act: the
// route is mounted behind RequireHumanActor, and the machine credential is
// refused again here so a router change cannot silently expose it.
func (h *Handler) UpdateIssueRelayDelivery(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	var req UpdateIssueRelayDeliveryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	var status string
	switch strings.TrimSpace(req.Action) {
	case "mark_delivered":
		status = issuerelay.DeliveryDelivered
	case "dismiss":
		status = issuerelay.DeliveryDismissed
	default:
		writeError(w, http.StatusBadRequest, `action must be "mark_delivered" or "dismiss"`)
		return
	}
	req.Note = strings.TrimSpace(req.Note)
	req.CommitSHA = strings.TrimSpace(req.CommitSHA)
	if len([]rune(req.Note)) > 2000 {
		writeError(w, http.StatusBadRequest, "note is too long")
		return
	}
	if len(req.CommitSHA) > 128 {
		writeError(w, http.StatusBadRequest, "commit_sha is too long")
		return
	}
	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		slog.Warn("update issue relay delivery: load run failed", "issue_id", uuidToString(issue.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	if run.Stage != issuerelay.StageApproved {
		writeError(w, http.StatusConflict, "the delivery card can only be settled once the relay is approved")
		return
	}
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	updated, err := h.settleIssueRelayDelivery(r.Context(), issue, run, status, req.Note, req.CommitSHA, parseUUID(userID))
	switch {
	case errors.Is(err, errRelayRunChanged):
		writeError(w, http.StatusConflict, "the relay is no longer approved; reload and retry")
		return
	case err != nil:
		slog.Warn("update issue relay delivery failed", "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to update the delivery card")
		return
	}
	h.respondRelay(r, w, http.StatusOK, updated)
}

// settleIssueRelayDelivery records a person's confirmation or dismissal of an
// approved run's delivery card. Shared by the HTTP route and the Lark card
// action so both attribute the same delivered_by_user_id.
func (h *Handler) settleIssueRelayDelivery(ctx context.Context, issue db.Issue, run db.IssueRelayRun, status, note, commitSHA string, userID pgtype.UUID) (db.IssueRelayRun, error) {
	updated, err := h.Queries.SetIssueRelayDeliveryReview(ctx, db.SetIssueRelayDeliveryReviewParams{
		Status:            pgtype.Text{String: status, Valid: true},
		Note:              textOrNull(note),
		CommitSha:         textOrNull(commitSHA),
		DeliveredByUserID: userID,
		ID:                run.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	h.publishRelayUpdated(ctx, issue, updated)
	return updated, nil
}

// settleIssueRelayDeliveryIfPending is the card-driven CAS: it matches only the
// exact approved revision the button was rendered for and only while delivery
// is still pending review. A competing click or a card from an earlier
// delivery (a restart keeps the run id but bumps revision) matches no row, so
// it cannot overwrite the winner. HTTP keeps its explicit edit semantics in
// settleIssueRelayDelivery above.
func (h *Handler) settleIssueRelayDeliveryIfPending(ctx context.Context, issue db.Issue, run db.IssueRelayRun, revision int32, status string, userID pgtype.UUID) (db.IssueRelayRun, error) {
	updated, err := h.Queries.SetIssueRelayDeliveryReviewIfPending(ctx, db.SetIssueRelayDeliveryReviewIfPendingParams{
		Status:            pgtype.Text{String: status, Valid: true},
		DeliveredByUserID: userID,
		ID:                run.ID,
		Revision:          revision,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	h.publishRelayUpdated(ctx, issue, updated)
	return updated, nil
}

// relayDeliveryPayload serializes the delivery card a transition records. Only
// an approval carries one; any other stage clears the fields so a card cannot
// outlive the approval that produced it. An approval without metadata still
// records an empty pending card, which is what gives a person a confirmation
// entry point after a run that skipped the full test.
//
// An approval reached through a decision (a lead's APPROVE_AS_IS, a person's
// accept of a blocked B2) has no task of its own carrying the payload: its plan
// records the approval alone. The coder's full-test report already named the
// commit, branch and diff, so that submission is read back before falling back
// to the empty card.
func (h *Handler) relayDeliveryPayload(ctx context.Context, q *db.Queries, run db.IssueRelayRun, plan issuerelay.Plan) ([]byte, pgtype.Text) {
	if plan.Stage != issuerelay.StageApproved {
		return nil, pgtype.Text{}
	}
	delivery := plan.Delivery
	if delivery == nil || delivery.IsZero() {
		delivery = h.relaySubmittedDelivery(ctx, q, run.ID)
	}
	payload := []byte("{}")
	if delivery != nil && !delivery.IsZero() {
		if encoded, err := json.Marshal(delivery); err == nil {
			payload = encoded
		}
	}
	return payload, pgtype.Text{String: issuerelay.DeliveryPendingReview, Valid: true}
}

// relaySubmittedDelivery reads the Git metadata of the run's latest full-test
// submission. An absent, undecodable or metadata-free row yields nil, which
// leaves the approval with its empty card.
func (h *Handler) relaySubmittedDelivery(ctx context.Context, q *db.Queries, runID pgtype.UUID) *issuerelay.Delivery {
	submission, err := q.GetLatestIssueRelaySubmissionByRunAndStage(ctx, db.GetLatestIssueRelaySubmissionByRunAndStageParams{
		RelayRunID: runID,
		Stage:      issuerelay.StageFullTesting,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		slog.Warn("relay delivery: load the full-test submission failed", "relay_run_id", uuidToString(runID), "error", err)
		return nil
	}
	var payload issuerelay.FullTestSubmission
	if json.Unmarshal(submission.PayloadJson, &payload) != nil {
		return nil
	}
	normalized, err := payload.Normalize()
	if err != nil {
		return nil
	}
	delivery := normalized.Delivery()
	if delivery.IsZero() {
		return nil
	}
	return &delivery
}

// ResumeIssueRelay restores a paused run, or reopens a blocked or failed one,
// and dispatches its work stage again when no live task covers it.
func (h *Handler) ResumeIssueRelay(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	userID, _ := requireUserID(w, r)
	actorUserID := parseUUID(userID)

	resumed, actErr := h.resumeIssueRelayRun(r.Context(), issue, run, actorUserID)
	if actErr != nil {
		if actErr.dispatchErr != nil {
			h.writeRelayDispatchError(w, r, issue, actErr.run, actErr.dispatchErr)
			return
		}
		writeError(w, actErr.status, actErr.message)
		return
	}
	h.respondRelay(r, w, http.StatusOK, resumed)
}

func (h *Handler) resumeIssueRelayRun(ctx context.Context, issue db.Issue, run db.IssueRelayRun, actorUserID pgtype.UUID) (db.IssueRelayRun, *relayActionError) {
	switch run.Stage {
	case issuerelay.StagePaused:
		return h.resumePausedRelayRun(ctx, issue, run, actorUserID)
	case issuerelay.StageQueuedDependency:
		// Resume on a queued run is a recheck: it releases when the
		// prerequisites are ready and otherwise stays queued.
		released, releaseErr := h.releaseQueuedRelay(ctx, issue, run, actorUserID)
		if releaseErr != nil {
			return released, &relayActionError{dispatchErr: releaseErr, run: released}
		}
		h.publishRelayUpdated(ctx, issue, released)
		return released, nil
	case issuerelay.StageB2Blocked:
		// A pending red line is a question only a person can answer; resuming
		// around it would leave the run guessing. The decision endpoint is the
		// way forward while one exists.
		if _, err := h.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID); err == nil {
			return run, &relayActionError{status: http.StatusConflict, code: "b2_pending", message: "resolve the pending B2 decision to resume"}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			slog.Warn("resume issue relay: load pending decision failed", "relay_run_id", uuidToString(run.ID), "error", err)
			return run, &relayActionError{status: http.StatusInternalServerError, code: "internal_error", message: "failed to resume relay"}
		}
		return h.reopenRelayStageRun(ctx, issue, run, actorUserID)
	case issuerelay.StageFailed:
		return h.reopenRelayStageRun(ctx, issue, run, actorUserID)
	default:
		if !relayStageWorking(run.Stage) {
			return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay is not paused or blocked"}
		}
		if hasB2, b2Err := h.Queries.HasPendingB2IssueRelayDecision(ctx, run.ID); b2Err != nil {
			slog.Warn("resume issue relay: load pending B2 decision failed", "relay_run_id", uuidToString(run.ID), "error", b2Err)
			return run, &relayActionError{status: http.StatusInternalServerError, code: "internal_error", message: "failed to resume relay"}
		} else if hasB2 {
			return run, &relayActionError{status: http.StatusConflict, code: "b2_pending", message: "resolve the pending B2 decision to resume"}
		}
		if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
			return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay is not paused or blocked"}
		}
		role, fresh := issuerelay.ResumeStage(run.Stage, int(run.Round), int(run.MaxContextRounds))
		if role == issuerelay.RoleNone {
			return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay is not paused or blocked"}
		}
		// Claim the orphaned working stage under revision CAS before
		// dispatching so any dead active_task_id is cleared and concurrent
		// resume/sweep calls cannot both dispatch the stage.
		claimed, clearErr := h.Queries.ClearOrphanedIssueRelayActiveTask(ctx, db.ClearOrphanedIssueRelayActiveTaskParams{
			ID:                   run.ID,
			Revision:             run.Revision,
			ExpectedActiveTaskID: run.ActiveTaskID,
		})
		if errors.Is(clearErr, pgx.ErrNoRows) {
			return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay changed while resuming; reload and retry"}
		}
		if clearErr != nil {
			slog.Warn("resume issue relay: clear orphaned active task failed", "relay_run_id", uuidToString(run.ID), "error", clearErr)
			return run, &relayActionError{status: http.StatusInternalServerError, code: "internal_error", message: "failed to resume relay"}
		}
		dispatched, dispatchErr := h.dispatchRelayStage(ctx, issue, claimed, role, fresh, h.relayStageResumeNote(ctx, claimed, role), actorUserID)
		if dispatchErr != nil && !errors.Is(dispatchErr, errRelayRunMoved) {
			return dispatched, &relayActionError{dispatchErr: dispatchErr, run: dispatched}
		}
		h.publishRelayUpdated(ctx, issue, dispatched)
		return dispatched, nil
	}
}

// resumePausedRelayRun restores the stage recorded before the pause.
func (h *Handler) resumePausedRelayRun(ctx context.Context, issue db.Issue, run db.IssueRelayRun, actorUserID pgtype.UUID) (db.IssueRelayRun, *relayActionError) {
	clearActive := run.ActiveTaskID.Valid && !h.relayTaskLive(ctx, run.ActiveTaskID)
	resumed, err := h.Queries.ResumeIssueRelayRun(ctx, db.ResumeIssueRelayRunParams{
		ID: run.ID, Revision: run.Revision, ClearActive: clearActive,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay changed while resuming; reload and retry"}
	}
	if err != nil {
		slog.Warn("resume issue relay failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, &relayActionError{status: http.StatusInternalServerError, code: "internal_error", message: "failed to resume relay"}
	}
	if resumed.Stage == issuerelay.StageQueuedDependency {
		// A pause taken while queued restores the queue; resuming then means
		// rechecking the prerequisites, not dispatching a task.
		released, releaseErr := h.releaseQueuedRelay(ctx, issue, resumed, actorUserID)
		if releaseErr != nil {
			return released, &relayActionError{dispatchErr: releaseErr, run: released}
		}
		h.publishRelayUpdated(ctx, issue, released)
		return released, nil
	}
	role, fresh := issuerelay.ResumeStage(resumed.Stage, int(resumed.Round), int(resumed.MaxContextRounds))
	live := resumed.ActiveTaskID.Valid && !clearActive && h.relayTaskLive(ctx, resumed.ActiveTaskID)
	if role != issuerelay.RoleNone && !live {
		if fresh {
			// A pause that lands between rounds leaves no note; rebuild the one
			// the stage would have carried.
			resumed, err = h.dispatchRelayStage(ctx, issue, resumed, role, fresh, h.relayStageResumeNote(ctx, resumed, role), actorUserID)
			if err != nil && !errors.Is(err, errRelayRunMoved) {
				return resumed, &relayActionError{dispatchErr: err, run: resumed}
			}
		} else if note := h.relayStageResumeNote(ctx, resumed, role); note != "" {
			resumed, err = h.dispatchRelayStage(ctx, issue, resumed, role, false, note, actorUserID)
			if err != nil && !errors.Is(err, errRelayRunMoved) {
				return resumed, &relayActionError{dispatchErr: err, run: resumed}
			}
		}
	}
	h.publishRelayUpdated(ctx, issue, resumed)
	return resumed, nil
}

// reopenRelayStageRun moves a blocked or failed run back into the stage it was
// working and dispatches that stage's agent again.
func (h *Handler) reopenRelayStageRun(ctx context.Context, issue db.Issue, run db.IssueRelayRun, actorUserID pgtype.UUID) (db.IssueRelayRun, *relayActionError) {
	clearActive := run.ActiveTaskID.Valid && !h.relayTaskLive(ctx, run.ActiveTaskID)
	target := h.relayResumeTarget(ctx, run)
	reopened, err := h.Queries.ReopenIssueRelayStage(ctx, db.ReopenIssueRelayStageParams{
		ID:          run.ID,
		Revision:    run.Revision,
		Stage:       target,
		ClearActive: clearActive,
		Stages:      []string{issuerelay.StageB2Blocked, issuerelay.StageFailed},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, &relayActionError{status: http.StatusConflict, code: "conflict", message: "the relay changed while resuming; reload and retry"}
	}
	if err != nil {
		slog.Warn("reopen issue relay failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, &relayActionError{status: http.StatusInternalServerError, code: "internal_error", message: "failed to resume relay"}
	}
	role, fresh := issuerelay.ResumeStage(reopened.Stage, int(reopened.Round), int(reopened.MaxContextRounds))
	live := reopened.ActiveTaskID.Valid && !clearActive && h.relayTaskLive(ctx, reopened.ActiveTaskID)
	if role != issuerelay.RoleNone && !live {
		dispatched, dispatchErr := h.dispatchRelayStage(ctx, issue, reopened, role, fresh, h.relayStageResumeNote(ctx, reopened, role), actorUserID)
		if dispatchErr != nil && !errors.Is(dispatchErr, errRelayRunMoved) {
			return dispatched, &relayActionError{dispatchErr: dispatchErr, run: dispatched}
		}
		reopened = dispatched
	}
	h.publishRelayUpdated(ctx, issue, reopened)
	return reopened, nil
}

// relayResumeTarget names the work stage a blocked or failed run reopens into.
// A pause records its stage, so that is authoritative. Without it, the last
// processed task identifies the role, and the handoff note separates the
// coder's coding stage from the full-test stage. Coding is the safe default.
func (h *Handler) relayResumeTarget(ctx context.Context, run db.IssueRelayRun) string {
	if run.PausedFromStage.Valid {
		switch run.PausedFromStage.String {
		case issuerelay.StageCoding, issuerelay.StageReviewing, issuerelay.StageB1Pending, issuerelay.StageFullTesting:
			return run.PausedFromStage.String
		}
	}
	if run.LastProcessedTaskID.Valid {
		if task, err := h.Queries.GetAgentTask(ctx, run.LastProcessedTaskID); err == nil {
			switch {
			case sameUUID(task.AgentID, run.ReviewerAgentID):
				return issuerelay.StageReviewing
			case sameUUID(task.AgentID, run.LeadAgentID):
				return issuerelay.StageB1Pending
			case sameUUID(task.AgentID, run.CoderAgentID):
				if relayNoteMentionsFullTest(task.HandoffNote.String) {
					return issuerelay.StageFullTesting
				}
				return issuerelay.StageCoding
			}
		}
	}
	return issuerelay.StageCoding
}

// ResolveIssueRelayDecisionRequest settles a B2, or overrides a decided B1.
type ResolveIssueRelayDecisionRequest struct {
	ChosenOption   string `json:"chosen_option"`
	ResolutionNote string `json:"resolution_note"`
	Override       bool   `json:"override"`
	// AcceptApproved settles a pending B2 by approving the run where it stands,
	// without a further coding round.
	AcceptApproved bool `json:"accept_approved"`
}

// acceptAsIsOption is what a B2 accepted without a named option records.
const acceptAsIsOption = "approve_as_is"

// ResolveIssueRelayDecision records a human decision and dispatches the coder
// with it.
//
// The next round is round+1. When that passes max_total_rounds — the usual case
// for a B2 raised because the budget ran out — the budget grows by exactly that
// one round. A person has just spent their judgment on this decision, so the
// run must be able to act on it instead of re-blocking before the coder starts.
func (h *Handler) ResolveIssueRelayDecision(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	decisionID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "decisionId"), "decision id")
	if !ok {
		return
	}
	var req ResolveIssueRelayDecisionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	req.ChosenOption = strings.TrimSpace(req.ChosenOption)
	if req.AcceptApproved && req.ChosenOption == "" {
		req.ChosenOption = acceptAsIsOption
	}
	if req.ChosenOption == "" {
		writeError(w, http.StatusBadRequest, "chosen_option is required")
		return
	}
	if len(req.ChosenOption) > 64 {
		writeError(w, http.StatusBadRequest, "chosen_option is too long")
		return
	}

	run, found, err := h.loadIssueRelayRun(r.Context(), issue.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load relay")
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "relay not started")
		return
	}
	decision, err := h.Queries.GetIssueRelayDecisionByID(r.Context(), decisionID)
	if err != nil || !sameUUID(decision.RelayRunID, run.ID) {
		writeError(w, http.StatusNotFound, "decision not found")
		return
	}

	if req.AcceptApproved {
		switch {
		case req.Override:
			writeError(w, http.StatusBadRequest, "accept_approved cannot be combined with override")
			return
		case decision.Category != issuerelay.DecisionB2:
			writeError(w, http.StatusConflict, "only a B2 decision can be accepted as-is")
			return
		case decision.Status != issuerelay.StatusPending:
			writeError(w, http.StatusConflict, "this decision is already resolved")
			return
		}
	}

	// A pending decision is resolved; a decided B1 is overridden by a person who
	// disagrees with the lead's call. A settled B2 is final — overriding the
	// red line a person already answered would let one member reverse another
	// without a trace of who did what.
	fromStatus, newStatus := issuerelay.StatusPending, issuerelay.StatusResolved
	if decision.Status != issuerelay.StatusPending {
		if !req.Override || decision.Category != issuerelay.DecisionB1 || decision.Status != issuerelay.StatusResolved {
			writeError(w, http.StatusConflict, "this decision is already resolved")
			return
		}
		fromStatus, newStatus = issuerelay.StatusResolved, issuerelay.StatusOverridden
	}
	if !decisionResolvableStage(run.Stage) {
		writeError(w, http.StatusConflict, "the relay is not waiting on a decision")
		return
	}

	userID, _ := requireUserID(w, r)
	actorUserID := parseUUID(userID)

	if req.AcceptApproved {
		h.acceptIssueRelayDecisionAsIs(w, r, issue, run, decision, req, actorUserID)
		return
	}

	advanced, err := h.applyIssueRelayDecisionChoice(r.Context(), issue, run, decision, fromStatus, newStatus, req.ChosenOption, req.ResolutionNote, actorUserID)
	switch {
	case errors.Is(err, errRelayDecisionChanged):
		writeError(w, http.StatusConflict, "this decision changed while resolving; reload and retry")
		return
	case errors.Is(err, errRelayRunChanged):
		writeError(w, http.StatusConflict, "the relay changed while resolving; reload and retry")
		return
	case err != nil:
		slog.Warn("resolve issue relay decision failed", "decision_id", uuidToString(decision.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to resolve decision")
		return
	}
	h.respondRelay(r, w, http.StatusOK, advanced)
}

// applyIssueRelayDecisionChoice records a person's chosen option and moves the
// run into the next coding round. The HTTP route and the Lark card action share
// it so both apply the same CAS checks, source attribution, sibling settlement
// and dispatch.
func (h *Handler) applyIssueRelayDecisionChoice(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, fromStatus, newStatus, chosenOption, resolutionNote string, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	if strings.EqualFold(decision.Category, issuerelay.DecisionB2) && decision.Title == relayBudgetExceededTitle {
		if chosenOption == "B" {
			return h.pauseIssueRelayByBudgetDecision(ctx, issue, run, decision, fromStatus, newStatus, chosenOption, resolutionNote, actorUserID)
		}
		if chosenOption == "A" {
			if deferred, ok := decodeDeferredRelayPlan(run.PendingHandoffNote.String); ok {
				return h.continueIssueRelayByBudgetDecision(ctx, issue, run, decision, deferred, fromStatus, newStatus, chosenOption, resolutionNote, actorUserID)
			}
		}
	}
	if strings.EqualFold(decision.Category, issuerelay.DecisionB2) && decision.Title == relayProtectedPathTitle && chosenOption == "A" {
		return h.approveIssueRelayDecisionAsIs(ctx, issue, run, decision, chosenOption, resolutionNote, actorUserID)
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return run, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.ResolveIssueRelayDecision(ctx, db.ResolveIssueRelayDecisionParams{
		ID:                  decision.ID,
		Status:              newStatus,
		DecisionSource:      textOrNull(issuerelay.SourceHuman),
		ChosenOption:        textOrNull(chosenOption),
		ResolutionNote:      textOrNull(resolutionNote),
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
		FromStatuses:        []string{fromStatus},
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return run, errRelayDecisionChanged
		}
		return run, err
	}
	// One person's decision settles the red line for the whole run: leaving a
	// sibling B2 pending would list a question nobody has to answer any more.
	if err := qtx.ResolvePendingIssueRelayDecisionsByRun(ctx, db.ResolvePendingIssueRelayDecisionsByRunParams{
		RelayRunID:          run.ID,
		ResolutionNote:      "Settled with another decision on this run",
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
	}); err != nil {
		return run, err
	}

	nextRound, budget := issuerelay.ResolveNextRound(int(run.Round), int(run.MaxTotalRounds))
	note := issuerelay.HumanDecisionNote(nextRound, budget, textToPtrValue(run.FocusedTestCmd), decision.Title, chosenOption, relayOptionLabel(decision, chosenOption), resolutionNote)
	advanced, err := qtx.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                 run.ID,
		Revision:           run.Revision,
		Stage:              issuerelay.StageCoding,
		Round:              int32(nextRound),
		MaxTotalRounds:     pgtype.Int4{Int32: int32(budget), Valid: true},
		PendingHandoffNote: textOrNull(note),
		LastSummary:        textOrNull(clipText("Human decision: "+chosenOption+" "+resolutionNote, 600)),
		SetDelivery:        true,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	if err := tx.Commit(ctx); err != nil {
		return run, err
	}

	// The round the run was working from is superseded by this decision — an
	// override reverses the lead's choice it implemented, and a blocked run's
	// task is already terminal. Cancelling it first is what keeps the agent
	// from holding two pending runs on this issue, which the single-pending
	// rule would refuse.
	//
	// The decision and the advanced run are already committed, so a failure
	// here must not turn the request into an error the client reads as "not
	// decided": log it, announce the committed state, and let a later resume
	// dispatch the coding task.
	if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		if _, err := h.TaskService.CancelTask(ctx, run.ActiveTaskID); err != nil {
			slog.Warn("cancel superseded relay task failed", "task_id", uuidToString(run.ActiveTaskID), "error", err)
		}
	}
	if _, err := h.dispatchRelayStage(ctx, issue, advanced, issuerelay.RoleCoder, false, note, actorUserID); err != nil {
		slog.Warn("dispatch relay round after decision failed", "relay_run_id", uuidToString(advanced.ID), "error", err)
		if !errors.Is(err, errRelayRunMoved) {
			// The decision already committed; a run left at coding with no task
			// would look like progress. Record the failure so it is visible and
			// Resume can reopen it.
			if failed, failErr := h.failRelayDispatch(ctx, advanced, err); failErr == nil {
				advanced = failed
			}
		}
	}
	if reloaded, found, err := h.loadIssueRelayRun(ctx, issue.ID); err == nil && found {
		advanced = reloaded
	}
	h.publishRelayUpdated(ctx, issue, advanced)
	return advanced, nil
}

// acceptIssueRelayDecisionAsIs settles a pending B2 by approving the run where
// it stands. A person who accepts the work as-is must not pay for a coding
// round that has nothing to act on: the decision and the approval commit
// together, and nothing is dispatched.
func (h *Handler) acceptIssueRelayDecisionAsIs(w http.ResponseWriter, r *http.Request, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, req ResolveIssueRelayDecisionRequest, actorUserID pgtype.UUID) {
	approved, err := h.approveIssueRelayDecisionAsIs(r.Context(), issue, run, decision, req.ChosenOption, req.ResolutionNote, actorUserID)
	switch {
	case errors.Is(err, errRelayDecisionChanged):
		writeError(w, http.StatusConflict, "this decision changed while resolving; reload and retry")
		return
	case errors.Is(err, errRelayRunChanged):
		writeError(w, http.StatusConflict, "the relay changed while resolving; reload and retry")
		return
	case err != nil:
		slog.Warn("accept issue relay decision failed", "decision_id", uuidToString(decision.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to resolve decision")
		return
	}
	h.respondRelay(r, w, http.StatusOK, approved)
}

// approveIssueRelayDecisionAsIs settles a pending B2 by approving the run
// where it stands. The HTTP route and the Lark card action share it so both
// record the same decision attribution and release dependents exactly once.
func (h *Handler) approveIssueRelayDecisionAsIs(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, chosenOption, resolutionNote string, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return run, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.ResolveIssueRelayDecision(ctx, db.ResolveIssueRelayDecisionParams{
		ID:                  decision.ID,
		Status:              issuerelay.StatusResolved,
		DecisionSource:      textOrNull(issuerelay.SourceHuman),
		ChosenOption:        textOrNull(chosenOption),
		ResolutionNote:      textOrNull(resolutionNote),
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
		FromStatuses:        []string{issuerelay.StatusPending},
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return run, errRelayDecisionChanged
		}
		return run, err
	}
	if err := qtx.ResolvePendingIssueRelayDecisionsByRun(ctx, db.ResolvePendingIssueRelayDecisionsByRunParams{
		RelayRunID:          run.ID,
		ResolutionNote:      "Settled with another decision on this run",
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
	}); err != nil {
		return run, err
	}

	summary := "Accepted as-is by human"
	if resolutionNote != "" {
		summary += " " + resolutionNote
	}
	deliveryJSON := []byte("{}")
	if decision.Title == relayProtectedPathTitle {
		if delivery := h.relaySubmittedDelivery(ctx, qtx, run.ID); delivery != nil && !delivery.IsZero() {
			if encoded, err := json.Marshal(delivery); err == nil {
				deliveryJSON = encoded
			}
		}
	}
	approved, err := qtx.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                 run.ID,
		Revision:           run.Revision,
		Stage:              issuerelay.StageApproved,
		Round:              run.Round,
		PendingHandoffNote: textOrNull(""),
		LastSummary:        textOrNull(clipText(summary, 600)),
		BlockedReason:      textOrNull(""),
		// Accepting as-is skips the full test, so the card carries no metadata
		// except when releasing a protected-path guardrail after full test.
		// It still records pending review: accepting the red line is not the
		// same person confirming the delivery.
		SetDelivery:    true,
		DeliveryJson:   deliveryJSON,
		DeliveryStatus: pgtype.Text{String: issuerelay.DeliveryPendingReview, Valid: true},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	if err := tx.Commit(ctx); err != nil {
		return run, err
	}

	// Accepting as-is approves the run, which completes a prerequisite for any
	// relay queued behind this issue.
	h.releaseDependentRelays(ctx, issue.WorkspaceID, issue.ID)

	// A run approved in a stage that still had a live task must not leave that
	// task running against a finished relay.
	if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		if _, err := h.TaskService.CancelTask(ctx, run.ActiveTaskID); err != nil {
			slog.Warn("cancel superseded relay task failed", "task_id", uuidToString(run.ActiveTaskID), "error", err)
		}
	}
	h.publishRelayUpdated(ctx, issue, approved)
	return approved, nil
}

// ResolveIssueRelayPauseConflict is not a route; it documents nothing.
func relayStageRestartable(stage string) bool {
	switch stage {
	case issuerelay.StageApproved, issuerelay.StageFailed, issuerelay.StageB2Blocked, issuerelay.StagePaused,
		issuerelay.StageQueuedDependency:
		return true
	}
	return false
}

// decisionResolvableStage reports whether a person's answer can move the run:
// a red line blocks it, and an override replaces a lead call the coder is
// already working from.
func decisionResolvableStage(stage string) bool {
	switch stage {
	case issuerelay.StageB2Blocked, issuerelay.StageB1Pending, issuerelay.StageCoding, issuerelay.StageFailed:
		return true
	}
	return false
}

// validateRelayAgents resolves every named agent inside the issue's workspace
// and refuses an archived one or one without a runtime: the relay can only
// dispatch to runnable agents.
func (h *Handler) validateRelayAgents(w http.ResponseWriter, r *http.Request, workspaceID pgtype.UUID, req StartIssueRelayRequest) (map[string]db.Agent, bool) {
	ids := map[string]string{"coder": req.CoderAgentID, "reviewer": req.ReviewerAgentID}
	if req.LeadAgentID != "" {
		ids["lead"] = req.LeadAgentID
	}
	agents := make(map[string]db.Agent, len(ids))
	for role, raw := range ids {
		id, ok := parseUUIDOrBadRequest(w, raw, role+"_agent_id")
		if !ok {
			return nil, false
		}
		agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: id, WorkspaceID: workspaceID})
		if err != nil {
			if writeQueryCancellation(w, r, err) {
				return nil, false
			}
			writeError(w, http.StatusBadRequest, role+" agent not found in this workspace")
			return nil, false
		}
		if agent.ArchivedAt.Valid {
			writeError(w, http.StatusBadRequest, role+" agent is archived")
			return nil, false
		}
		if !agent.RuntimeID.Valid {
			writeError(w, http.StatusBadRequest, role+" agent has no runtime and cannot run")
			return nil, false
		}
		agents[role] = agent
	}
	return agents, true
}

// writeRelayDispatchError maps a failed stage dispatch onto its answer.
func (h *Handler) writeRelayDispatchError(w http.ResponseWriter, r *http.Request, issue db.Issue, run db.IssueRelayRun, err error) {
	switch {
	case errors.Is(err, service.ErrIssueInTriage):
		h.writeDispatchBlocked(w, http.StatusForbidden, ReasonIssueInTriage)
	case errors.Is(err, service.ErrProjectAccessDenied):
		h.writeDispatchBlocked(w, http.StatusForbidden, ReasonProjectAccessBlocked)
	case errors.Is(err, service.ErrDuplicatePendingTask):
		slog.Warn("relay dispatch hit a duplicate pending task", "issue_id", uuidToString(issue.ID), "relay_run_id", uuidToString(run.ID))
		writeError(w, http.StatusConflict, "the agent already has a pending run on this issue; wait for it or cancel it first")
	default:
		slog.Warn("relay dispatch failed", "issue_id", uuidToString(issue.ID), "relay_run_id", uuidToString(run.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to dispatch the relay's next run")
	}
}

// dispatchRelayStage enqueues the task for role and binds it to the run. A bind
// race — the run advanced or was paused between the swap and the enqueue —
// cancels the fresh task instead of leaving it to run unowned.
func (h *Handler) dispatchRelayStage(ctx context.Context, issue db.Issue, run db.IssueRelayRun, role string, fresh bool, note string, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	return h.dispatchRelayStageAt(ctx, issue, run, role, fresh, note, actorUserID, pgtype.Timestamptz{})
}

func (h *Handler) dispatchRelayStageAt(ctx context.Context, issue db.Issue, run db.IssueRelayRun, role string, fresh bool, note string, actorUserID pgtype.UUID, fireAt pgtype.Timestamptz) (db.IssueRelayRun, error) {
	var (
		task db.AgentTaskQueue
		err  error
	)
	if fireAt.Valid {
		task, err = h.TaskService.EnqueueRelayTaskDeferred(ctx, issue, relayAgentForRole(run, role), fresh, note, actorUserID, fireAt)
	} else {
		task, err = h.TaskService.EnqueueRelayTask(ctx, issue, relayAgentForRole(run, role), fresh, note, actorUserID)
	}
	if err != nil {
		return run, err
	}
	return h.bindRelayStageTask(ctx, run, task)
}

// dispatchReleasedRelayStage dispatches the coder of a relay the dependency
// queue released. The relay already verified every prerequisite, which the
// ordinary admission gate cannot see when a prerequisite relay was approved
// while its issue stayed open.
func (h *Handler) dispatchReleasedRelayStage(ctx context.Context, issue db.Issue, run db.IssueRelayRun, actorUserID pgtype.UUID, note string) (db.IssueRelayRun, error) {
	task, err := h.TaskService.EnqueueRelayReleaseTask(ctx, issue, run.CoderAgentID, false, note, actorUserID)
	if err != nil {
		return run, err
	}
	return h.bindRelayStageTask(ctx, run, task)
}

// bindRelayStageTask binds the freshly enqueued task to the stage that
// dispatched it. A bind race cancels the task instead of leaving it to run
// unowned.
func (h *Handler) bindRelayStageTask(ctx context.Context, run db.IssueRelayRun, task db.AgentTaskQueue) (db.IssueRelayRun, error) {
	bound, err := h.Queries.SetIssueRelayRunActiveTask(ctx, db.SetIssueRelayRunActiveTaskParams{
		ID:           run.ID,
		Stage:        run.Stage,
		Round:        run.Round,
		ActiveTaskID: task.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if _, cancelErr := h.TaskService.CancelTask(ctx, task.ID); cancelErr != nil {
			slog.Warn("cancel orphaned relay task failed", "task_id", uuidToString(task.ID), "error", cancelErr)
		}
		return run, errRelayRunMoved
	}
	if err != nil {
		return run, err
	}
	return bound, nil
}

// relayTaskStatusLive reports whether a task status can still reach a
// terminal callback. 'deferred' stays live because CreateRetryTask schedules
// runtime-offline and network retries in that state and advanceRelayFrom
// repoints active_task_id to them.
func relayTaskStatusLive(status string) bool {
	switch status {
	case "queued", "deferred", "dispatched", "running", "waiting_local_directory":
		return true
	}
	return false
}

// relayTaskLive reports whether taskID can still reach a terminal state.
func (h *Handler) relayTaskLive(ctx context.Context, taskID pgtype.UUID) bool {
	task, err := h.Queries.GetAgentTask(ctx, taskID)
	if err != nil {
		return false
	}
	return relayTaskStatusLive(task.Status)
}

const (
	relayOrphanGracePeriod = 60 * time.Second
	relayOrphanSweepLimit  = 50
)

// SweepOrphanedIssueRelays finds working relay runs whose bound task is
// missing or already terminal past the grace window and re-dispatches their
// stage under revision CAS. Pending B2 decisions are never bypassed, and
// dispatch failures move the run to failed so the sweep does not loop.
func (h *Handler) SweepOrphanedIssueRelays(ctx context.Context) error {
	cutoff := pgtype.Timestamptz{Time: time.Now().Add(-relayOrphanGracePeriod), Valid: true}
	runs, err := h.Queries.ListOrphanedIssueRelayRuns(ctx, db.ListOrphanedIssueRelayRunsParams{
		Cutoff:     cutoff,
		LimitCount: relayOrphanSweepLimit,
	})
	if err != nil {
		return err
	}
	for _, run := range runs {
		h.healOrphanedIssueRelay(ctx, run)
	}
	return nil
}

func (h *Handler) healOrphanedIssueRelay(ctx context.Context, run db.IssueRelayRun) {
	if hasB2, err := h.Queries.HasPendingB2IssueRelayDecision(ctx, run.ID); err != nil {
		slog.Warn("relay orphan sweep: check pending B2 failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return
	} else if hasB2 {
		return
	}
	if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		return
	}
	role, fresh := issuerelay.ResumeStage(run.Stage, int(run.Round), int(run.MaxContextRounds))
	if role == issuerelay.RoleNone {
		return
	}
	claimed, err := h.Queries.ClearOrphanedIssueRelayActiveTask(ctx, db.ClearOrphanedIssueRelayActiveTaskParams{
		ID:                   run.ID,
		Revision:             run.Revision,
		ExpectedActiveTaskID: run.ActiveTaskID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return
	}
	if err != nil {
		slog.Warn("relay orphan sweep: clear active task failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return
	}
	issue, err := h.Queries.GetIssue(ctx, claimed.IssueID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = h.failRelayDispatch(ctx, claimed, err)
		} else {
			slog.Warn("relay orphan sweep: load issue failed", "relay_run_id", uuidToString(claimed.ID), "error", err)
		}
		return
	}
	dispatched, dispatchErr := h.dispatchRelayStage(ctx, issue, claimed, role, fresh, h.relayStageResumeNote(ctx, claimed, role), claimed.CreatedByUserID)
	if dispatchErr != nil {
		slog.Warn("relay orphan sweep: redispatch failed", "relay_run_id", uuidToString(claimed.ID), "stage", claimed.Stage, "error", dispatchErr)
		// ErrDuplicatePendingTask means an in-flight task already exists for
		// this (issue, agent); failing the run would discard its callback.
		// ClearOrphanedIssueRelayActiveTask already bumped updated_at so the
		// sweep backs off for another grace window.
		if errors.Is(dispatchErr, errRelayRunMoved) || errors.Is(dispatchErr, service.ErrDuplicatePendingTask) {
			return
		}
		if failed, failErr := h.failRelayDispatch(ctx, claimed, dispatchErr); failErr == nil {
			h.publishRelayUpdated(ctx, issue, failed)
		}
		return
	}
	h.publishRelayUpdated(ctx, issue, dispatched)
}

func relayAgentForRole(run db.IssueRelayRun, role string) pgtype.UUID {
	switch role {
	case issuerelay.RoleReviewer:
		return run.ReviewerAgentID
	case issuerelay.RoleLead:
		return run.LeadAgentID
	}
	return run.CoderAgentID
}

// relayStageResumeNote rebuilds the handoff a stage carries when it is
// dispatched again. A working run already holds the note for the task it was
// waiting on; a blocked transition clears it, so the stage is reconstructed
// from the task that produced it. Full testing and B1 must never silently
// resume as an ordinary coding round.
func (h *Handler) relayStageResumeNote(ctx context.Context, run db.IssueRelayRun, role string) string {
	// The stored command is what a full test dispatched again must run: a note
	// built before the command was fixed would send the agent back to the
	// broken one.
	if run.Stage == issuerelay.StageFullTesting && strings.TrimSpace(run.FullTestCmd.String) != "" {
		return issuerelay.FullTestNote(int(run.Round), int(run.MaxTotalRounds), run.FullTestCmd.String)
	}
	if note := textToPtrValue(run.PendingHandoffNote); note != "" {
		if deferred, ok := decodeDeferredRelayPlan(note); ok {
			return deferred.Handoff
		}
		return note
	}
	lastTask, lastTaskOK := h.relayLastTask(ctx, run.LastProcessedTaskID)
	switch run.Stage {
	case issuerelay.StageFullTesting:
		if lastTaskOK && sameUUID(lastTask.AgentID, run.CoderAgentID) && relayNoteMentionsFullTest(lastTask.HandoffNote.String) {
			return lastTask.HandoffNote.String
		}
		return issuerelay.FullTestNote(int(run.Round), int(run.MaxTotalRounds), textToPtrValue(run.FullTestCmd))
	case issuerelay.StageB1Pending:
		if decision, err := h.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID); err == nil {
			return issuerelay.LeadNote(int(run.Round), int(run.MaxTotalRounds), decision.Title, decision.ContextSummary)
		}
		if lastTaskOK && sameUUID(lastTask.AgentID, run.LeadAgentID) && strings.TrimSpace(lastTask.HandoffNote.String) != "" {
			return lastTask.HandoffNote.String
		}
		return issuerelay.LeadNote(int(run.Round), int(run.MaxTotalRounds), "Relay resumed after a pause.", "")
	case issuerelay.StageReviewing:
		if lastTaskOK && sameUUID(lastTask.AgentID, run.ReviewerAgentID) && strings.TrimSpace(lastTask.HandoffNote.String) != "" {
			return lastTask.HandoffNote.String
		}
		return issuerelay.ReviewNote(int(run.Round), int(run.MaxTotalRounds), int(run.MaxContextRounds), textToPtrValue(run.LastSummary))
	case issuerelay.StageCoding:
		if lastTaskOK && sameUUID(lastTask.AgentID, run.CoderAgentID) &&
			!relayNoteMentionsFullTest(lastTask.HandoffNote.String) && strings.TrimSpace(lastTask.HandoffNote.String) != "" {
			return lastTask.HandoffNote.String
		}
		return issuerelay.CodingNote(int(run.Round), int(run.MaxTotalRounds), textToPtrValue(run.FocusedTestCmd), "Relay resumed", "Continue from the issue's current state.")
	}
	switch role {
	case issuerelay.RoleReviewer:
		return issuerelay.ReviewNote(int(run.Round), int(run.MaxTotalRounds), int(run.MaxContextRounds), "Relay resumed after a pause.")
	case issuerelay.RoleLead:
		return issuerelay.LeadNote(int(run.Round), int(run.MaxTotalRounds), "Relay resumed after a pause.", "")
	}
	return issuerelay.CodingNote(int(run.Round), int(run.MaxTotalRounds), textToPtrValue(run.FocusedTestCmd), "Relay resumed", "Continue from the issue's current state.")
}

// relayLastTask loads the task a stage was dispatched from, if it still exists.
func (h *Handler) relayLastTask(ctx context.Context, taskID pgtype.UUID) (db.AgentTaskQueue, bool) {
	if !taskID.Valid {
		return db.AgentTaskQueue{}, false
	}
	task, err := h.Queries.GetAgentTask(ctx, taskID)
	if err != nil {
		return db.AgentTaskQueue{}, false
	}
	return task, true
}

// relayNoteMentionsFullTest recognizes the full-test handoff, whose note
// carries the FULL_TEST protocol line the reviewer-approved run must answer.
// The coding note names the full test too (it asks the coder to commit before
// reporting PASS), so the header or the full status list is what identifies the
// stage; a bare "FULL_TEST" no longer does.
func relayNoteMentionsFullTest(note string) bool {
	return strings.Contains(note, "— Full test") || strings.Contains(note, "FULL_TEST: PASS | FAIL")
}

// relayOptionLabel finds the chosen option's label on a decision.
func relayOptionLabel(decision db.IssueRelayDecision, chosen string) string {
	for _, o := range decodeRelayOptions(decision.OptionsJson) {
		if o.ID == chosen {
			return o.Label
		}
	}
	return ""
}

func decodeRelayOptions(raw []byte) []issuerelay.Option {
	var options []issuerelay.Option
	if err := json.Unmarshal(raw, &options); err != nil {
		return nil
	}
	return options
}

// publishRelayUpdated announces the run; clients refetch it on the event.
func (h *Handler) publishRelayUpdated(ctx context.Context, issue db.Issue, run db.IssueRelayRun) {
	h.publish(protocol.EventIssueRelayUpdated, uuidToString(issue.WorkspaceID), "member", "", map[string]any{
		"workspace_id": uuidToString(issue.WorkspaceID),
		"issue_id":     uuidToString(issue.ID),
		"relay_run_id": uuidToString(run.ID),
		"stage":        run.Stage,
		"round":        run.Round,
	})
}

// advanceIssueRelayOnTaskTerminal is the relay's half of a terminal task
// callback, run after the task's own terminal transaction committed.
func (h *Handler) advanceIssueRelayOnTaskTerminal(ctx context.Context, task db.AgentTaskQueue, succeeded bool, rawOutput, failureReason string) {
	if !task.IssueID.Valid {
		return
	}
	run, found, err := h.loadIssueRelayRun(ctx, task.IssueID)
	if err != nil {
		slog.Warn("relay advance: load run failed", "task_id", uuidToString(task.ID), "error", err)
		return
	}
	if !found {
		return
	}
	h.advanceRelayFrom(ctx, task, run, succeeded, rawOutput, failureReason)
}

// advanceRelayFrom moves the run on from a terminal task, given the run as the
// callback read it. A command update bumps the revision without moving a stage,
// so a transition that read the run just before one loses the swap although the
// run still waits on this task; it is recomputed once against the reloaded run.
// The ownership guards decide whether it still applies.
func (h *Handler) advanceRelayFrom(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, succeeded bool, rawOutput, failureReason string) {
	if !relayShouldProcess(run, task) {
		return
	}
	// A failed task is surfaced to a person, but first the relay follows the
	// task's own automatic retry: the retry child continues this same step.
	if !succeeded {
		if child, ok := h.relayRetryChild(ctx, task); ok {
			if _, err := h.Queries.RepointIssueRelayActiveTask(ctx, db.RepointIssueRelayActiveTaskParams{
				ID: run.ID, OldTaskID: task.ID, NewTaskID: child,
			}); err == nil {
				return
			}
		}
		if h.tryRetryTransientRelayTask(ctx, task, run, rawOutput, failureReason) {
			return
		}
	}
	issue, err := h.Queries.GetIssue(ctx, task.IssueID)
	if err != nil {
		slog.Warn("relay advance: load issue failed", "task_id", uuidToString(task.ID), "error", err)
		return
	}

	advanced, plan, err := h.planAndApplyRelay(ctx, task, run, succeeded, rawOutput)
	if errors.Is(err, errRelayRevisionLost) {
		if reloaded, found, loadErr := h.loadIssueRelayRun(ctx, task.IssueID); loadErr == nil && found && relayShouldProcess(reloaded, task) {
			advanced, plan, err = h.planAndApplyRelay(ctx, task, reloaded, succeeded, rawOutput)
		}
	}
	if err != nil {
		if errors.Is(err, errRelayRevisionLost) {
			slog.Info("relay advance: lost the revision swap", "relay_run_id", uuidToString(run.ID), "task_id", uuidToString(task.ID))
		}
		return
	}
	if plan.Dispatch == issuerelay.RoleNone {
		if plan.Notify {
			h.notifyRelayBlocked(ctx, issue, advanced, plan, failureReason)
		}
		h.publishRelayUpdated(ctx, issue, advanced)
		return
	}
	dispatched, err := h.dispatchRelayStage(ctx, issue, advanced, plan.Dispatch, plan.ForceFresh, plan.Handoff, run.CreatedByUserID)
	if err != nil {
		slog.Warn("relay advance: dispatch failed", "relay_run_id", uuidToString(run.ID), "stage", advanced.Stage, "error", err)
		if errors.Is(err, errRelayRunMoved) {
			// A concurrent pause or decision moved the run on; its own path owns
			// whatever it dispatched.
			h.publishRelayUpdated(ctx, issue, advanced)
			return
		}
		// The transition committed before the task was enqueued, so no terminal
		// callback will move the run out of this stage. Leaving it there hides
		// the failure behind a working stage with no task; record it so the
		// panel, the metrics and a person all see the reason, and Resume can
		// reopen the stage once it is fixed.
		failed, failErr := h.failRelayDispatch(ctx, advanced, err)
		if failErr != nil {
			h.publishRelayUpdated(ctx, issue, advanced)
			return
		}
		h.publishRelayUpdated(ctx, issue, failed)
		return
	}
	h.publishRelayUpdated(ctx, issue, dispatched)
}

// failRelayDispatch records a relay whose stage transition committed but whose
// task could not be dispatched. The failed stage keeps the dispatch reason in
// blocked_reason and last_summary, which is what a person reads before
// resuming; the round and commands are left alone so Resume reopens the same
// stage.
func (h *Handler) failRelayDispatch(ctx context.Context, run db.IssueRelayRun, dispatchErr error) (db.IssueRelayRun, error) {
	reason := clipText("Dispatch failed: "+dispatchErr.Error(), 600)
	failed, err := h.Queries.FailIssueRelayRunOnDispatch(ctx, db.FailIssueRelayRunOnDispatchParams{
		ID:            run.ID,
		Revision:      run.Revision,
		BlockedReason: textOrNull(reason),
		LastSummary:   textOrNull(reason),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// The run moved on again; its owner reports that state.
		return run, errRelayRunMoved
	}
	if err != nil {
		slog.Warn("relay advance: record dispatch failure failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, err
	}
	return failed, nil
}

// planAndApplyRelay computes the transition for a terminal task of the run's
// active stage and applies it with the decision writes it implies.
func (h *Handler) planAndApplyRelay(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, succeeded bool, rawOutput string) (db.IssueRelayRun, issuerelay.Plan, error) {
	in := issuerelay.Input{
		Stage:            run.Stage,
		Round:            int(run.Round),
		MaxContextRounds: int(run.MaxContextRounds),
		MaxTotalRounds:   int(run.MaxTotalRounds),
		HasLead:          run.LeadAgentID.Valid,
		FocusedTestCmd:   textToPtrValue(run.FocusedTestCmd),
		FullTestCmd:      textToPtrValue(run.FullTestCmd),
		Succeeded:        succeeded,
		Output:           rawOutput,
	}
	if succeeded {
		// The validated submission drives the stage; the text parsers are the
		// fallback for a task that never called the relay tool.
		if !h.applyStructuredRelaySubmission(ctx, task, run, &in) {
			comments := h.relayTaskComments(ctx, task)
			in.Output = issuerelay.MergeStageOutput(run.Stage, comments, rawOutput)
			in.ReviewSources = issuerelay.ReviewSources(comments, rawOutput)
		}
	}
	var pending db.IssueRelayDecision
	if run.Stage == issuerelay.StageB1Pending {
		if latest, err := h.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID); err == nil {
			pending = latest
			in.B1Title = pending.Title
			in.B1Context = pending.ContextSummary
			in.B1Options = decodeRelayOptions(pending.OptionsJson)
		}
	}
	plan := issuerelay.Next(in)

	// The lead answers the B1 that put it to work, so that is the row its
	// decision settles — inside the same transaction as the transition.
	var resolveDecisionID pgtype.UUID
	if run.Stage == issuerelay.StageB1Pending && plan.ResolveB1 != nil {
		resolveDecisionID = pending.ID
	}
	plan = h.applyRelayProtectedPathGuardrail(ctx, run, plan)
	plan = h.applyRelayBudgetGuardrail(ctx, run, plan)
	advanced, err := h.applyRelayPlan(ctx, task, run, plan, resolveDecisionID)
	return advanced, plan, err
}

type relayBudgetLimits struct {
	maxCostUSD         float64
	maxDurationMinutes float64
}

func loadRelayBudgetLimits() relayBudgetLimits {
	parse := func(key string) float64 {
		raw := strings.TrimSpace(os.Getenv(key))
		if raw == "" {
			return 0
		}
		v, err := strconv.ParseFloat(raw, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
			return 0
		}
		return v
	}
	return relayBudgetLimits{
		maxCostUSD:         parse(relayEnvMaxCostUSD),
		maxDurationMinutes: parse(relayEnvMaxDurationMin),
	}
}

func hasBudgetOverrideDecision(decisions []db.IssueRelayDecision) bool {
	for _, d := range decisions {
		if strings.EqualFold(d.Category, issuerelay.DecisionB2) &&
			d.Title == relayBudgetExceededTitle &&
			d.Status == issuerelay.StatusResolved &&
			d.ChosenOption.Valid && d.ChosenOption.String == "A" {
			return true
		}
	}
	return false
}

func hasProtectedPathOverrideDecision(decisions []db.IssueRelayDecision) bool {
	for _, d := range decisions {
		if !strings.EqualFold(d.Category, issuerelay.DecisionB2) || d.Title != relayProtectedPathTitle {
			continue
		}
		if d.Status != issuerelay.StatusResolved {
			continue
		}
		if !d.DecisionSource.Valid || d.DecisionSource.String != issuerelay.SourceHuman {
			continue
		}
		if d.ChosenOption.Valid && (d.ChosenOption.String == "A" || d.ChosenOption.String == acceptAsIsOption) {
			return true
		}
	}
	return false
}

// applyRelayProtectedPathGuardrail blocks a full_testing -> approved transition
// behind a B2 human red-line decision whenever MULTICA_RELAY_PROTECTED_PATHS or
// workspace.settings.relay_guardrails.protected_paths is configured (union),
// the delivery touches a protected path, and no human has already approved
// releasing protected paths for this run.
func (h *Handler) applyRelayProtectedPathGuardrail(ctx context.Context, run db.IssueRelayRun, plan issuerelay.Plan) issuerelay.Plan {
	if run.Stage != issuerelay.StageFullTesting || plan.Stage != issuerelay.StageApproved {
		return plan
	}
	wsCfg := h.loadWorkspaceRelayGuardrails(ctx, run.WorkspaceID)
	patterns := mergeRelayProtectedPaths(os.Getenv(relayEnvProtectedPaths), wsCfg.ProtectedPaths)
	if len(patterns) == 0 {
		return plan
	}
	delivery := plan.Delivery
	if delivery == nil || delivery.IsZero() {
		delivery = h.relaySubmittedDelivery(ctx, h.Queries, run.ID)
	}
	if delivery == nil || delivery.IsZero() {
		return plan
	}
	matched := issuerelay.MatchProtectedPaths(issuerelay.ExtractChangedPathsFromDelivery(*delivery), patterns)
	if len(matched) == 0 {
		return plan
	}
	if decisions, err := h.Queries.ListIssueRelayDecisionsByRun(ctx, run.ID); err != nil {
		// Fail closed on read errors when a protected path already matched.
		slog.Warn("relay protected path guardrail: load decisions failed", "relay_run_id", uuidToString(run.ID), "error", err)
	} else if hasProtectedPathOverrideDecision(decisions) {
		return plan
	}

	reason := relayProtectedPathTitle + ": " + strings.Join(matched, ", ")
	contextSummary := "This full-test delivery modifies protected paths requiring explicit human approval:\n- " +
		strings.Join(matched, "\n- ")
	return issuerelay.Plan{
		Stage:         issuerelay.StageB2Blocked,
		Round:         int(run.Round),
		BlockedReason: clipText(reason, 500),
		Summary:       clipText(reason, 600),
		NewDecision: &issuerelay.DecisionPlan{
			Category: issuerelay.DecisionB2,
			Title:    relayProtectedPathTitle,
			Context:  clipText(contextSummary, 4000),
			Options: []issuerelay.Option{
				{ID: "A", Label: "Approve and release delivery"},
				{ID: "B", Label: "Return to coding to remove protected changes", Recommended: true},
			},
		},
		Notify: true,
	}
}

type deferredRelayPlan struct {
	Stage       string                   `json:"stage"`
	Round       int                      `json:"round"`
	Dispatch    string                   `json:"dispatch"`
	ForceFresh  bool                     `json:"force_fresh,omitempty"`
	Handoff     string                   `json:"handoff"`
	FullTestCmd string                   `json:"full_test_cmd,omitempty"`
	Summary     string                   `json:"summary,omitempty"`
	NewDecision *issuerelay.DecisionPlan `json:"new_decision,omitempty"`
}

func encodeDeferredRelayPlan(plan issuerelay.Plan) string {
	payload, err := json.Marshal(deferredRelayPlan{
		Stage:       plan.Stage,
		Round:       plan.Round,
		Dispatch:    plan.Dispatch,
		ForceFresh:  plan.ForceFresh,
		Handoff:     plan.Handoff,
		FullTestCmd: plan.FullTestCmd,
		Summary:     plan.Summary,
		NewDecision: plan.NewDecision,
	})
	if err != nil {
		return ""
	}
	return relayDeferredPlanPrefix + string(payload)
}

func decodeDeferredRelayPlan(raw string) (deferredRelayPlan, bool) {
	if !strings.HasPrefix(raw, relayDeferredPlanPrefix) {
		return deferredRelayPlan{}, false
	}
	var deferred deferredRelayPlan
	if err := json.Unmarshal([]byte(strings.TrimPrefix(raw, relayDeferredPlanPrefix)), &deferred); err != nil {
		return deferredRelayPlan{}, false
	}
	if deferred.Stage == "" || deferred.Round <= 0 {
		return deferredRelayPlan{}, false
	}
	switch deferred.Dispatch {
	case issuerelay.RoleCoder, issuerelay.RoleReviewer, issuerelay.RoleLead:
		return deferred, true
	default:
		return deferredRelayPlan{}, false
	}
}

// issueRelayBudgetUncostedUsageSQL estimates NULL-cost task_usage rows on the
// relay's issue so providers that report tokens without USD cannot bypass the
// budget guardrail.
const issueRelayBudgetUncostedUsageSQL = `
WITH issue_tasks AS (
    SELECT t.id, t.runtime_id
    FROM agent_task_queue t
    WHERE t.issue_id = $1
)
SELECT
    tu.provider,
    tu.model,
    COALESCE(ar.model_pricing, '{}'::jsonb) AS model_pricing,
    COALESCE(SUM(GREATEST(tu.input_tokens, 0)), 0)::bigint AS input_tokens,
    COALESCE(SUM(GREATEST(tu.output_tokens, 0)), 0)::bigint AS output_tokens,
    COALESCE(SUM(GREATEST(tu.cache_read_tokens, 0)), 0)::bigint AS cache_read_tokens,
    COALESCE(SUM(GREATEST(tu.cache_write_tokens, 0)), 0)::bigint AS cache_write_tokens
FROM task_usage tu
JOIN issue_tasks t ON t.id = tu.task_id
LEFT JOIN agent_runtime ar ON ar.id = t.runtime_id
WHERE tu.cost_usd_ticks IS NULL
GROUP BY tu.provider, tu.model, COALESCE(ar.model_pricing, '{}'::jsonb)
`

// applyRelayBudgetGuardrail pauses the relay behind a B2 human decision before
// dispatching another task when cumulative cost or duration exceeds the
// effective limit. Explicit workspace.settings.relay_guardrails fields override
// environment fallbacks (0 disables that limit); omitted fields fall back to
// MULTICA_RELAY_MAX_COST_USD / MULTICA_RELAY_MAX_DURATION_MINUTES. The
// intercepted plan is preserved in pending_handoff_note so Option A replays the
// exact transition without burning an extra round.
func (h *Handler) applyRelayBudgetGuardrail(ctx context.Context, run db.IssueRelayRun, plan issuerelay.Plan) issuerelay.Plan {
	if plan.Dispatch == issuerelay.RoleNone {
		return plan
	}
	wsCfg := h.loadWorkspaceRelayGuardrails(ctx, run.WorkspaceID)
	limits := resolveRelayBudgetLimits(wsCfg, loadRelayBudgetLimits())
	if limits.maxCostUSD <= 0 && limits.maxDurationMinutes <= 0 {
		return plan
	}
	totals, err := h.Queries.GetIssueRelayBudgetTotals(ctx, run.IssueID)
	if err != nil {
		slog.Warn("relay budget guardrail: load totals failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return plan
	}
	totalCostTicks := totals.TotalCostUsdTicks + h.sumUncostedUsageTicks(ctx, issueRelayBudgetUncostedUsageSQL, run.IssueID)
	costUSD := float64(totalCostTicks) / float64(obsmetrics.CostUSDTicksPerUSD)
	durationMinutes := float64(totals.TotalDurationSeconds) / 60.0
	var reasons []string
	if limits.maxCostUSD > 0 && float64(totalCostTicks) > limits.maxCostUSD*float64(obsmetrics.CostUSDTicksPerUSD) {
		reasons = append(reasons, fmt.Sprintf("cost $%.4f exceeded limit $%.4f", costUSD, limits.maxCostUSD))
	}
	if limits.maxDurationMinutes > 0 && float64(totals.TotalDurationSeconds) > limits.maxDurationMinutes*60 {
		reasons = append(reasons, fmt.Sprintf("duration %.1f min exceeded limit %.1f min", durationMinutes, limits.maxDurationMinutes))
	}
	if len(reasons) == 0 {
		return plan
	}
	if decisions, err := h.Queries.ListIssueRelayDecisionsByRun(ctx, run.ID); err != nil {
		slog.Warn("relay budget guardrail: load decisions failed", "relay_run_id", uuidToString(run.ID), "error", err)
	} else if hasBudgetOverrideDecision(decisions) {
		return plan
	}
	reason := relayBudgetExceededTitle + ": " + strings.Join(reasons, "; ")
	contextSummary := fmt.Sprintf(
		"Cumulative usage for this relay exceeded the configured guardrail (%s).\n\nCurrent totals: cost $%.4f, duration %.1f min.",
		strings.Join(reasons, "; "), costUSD, durationMinutes,
	)
	return issuerelay.Plan{
		Stage:         issuerelay.StageB2Blocked,
		Round:         int(run.Round),
		Handoff:       encodeDeferredRelayPlan(plan),
		BlockedReason: clipText(reason, 500),
		Summary:       clipText(reason, 600),
		ResolveB1:     plan.ResolveB1,
		NewDecision: &issuerelay.DecisionPlan{
			Category: issuerelay.DecisionB2,
			Title:    relayBudgetExceededTitle,
			Context:  contextSummary,
			Options: []issuerelay.Option{
				{ID: "A", Label: "Continue relay execution", Recommended: true},
				{ID: "B", Label: "Pause relay"},
			},
		},
		Notify: true,
	}
}

func (h *Handler) continueIssueRelayByBudgetDecision(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, deferred deferredRelayPlan, fromStatus, newStatus, chosenOption, resolutionNote string, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return run, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.ResolveIssueRelayDecision(ctx, db.ResolveIssueRelayDecisionParams{
		ID:                  decision.ID,
		Status:              newStatus,
		DecisionSource:      textOrNull(issuerelay.SourceHuman),
		ChosenOption:        textOrNull(chosenOption),
		ResolutionNote:      textOrNull(resolutionNote),
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
		FromStatuses:        []string{fromStatus},
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return run, errRelayDecisionChanged
		}
		return run, err
	}
	if err := qtx.ResolvePendingIssueRelayDecisionsByRun(ctx, db.ResolvePendingIssueRelayDecisionsByRunParams{
		RelayRunID:          run.ID,
		ResolutionNote:      "Settled with another decision on this run",
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
	}); err != nil {
		return run, err
	}
	if deferred.NewDecision != nil {
		options, marshalErr := json.Marshal(deferred.NewDecision.Options)
		if marshalErr != nil || deferred.NewDecision.Options == nil {
			options = []byte("[]")
		}
		if _, err := qtx.CreateIssueRelayDecision(ctx, db.CreateIssueRelayDecisionParams{
			ID:             dbid.NewV7(),
			RelayRunID:     run.ID,
			WorkspaceID:    run.WorkspaceID,
			IssueID:        run.IssueID,
			Round:          int32(deferred.Round),
			Category:       deferred.NewDecision.Category,
			Title:          deferred.NewDecision.Title,
			ContextSummary: deferred.NewDecision.Context,
			OptionsJson:    options,
			Status:         issuerelay.StatusPending,
		}); err != nil {
			return run, err
		}
	}
	summary := deferred.Summary
	if strings.TrimSpace(summary) == "" {
		summary = "Human decision: continued relay after budget threshold exceeded"
		if strings.TrimSpace(resolutionNote) != "" {
			summary += " " + strings.TrimSpace(resolutionNote)
		}
	}
	advanced, err := qtx.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                 run.ID,
		Revision:           run.Revision,
		Stage:              deferred.Stage,
		Round:              int32(deferred.Round),
		PendingHandoffNote: textOrNull(deferred.Handoff),
		LastSummary:        textOrNull(clipText(summary, 600)),
		BlockedReason:      pgtype.Text{},
		FullTestCmd:        textOrNull(deferred.FullTestCmd),
		SetDelivery:        true,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	if err := tx.Commit(ctx); err != nil {
		return run, err
	}

	if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		if _, err := h.TaskService.CancelTask(ctx, run.ActiveTaskID); err != nil {
			slog.Warn("cancel superseded relay task failed", "task_id", uuidToString(run.ActiveTaskID), "error", err)
		}
	}
	if _, err := h.dispatchRelayStage(ctx, issue, advanced, deferred.Dispatch, deferred.ForceFresh, deferred.Handoff, actorUserID); err != nil {
		slog.Warn("dispatch deferred relay stage after budget override failed", "relay_run_id", uuidToString(advanced.ID), "stage", advanced.Stage, "error", err)
		if !errors.Is(err, errRelayRunMoved) {
			if failed, failErr := h.failRelayDispatch(ctx, advanced, err); failErr == nil {
				advanced = failed
			}
		}
	}
	if reloaded, found, err := h.loadIssueRelayRun(ctx, issue.ID); err == nil && found {
		advanced = reloaded
	}
	h.publishRelayUpdated(ctx, issue, advanced)
	return advanced, nil
}

func (h *Handler) pauseIssueRelayByBudgetDecision(ctx context.Context, issue db.Issue, run db.IssueRelayRun, decision db.IssueRelayDecision, fromStatus, newStatus, chosenOption, resolutionNote string, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return run, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.ResolveIssueRelayDecision(ctx, db.ResolveIssueRelayDecisionParams{
		ID:                  decision.ID,
		Status:              newStatus,
		DecisionSource:      textOrNull(issuerelay.SourceHuman),
		ChosenOption:        textOrNull(chosenOption),
		ResolutionNote:      textOrNull(resolutionNote),
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
		FromStatuses:        []string{fromStatus},
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return run, errRelayDecisionChanged
		}
		return run, err
	}
	if err := qtx.ResolvePendingIssueRelayDecisionsByRun(ctx, db.ResolvePendingIssueRelayDecisionsByRunParams{
		RelayRunID:          run.ID,
		ResolutionNote:      "Settled with another decision on this run",
		ResolvedByActorType: textOrNull("member"),
		ResolvedByActorID:   actorUserID,
	}); err != nil {
		return run, err
	}
	summary := "Human decision: paused after budget threshold exceeded"
	if strings.TrimSpace(resolutionNote) != "" {
		summary += " " + strings.TrimSpace(resolutionNote)
	}
	handoffNote := run.PendingHandoffNote
	if deferred, ok := decodeDeferredRelayPlan(run.PendingHandoffNote.String); ok {
		handoffNote = textOrNull(deferred.Handoff)
	}
	paused, err := qtx.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                 run.ID,
		Revision:           run.Revision,
		Stage:              issuerelay.StagePaused,
		Round:              run.Round,
		PendingHandoffNote: handoffNote,
		LastSummary:        textOrNull(clipText(summary, 600)),
		BlockedReason:      pgtype.Text{},
		SetDelivery:        true,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRunChanged
	}
	if err != nil {
		return run, err
	}
	if err := tx.Commit(ctx); err != nil {
		return run, err
	}
	if run.ActiveTaskID.Valid && h.relayTaskLive(ctx, run.ActiveTaskID) {
		if _, err := h.TaskService.CancelTask(ctx, run.ActiveTaskID); err != nil {
			slog.Warn("cancel superseded relay task failed", "task_id", uuidToString(run.ActiveTaskID), "error", err)
		}
	}
	h.publishRelayUpdated(ctx, issue, paused)
	return paused, nil
}

// applyStructuredRelaySubmission loads the validated submission the run's
// active task wrote through the task-level MCP server. A missing row is the
// normal fallback path; a row that fails to decode or no longer belongs to this
// run and stage is ignored the same way, so a stale or corrupt submission can
// never wedge the transition.
func (h *Handler) applyStructuredRelaySubmission(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, in *issuerelay.Input) bool {
	if !issuerelay.StageAcceptsSubmission(run.Stage) {
		return false
	}
	submission, err := h.Queries.GetIssueRelaySubmissionByTask(ctx, task.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false
	}
	if err != nil {
		slog.Warn("relay advance: load submission failed", "task_id", uuidToString(task.ID), "error", err)
		return false
	}
	if submission.Stage != run.Stage || !sameUUID(submission.RelayRunID, run.ID) {
		slog.Warn("relay advance: ignoring a submission that does not match the run's stage",
			"task_id", uuidToString(task.ID), "submission_stage", submission.Stage, "run_stage", run.Stage)
		return false
	}
	switch run.Stage {
	case issuerelay.StageReviewing:
		var payload issuerelay.ReviewSubmission
		if json.Unmarshal(submission.PayloadJson, &payload) != nil {
			return false
		}
		normalized, err := payload.Normalize()
		if err != nil {
			slog.Warn("relay advance: stored review submission is invalid", "task_id", uuidToString(task.ID), "error", err)
			return false
		}
		result := normalized.Result()
		in.Structured = &issuerelay.Submission{Review: &result, Summary: normalized.Summary}
	case issuerelay.StageB1Pending:
		var payload issuerelay.LeadDecisionSubmission
		if json.Unmarshal(submission.PayloadJson, &payload) != nil {
			return false
		}
		normalized, err := payload.Normalize()
		if err != nil {
			slog.Warn("relay advance: stored lead submission is invalid", "task_id", uuidToString(task.ID), "error", err)
			return false
		}
		result := normalized.Result()
		in.Structured = &issuerelay.Submission{Lead: &result}
	case issuerelay.StageFullTesting:
		var payload issuerelay.FullTestSubmission
		if json.Unmarshal(submission.PayloadJson, &payload) != nil {
			return false
		}
		normalized, err := payload.Normalize()
		if err != nil {
			slog.Warn("relay advance: stored full-test submission is invalid", "task_id", uuidToString(task.ID), "error", err)
			return false
		}
		result := normalized.Result()
		delivery := normalized.Delivery()
		in.Structured = &issuerelay.Submission{FullTest: &result, Delivery: &delivery}
	default:
		return false
	}
	return true
}

// relayTaskComments returns what a successful task wrote on its own issue, the
// other place its answer can sit. A failed task has none to read: comments a
// failed run left behind are not the reason it failed. Reading them costs one
// query per terminal relay task, and a failure to read them leaves the reply
// alone, which no stage can read as an approval.
func (h *Handler) relayTaskComments(ctx context.Context, task db.AgentTaskQueue) []string {
	// A comment counts from the task's start: editing a comment re-stamps the
	// editing task on it, so an earlier round's comment edited during this
	// round would otherwise be read as this round's answer.
	since := task.StartedAt
	if !since.Valid {
		since = task.CreatedAt
	}
	comments, err := h.Queries.ListIssueRelayTaskCommentContents(ctx, db.ListIssueRelayTaskCommentContentsParams{
		IssueID:      task.IssueID,
		SourceTaskID: task.ID,
		Since:        since,
	})
	if err != nil {
		slog.Warn("relay advance: load task comments failed", "task_id", uuidToString(task.ID), "error", err)
		return nil
	}
	return comments
}

// relayShouldProcess applies the ownership and replay guards: only the task the
// run dispatched, only once, and only while the run works a stage.
func relayShouldProcess(run db.IssueRelayRun, task db.AgentTaskQueue) bool {
	switch run.Stage {
	case issuerelay.StagePaused, issuerelay.StageApproved, issuerelay.StageFailed, issuerelay.StageB2Blocked:
		return false
	}
	if !sameUUID(run.ActiveTaskID, task.ID) || sameUUID(run.LastProcessedTaskID, task.ID) {
		return false
	}
	if run.Stage == issuerelay.StageB1Pending {
		return sameUUID(run.LeadAgentID, task.AgentID)
	}
	return true
}

// relayRetryChild returns the task's own automatic retry, when the failure path
// created one. A retry continues the same relay step, so the run must follow it
// instead of blocking on a failure that is already being retried.
func (h *Handler) relayRetryChild(ctx context.Context, task db.AgentTaskQueue) (pgtype.UUID, bool) {
	if !task.ParentTaskID.Valid && task.Attempt >= task.MaxAttempts {
		return pgtype.UUID{}, false
	}
	child, err := h.Queries.GetIssueRelayRetryChildTask(ctx, task.ID)
	if err != nil {
		return pgtype.UUID{}, false
	}
	return child, true
}

// tryRetryTransientRelayTask retries a failed working-stage task in place
// (same stage, same round, no review-round consumed) when the error looks like
// transient network, gateway, or rate-limit jitter and consecutive retries for
// this stage have not exceeded issuerelay.MaxTransientRelayRetries.
//
// It returns true when the callback has been handled (dispatched a retry,
// recorded a dispatch failure, or observed a concurrent transition that already
// claimed/moved the run) and false when the caller should run the normal
// terminal failure handling.
func (h *Handler) tryRetryTransientRelayTask(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, rawOutput, failureReason string) bool {
	if !relayStageWorking(run.Stage) {
		return false
	}
	errText := relayTaskErrorText(task, rawOutput, failureReason)
	class := issuerelay.ClassifyTransientError(errText)
	if class.Kind == issuerelay.TransientErrorNone {
		return false
	}
	role, fresh := issuerelay.ResumeStage(run.Stage, int(run.Round), int(run.MaxContextRounds))
	if role == issuerelay.RoleNone {
		return false
	}
	attempt, ok := h.countTransientRelayAttempt(ctx, task, run)
	if !ok || attempt > issuerelay.MaxTransientRelayRetries {
		return false
	}

	now := time.Now().UTC()
	var resetAt time.Time
	if class.Kind == issuerelay.TransientErrorRateLimit && task.RuntimeID.Valid {
		resetAt = h.loadActiveRuntimeRateLimitResetAt(ctx, task.RuntimeID, now)
	}
	delay, withinCap := issuerelay.ComputeTransientRetryDelay(class, attempt, resetAt, now)
	if !withinCap {
		slog.Info("relay transient retry: cooldown exceeds max delay, escalating to human",
			"relay_run_id", uuidToString(run.ID),
			"task_id", uuidToString(task.ID),
			"kind", class.Kind,
			"retry_after", class.RetryAfter,
			"rate_limit_resets_at", resetAt,
		)
		return false
	}
	fireAt := now.Add(delay).UTC()
	fireAtParam := pgtype.Timestamptz{Time: fireAt, Valid: true}

	backoffLabel := "网络退避"
	if class.Kind == issuerelay.TransientErrorRateLimit {
		backoffLabel = "429/配额冷却退避"
	}
	note := h.relayTransientRetryNote(ctx, task, run, role)
	summary := fmt.Sprintf("检测到瞬时网络/限流抖动，已自动重试第 %d/%d 次，未消耗评审轮次（%s %s，预计 %s 恢复）",
		attempt, issuerelay.MaxTransientRelayRetries, backoffLabel, delay.Round(time.Second), fireAt.Format(time.RFC3339))
	claimed, err := h.Queries.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                  run.ID,
		Revision:            run.Revision,
		Stage:               run.Stage,
		Round:               run.Round,
		LastProcessedTaskID: task.ID,
		PendingHandoffNote:  textOrNull(note),
		LastSummary:         textOrNull(summary),
		SetDelivery:         false,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		reloaded, found, loadErr := h.loadIssueRelayRun(ctx, task.IssueID)
		if loadErr != nil || !found || !relayShouldProcess(reloaded, task) || !relayStageWorking(reloaded.Stage) {
			return true
		}
		role, fresh = issuerelay.ResumeStage(reloaded.Stage, int(reloaded.Round), int(reloaded.MaxContextRounds))
		if role == issuerelay.RoleNone {
			return true
		}
		note = h.relayTransientRetryNote(ctx, task, reloaded, role)
		claimed, err = h.Queries.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
			ID:                  reloaded.ID,
			Revision:            reloaded.Revision,
			Stage:               reloaded.Stage,
			Round:               reloaded.Round,
			LastProcessedTaskID: task.ID,
			PendingHandoffNote:  textOrNull(note),
			LastSummary:         textOrNull(summary),
			SetDelivery:         false,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return true
		}
	}
	if err != nil {
		slog.Warn("relay transient retry: claim run failed", "relay_run_id", uuidToString(run.ID), "task_id", uuidToString(task.ID), "error", err)
		return false
	}

	issue, err := h.Queries.GetIssue(ctx, task.IssueID)
	if err != nil {
		slog.Warn("relay transient retry: load issue failed", "task_id", uuidToString(task.ID), "error", err)
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = h.failRelayDispatch(ctx, claimed, err)
		}
		return true
	}
	dispatched, err := h.dispatchRelayStageAt(ctx, issue, claimed, role, fresh, note, claimed.CreatedByUserID, fireAtParam)
	if err != nil {
		slog.Warn("relay transient retry: dispatch failed", "relay_run_id", uuidToString(claimed.ID), "stage", claimed.Stage, "attempt", attempt, "error", err)
		if errors.Is(err, errRelayRunMoved) {
			h.publishRelayUpdated(ctx, issue, claimed)
			return true
		}
		failed, failErr := h.failRelayDispatch(ctx, claimed, err)
		if failErr != nil {
			h.publishRelayUpdated(ctx, issue, claimed)
			return true
		}
		h.publishRelayUpdated(ctx, issue, failed)
		return true
	}

	commentBody := summary + "。"
	if snippet := clipText(relayFirstLine(errText), 240); snippet != "" {
		commentBody += "\n错误摘要：" + snippet
	}
	h.postRelaySystemComment(ctx, issue, commentBody)
	h.publishRelayUpdated(ctx, issue, dispatched)
	return true
}

func (h *Handler) loadActiveRuntimeRateLimitResetAt(ctx context.Context, runtimeID pgtype.UUID, now time.Time) time.Time {
	row, err := h.Queries.GetRuntimeRateLimit(ctx, runtimeID)
	if err != nil {
		if !isNotFound(err) {
			slog.Warn("relay transient retry: load runtime rate limit failed", "runtime_id", uuidToString(runtimeID), "error", err)
		}
		return time.Time{}
	}
	var snap runtimeRateLimitSnapshot
	if err := json.Unmarshal(row.Snapshot, &snap); err != nil {
		slog.Warn("relay transient retry: decode runtime rate limit failed", "runtime_id", uuidToString(runtimeID), "error", err)
		return time.Time{}
	}
	return activeRateLimitResetAt(snap, now)
}

func (h *Handler) relayTransientRetryNote(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, role string) string {
	if run.Stage == issuerelay.StageFullTesting && strings.TrimSpace(run.FullTestCmd.String) != "" {
		return issuerelay.FullTestNote(int(run.Round), int(run.MaxTotalRounds), run.FullTestCmd.String)
	}
	if note := strings.TrimSpace(task.HandoffNote.String); note != "" {
		return task.HandoffNote.String
	}
	return h.relayStageResumeNote(ctx, run, role)
}

// countTransientRelayAttempt counts which consecutive transient retry number
// the failing task represents for its current stage (1-based). A DB lookup
// failure returns ok=false so callers escalate instead of looping.
func (h *Handler) countTransientRelayAttempt(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun) (int, bool) {
	tasks, err := h.Queries.ListTasksByIssue(ctx, run.IssueID)
	if err != nil {
		slog.Warn("relay transient retry: list issue tasks failed", "issue_id", uuidToString(run.IssueID), "error", err)
		return 0, false
	}
	sort.SliceStable(tasks, func(i, j int) bool {
		ti, tj := tasks[i].CreatedAt.Time, tasks[j].CreatedAt.Time
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return uuidToString(tasks[i].ID) > uuidToString(tasks[j].ID)
	})

	start := 0
	for i, t := range tasks {
		if sameUUID(t.ID, task.ID) {
			start = i + 1
			break
		}
	}
	prior := 0
	for _, t := range tasks[start:] {
		if !sameRelayTaskStage(t, task) {
			break
		}
		if t.Status != "failed" {
			break
		}
		if !issuerelay.IsTransientRelayTaskError(relayTaskErrorText(t, "", "")) {
			break
		}
		prior++
	}
	return prior + 1, true
}

func sameRelayTaskStage(a, b db.AgentTaskQueue) bool {
	if !sameUUID(a.AgentID, b.AgentID) {
		return false
	}
	if relayNoteMentionsFullTest(a.HandoffNote.String) != relayNoteMentionsFullTest(b.HandoffNote.String) {
		return false
	}
	ka, kb := relayTaskStageKey(a), relayTaskStageKey(b)
	if !strings.HasPrefix(ka, "Relay round ") || !strings.HasPrefix(kb, "Relay round ") {
		return false
	}
	return ka == kb
}

func relayTaskStageKey(task db.AgentTaskQueue) string {
	return relayFirstLine(task.HandoffNote.String)
}

func relayTaskErrorText(task db.AgentTaskQueue, rawOutput, failureReason string) string {
	var parts []string
	add := func(raw string) {
		s := strings.TrimSpace(raw)
		if s == "" {
			return
		}
		for _, existing := range parts {
			if strings.Contains(existing, s) {
				return
			}
		}
		parts = append(parts, s)
	}
	add(task.Error.String)
	add(rawOutput)
	add(task.FailureReason.String)
	add(failureReason)
	return strings.Join(parts, "\n")
}

func relayFirstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}

func (h *Handler) postRelaySystemComment(ctx context.Context, issue db.Issue, content string) {
	created, err := h.Queries.CreateComment(ctx, db.CreateCommentParams{
		ID:          dbid.NewV7(),
		IssueID:     issue.ID,
		WorkspaceID: issue.WorkspaceID,
		AuthorType:  "system",
		AuthorID:    pgtype.UUID{Valid: true},
		Content:     content,
		Type:        "system",
		ParentID:    pgtype.UUID{Valid: false},
	})
	if err != nil {
		slog.Warn("relay transient retry: create system comment failed", "issue_id", uuidToString(issue.ID), "error", err)
		return
	}
	comment := created.Comment()
	h.publish(protocol.EventCommentCreated, uuidToString(issue.WorkspaceID), "system", "", map[string]any{
		"comment": map[string]any{
			"id":          uuidToString(comment.ID),
			"issue_id":    uuidToString(comment.IssueID),
			"author_type": comment.AuthorType,
			"author_id":   uuidToString(comment.AuthorID),
			"content":     comment.Content,
			"type":        comment.Type,
			"revision":    comment.Revision,
		},
		"issue_title":    issue.Title,
		"issue_revision": created.IssueRevision,
	})
}

// errRelayRevisionLost reports that the run's revision changed between reading
// it and applying a transition, so the swap matched no row.
var errRelayRevisionLost = errors.New("relay revision changed")

// applyRelayPlan performs the plan's transition and decision writes in one
// transaction under the revision CAS.
func (h *Handler) applyRelayPlan(ctx context.Context, task db.AgentTaskQueue, run db.IssueRelayRun, plan issuerelay.Plan, resolveDecisionID pgtype.UUID) (db.IssueRelayRun, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		slog.Warn("relay advance: begin failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, err
	}
	defer tx.Rollback(ctx)
	qtx := h.Queries.WithTx(tx)

	deliveryJSON, deliveryStatus := h.relayDeliveryPayload(ctx, qtx, run, plan)

	if plan.NewDecision != nil {
		options, marshalErr := json.Marshal(plan.NewDecision.Options)
		if marshalErr != nil || plan.NewDecision.Options == nil {
			options = []byte("[]")
		}
		if _, err := qtx.CreateIssueRelayDecision(ctx, db.CreateIssueRelayDecisionParams{
			ID:             dbid.NewV7(),
			RelayRunID:     run.ID,
			WorkspaceID:    run.WorkspaceID,
			IssueID:        run.IssueID,
			Round:          run.Round,
			Category:       plan.NewDecision.Category,
			Title:          plan.NewDecision.Title,
			ContextSummary: plan.NewDecision.Context,
			OptionsJson:    options,
			Status:         issuerelay.StatusPending,
		}); err != nil {
			slog.Warn("relay advance: create decision failed", "relay_run_id", uuidToString(run.ID), "error", err)
			return run, err
		}
	}

	advanced, err := qtx.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                  run.ID,
		Revision:            run.Revision,
		Stage:               plan.Stage,
		Round:               int32(plan.Round),
		LastProcessedTaskID: task.ID,
		PendingHandoffNote:  textOrNull(plan.Handoff),
		LastSummary:         textOrNull(plan.Summary),
		BlockedReason:       textOrNull(plan.BlockedReason),
		FullTestCmd:         textOrNull(plan.FullTestCmd),
		SetDelivery:         true,
		DeliveryJson:        deliveryJSON,
		DeliveryStatus:      deliveryStatus,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return run, errRelayRevisionLost
	}
	if err != nil {
		slog.Warn("relay advance: swap failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, err
	}
	if plan.ResolveB1 != nil && resolveDecisionID.Valid {
		if err := resolveRelayDecisionInTx(ctx, qtx, resolveDecisionID, run, plan.ResolveB1); err != nil {
			slog.Warn("relay advance: record lead decision failed", "relay_run_id", uuidToString(run.ID), "error", err)
			return run, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		slog.Warn("relay advance: commit failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return run, err
	}
	if advanced.Stage == issuerelay.StageApproved {
		// An approval completes a prerequisite for every relay queued behind
		// this issue.
		h.releaseDependentRelays(ctx, run.WorkspaceID, run.IssueID)
	}
	return advanced, nil
}

// resolveRelayDecisionInTx records the lead agent's B1 answer on its decision
// row, in the same transaction that advanced the run.
func resolveRelayDecisionInTx(ctx context.Context, qtx *db.Queries, decisionID pgtype.UUID, run db.IssueRelayRun, resolution *issuerelay.B1Resolution) error {
	note := resolution.Rationale
	if resolution.Escalated {
		note = "Lead agent escalated to a person. " + note
	}
	_, err := qtx.ResolveIssueRelayDecision(ctx, db.ResolveIssueRelayDecisionParams{
		ID:                  decisionID,
		Status:              issuerelay.StatusResolved,
		DecisionSource:      textOrNull(issuerelay.SourceLeadAgent),
		ChosenOption:        textOrNull(resolution.Chosen),
		ResolutionNote:      textOrNull(note),
		ResolvedByActorType: textOrNull("agent"),
		ResolvedByActorID:   run.LeadAgentID,
		FromStatuses:        []string{issuerelay.StatusPending},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}

// notifyRelayBlocked tells each person responsible for the issue that the relay
// stopped and why.
func (h *Handler) notifyRelayBlocked(ctx context.Context, issue db.Issue, run db.IssueRelayRun, plan issuerelay.Plan, failureReason string) {
	details := map[string]string{
		"relay_run_id":   uuidToString(run.ID),
		"issue_id":       uuidToString(issue.ID),
		"stage":          run.Stage,
		"blocked_reason": plan.BlockedReason,
		"failure_reason": failureReason,
	}
	// Point the notice at the decision it asks about so the inbox can deep-link
	// to the B2 card instead of the bare issue.
	var webhookDecision *relayBlockedWebhookDecision
	if pending, err := h.Queries.GetLatestPendingIssueRelayDecision(ctx, run.ID); err == nil {
		decisionID := uuidToString(pending.ID)
		details["decision_id"] = decisionID
		webhookDecision = &relayBlockedWebhookDecision{
			ID:      decisionID,
			Title:   pending.Title,
			Context: clipText(pending.ContextSummary, 4000),
		}
	} else if plan.NewDecision != nil {
		webhookDecision = &relayBlockedWebhookDecision{
			Title:   plan.NewDecision.Title,
			Context: clipText(plan.NewDecision.Context, 4000),
		}
	}
	encoded, _ := json.Marshal(details)
	title := clipText(relayIssueLabel(issue)+" relay blocked", 200)
	body := plan.BlockedReason
	if plan.NewDecision != nil {
		title = plan.NewDecision.Title
		body = plan.NewDecision.Context
	}
	for _, recipient := range h.relayRecipients(ctx, issue, run) {
		_, _, err := inbox.Deliver(ctx, h.Queries, h.Bus, inbox.Notification{
			Params: db.CreateInboxItemParams{
				ID:            dbid.NewV7(),
				WorkspaceID:   issue.WorkspaceID,
				RecipientType: "member",
				RecipientID:   recipient,
				Type:          relayInboxType,
				Severity:      "action_required",
				IssueID:       issue.ID,
				Title:         title,
				Body:          textOrNull(body),
				ActorType:     textOrNull("system"),
				ActorID:       pgtype.UUID{},
				Details:       encoded,
			},
			IssueStatus:       &issue.Status,
			IgnorePreferences: true,
		})
		if err != nil {
			slog.Warn("relay blocked notice failed", "relay_run_id", uuidToString(run.ID), "recipient_id", uuidToString(recipient), "error", err)
		}
	}
	wsCfg := h.loadWorkspaceRelayGuardrails(ctx, issue.WorkspaceID)
	if wsCfg.WebhookURL != "" {
		dispatchRelayBlockedWebhook(wsCfg.WebhookURL, relayBlockedWebhookPayload{
			Event:           "relay.blocked",
			WorkspaceID:     uuidToString(issue.WorkspaceID),
			IssueID:         uuidToString(issue.ID),
			IssueIdentifier: service.IssueIdentifier(h.getIssuePrefix(ctx, issue.WorkspaceID), issue.Number),
			IssueTitle:      issue.Title,
			RelayRunID:      uuidToString(run.ID),
			Stage:           run.Stage,
			Round:           run.Round,
			BlockedReason:   plan.BlockedReason,
			FailureReason:   failureReason,
			Decision:        webhookDecision,
		})
	}
}

// relayRecipients is the relay's initiator plus the issue's member creator and
// assignee, deduplicated. Agents are excluded: only a person can settle a B2.
func (h *Handler) relayRecipients(ctx context.Context, issue db.Issue, run db.IssueRelayRun) []pgtype.UUID {
	seen := make(map[string]bool, 4)
	out := make([]pgtype.UUID, 0, 3)
	add := func(id pgtype.UUID) {
		if !id.Valid || seen[uuidToString(id)] {
			return
		}
		if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: id, WorkspaceID: issue.WorkspaceID}); err != nil {
			return
		}
		seen[uuidToString(id)] = true
		out = append(out, id)
	}
	add(run.CreatedByUserID)
	if issue.CreatorType == "member" {
		add(issue.CreatorID)
	}
	if issue.AssigneeType.Valid && issue.AssigneeType.String == "member" {
		add(issue.AssigneeID)
	}
	add(issue.RequesterUserID)
	return out
}

// relayIssueLabel renders the issue's identifier for a notice title.
func relayIssueLabel(issue db.Issue) string {
	return "#" + strconv.Itoa(int(issue.Number))
}

func sameUUID(a, b pgtype.UUID) bool {
	return a.Valid && b.Valid && a.Bytes == b.Bytes
}

func agentIDOrInvalid(agent db.Agent) pgtype.UUID {
	if !agent.ID.Valid {
		return pgtype.UUID{}
	}
	return agent.ID
}

func textOrNull(s string) pgtype.Text {
	s = strings.TrimSpace(s)
	return pgtype.Text{String: s, Valid: s != ""}
}

func textToPtrValue(t pgtype.Text) string {
	if t.Valid {
		return t.String
	}
	return ""
}

func clipText(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

// relayTerminalOutput extracts the text a terminal task report carries: the
// error on failure, otherwise the run's final output, which is empty when the
// agent answered with nothing but the report it posted as a comment.
func relayTerminalOutput(result []byte, errMsg string) string {
	if errMsg != "" {
		return errMsg
	}
	var payload struct {
		Output string `json:"output"`
	}
	if json.Unmarshal(result, &payload) == nil {
		return payload.Output
	}
	return string(result)
}

package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// RelayWaitingBlocker is one direct prerequisite a queued relay still waits on,
// rendered in the relay response so the board and the management agent can show
// who is missing without a second request.
type RelayWaitingBlocker struct {
	IssueID    string  `json:"issue_id"`
	Identifier string  `json:"identifier"`
	Title      string  `json:"title"`
	Status     string  `json:"status"`
	RelayStage *string `json:"relay_stage"`
}

// relayBlocker is one direct prerequisite with everything dependency release
// needs to decide whether it is ready.
type relayBlocker struct {
	ID         pgtype.UUID
	ProjectID  pgtype.UUID
	Number     int32
	Title      string
	Status     string
	Closed     bool
	RelayStage string
	Delivery   *issuerelay.Delivery
}

// ready applies the two completion signals: the prerequisite issue is closed
// (done/cancelled or a done/closed category status), or its relay is approved.
func (b relayBlocker) ready() bool {
	return b.Closed || b.RelayStage == issuerelay.StageApproved
}

func relayBlockersReady(blockers []relayBlocker) bool {
	for _, blocker := range blockers {
		if !blocker.ready() {
			return false
		}
	}
	return true
}

// relayShowsWaiting reports whether the run presents the prerequisites it is
// waiting on: the queued stage, or a pause that was taken from it.
func relayShowsWaiting(run db.IssueRelayRun) bool {
	if run.Stage == issuerelay.StageQueuedDependency {
		return true
	}
	return run.Stage == issuerelay.StagePaused && run.PausedFromStage.String == issuerelay.StageQueuedDependency
}

// loadRelayBlockers reads an issue's direct prerequisites plus the relay stage
// each one carries, in two queries for the whole set.
func (h *Handler) loadRelayBlockers(ctx context.Context, workspaceID, issueID pgtype.UUID) ([]relayBlocker, error) {
	rows, err := h.Queries.ListIssueBlockers(ctx, db.ListIssueBlockersParams{
		WorkspaceID: workspaceID,
		IssueIds:    []pgtype.UUID{issueID},
	})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	blockerIDs := make([]pgtype.UUID, len(rows))
	for i, row := range rows {
		blockerIDs[i] = row.ID
	}
	runs, err := h.Queries.ListIssueRelayRunsByIssueIDs(ctx, db.ListIssueRelayRunsByIssueIDsParams{
		WorkspaceID: workspaceID,
		IssueIds:    blockerIDs,
	})
	if err != nil {
		return nil, err
	}
	byIssue := make(map[[16]byte]db.IssueRelayRun, len(runs))
	for _, run := range runs {
		byIssue[run.IssueID.Bytes] = run
	}
	out := make([]relayBlocker, 0, len(rows))
	for _, row := range rows {
		blocker := relayBlocker{
			ID:        row.ID,
			ProjectID: row.ProjectID,
			Number:    row.Number,
			Title:     row.Title,
			Status:    row.Status,
			Closed:    row.Closed.Bool,
		}
		if run, ok := byIssue[row.ID.Bytes]; ok {
			blocker.RelayStage = run.Stage
			blocker.Delivery = relayApprovedDelivery(run)
		}
		out = append(out, blocker)
	}
	return out, nil
}

// relayApprovedDelivery decodes the delivery card of an approved prerequisite.
func relayApprovedDelivery(run db.IssueRelayRun) *issuerelay.Delivery {
	if run.Stage != issuerelay.StageApproved || len(run.DeliveryJson) == 0 {
		return nil
	}
	var delivery issuerelay.Delivery
	if json.Unmarshal(run.DeliveryJson, &delivery) != nil || delivery.IsZero() {
		return nil
	}
	return &delivery
}

// relayBlockedReason counts the prerequisites still missing. The reason is
// persisted and read by every relay reader, so it never names one: per-viewer
// identity is rendered from waiting_on_blockers instead.
func relayBlockedReason(blockers []relayBlocker) string {
	pending := 0
	for _, blocker := range blockers {
		if !blocker.ready() {
			pending++
		}
	}
	switch pending {
	case 0:
		return ""
	case 1:
		return "Waiting for 1 prerequisite"
	default:
		return fmt.Sprintf("Waiting for %d prerequisites", pending)
	}
}

// relayPrerequisiteContext is the context a released coder starts from: which
// prerequisites finished and, when the relay approved them, the delivery they
// left behind. It belongs to the dispatched task's handoff note only: the
// relay's persisted notes are read by every viewer, so they stay identity-free.
func relayPrerequisiteContext(blockers []relayBlocker, prefix string) string {
	lines := make([]string, 0, len(blockers))
	for _, blocker := range blockers {
		identifier := service.IssueIdentifier(prefix, blocker.Number)
		if blocker.RelayStage == issuerelay.StageApproved {
			line := fmt.Sprintf("- %s %s (relay approved", identifier, blocker.Title)
			if blocker.Delivery != nil {
				if blocker.Delivery.CommitSHA != "" {
					line += ", commit " + blocker.Delivery.CommitSHA
				}
				if blocker.Delivery.Branch != "" {
					line += " on " + blocker.Delivery.Branch
				}
				if summary := strings.TrimSpace(blocker.Delivery.TestSummary); summary != "" {
					line += ", tests: " + clipText(summary, 200)
				}
			}
			lines = append(lines, line+")")
			continue
		}
		lines = append(lines, fmt.Sprintf("- %s %s (closed)", identifier, blocker.Title))
	}
	return strings.Join(lines, "\n")
}

// waitingBlockerResponses renders the unmet prerequisites of one issue that the
// viewer may see.
func (h *Handler) waitingBlockerResponses(ctx context.Context, workspaceID, issueID pgtype.UUID, hidden projectaccess.Hidden) []RelayWaitingBlocker {
	blockers, err := h.loadRelayBlockers(ctx, workspaceID, issueID)
	if err != nil {
		slog.Warn("relay waiting blockers failed", "issue_id", uuidToString(issueID), "error", err)
		return []RelayWaitingBlocker{}
	}
	prefix := h.getIssuePrefix(ctx, workspaceID)
	return relayWaitingBlockerResponses(blockers, prefix, hidden)
}

// waitingBlockerResponsesForRequest resolves the caller's hidden projects; a
// failed lookup lists nothing rather than leak a prerequisite the caller may
// not see.
func (h *Handler) waitingBlockerResponsesForRequest(r *http.Request, run db.IssueRelayRun) []RelayWaitingBlocker {
	hidden, err := h.hiddenProjects(r, uuidToString(run.WorkspaceID))
	if err != nil {
		slog.Warn("relay waiting blockers: resolve project access failed", "issue_id", uuidToString(run.IssueID), "error", err)
		return []RelayWaitingBlocker{}
	}
	return h.waitingBlockerResponses(r.Context(), run.WorkspaceID, run.IssueID, hidden)
}

func relayWaitingBlockerResponses(blockers []relayBlocker, prefix string, hidden projectaccess.Hidden) []RelayWaitingBlocker {
	out := make([]RelayWaitingBlocker, 0, len(blockers))
	for _, blocker := range blockers {
		if blocker.ready() || !hidden.CanSeeProject(blocker.ProjectID) {
			continue
		}
		item := RelayWaitingBlocker{
			IssueID:    uuidToString(blocker.ID),
			Identifier: service.IssueIdentifier(prefix, blocker.Number),
			Title:      blocker.Title,
			Status:     blocker.Status,
		}
		if blocker.RelayStage != "" {
			stage := blocker.RelayStage
			item.RelayStage = &stage
		}
		out = append(out, item)
	}
	return out
}

// boardBlockersByIssue batches both the direct prerequisite IDs (retained even
// after completion so the overview pipeline DAG can render full upstream edges)
// and the unmet waiting-blocker cards for queued relays in a single
// ListIssueBlockers query. Every requested issue gets a non-nil slice so no row
// serializes the list as null, and private projects the caller cannot see are
// excluded from both outputs.
func (h *Handler) boardBlockersByIssue(
	ctx context.Context,
	workspaceID pgtype.UUID,
	issueIDs []pgtype.UUID,
	queuedIssueIDs []pgtype.UUID,
	hidden projectaccess.Hidden,
) (map[string][]string, map[string][]RelayWaitingBlocker) {
	blockedBy := make(map[string][]string, len(issueIDs))
	waiting := make(map[string][]RelayWaitingBlocker, len(queuedIssueIDs))
	for _, issueID := range issueIDs {
		blockedBy[uuidToString(issueID)] = []string{}
	}
	queuedSet := make(map[string]struct{}, len(queuedIssueIDs))
	for _, issueID := range queuedIssueIDs {
		key := uuidToString(issueID)
		waiting[key] = []RelayWaitingBlocker{}
		queuedSet[key] = struct{}{}
	}
	if len(issueIDs) == 0 {
		return blockedBy, waiting
	}
	rows, err := h.Queries.ListIssueBlockers(ctx, db.ListIssueBlockersParams{
		WorkspaceID: workspaceID,
		IssueIds:    issueIDs,
	})
	if err != nil {
		slog.Warn("relay board blockers failed", "workspace_id", uuidToString(workspaceID), "error", err)
		return blockedBy, waiting
	}

	seenBlocked := make(map[string]map[string]struct{}, len(issueIDs))
	openQueuedBlockerIDs := make([]pgtype.UUID, 0)
	seenQueuedBlocker := make(map[[16]byte]struct{})
	for _, row := range rows {
		if !hidden.CanSeeProject(row.ProjectID) {
			continue
		}
		issueKey := uuidToString(row.IssueID)
		blockerKey := uuidToString(row.ID)
		seen := seenBlocked[issueKey]
		if seen == nil {
			seen = make(map[string]struct{})
			seenBlocked[issueKey] = seen
		}
		if _, dup := seen[blockerKey]; !dup {
			seen[blockerKey] = struct{}{}
			blockedBy[issueKey] = append(blockedBy[issueKey], blockerKey)
		}
		if _, isQueued := queuedSet[issueKey]; isQueued && !row.Closed.Bool {
			if _, added := seenQueuedBlocker[row.ID.Bytes]; !added {
				seenQueuedBlocker[row.ID.Bytes] = struct{}{}
				openQueuedBlockerIDs = append(openQueuedBlockerIDs, row.ID)
			}
		}
	}
	if len(openQueuedBlockerIDs) == 0 {
		return blockedBy, waiting
	}
	runs, err := h.Queries.ListIssueRelayRunsByIssueIDs(ctx, db.ListIssueRelayRunsByIssueIDsParams{
		WorkspaceID: workspaceID,
		IssueIds:    openQueuedBlockerIDs,
	})
	if err != nil {
		slog.Warn("relay waiting blocker runs failed", "workspace_id", uuidToString(workspaceID), "error", err)
		return blockedBy, waiting
	}
	stageByIssue := make(map[[16]byte]string, len(runs))
	for _, run := range runs {
		stageByIssue[run.IssueID.Bytes] = run.Stage
	}
	prefix := h.getIssuePrefix(ctx, workspaceID)
	for _, row := range rows {
		issueKey := uuidToString(row.IssueID)
		if _, isQueued := queuedSet[issueKey]; !isQueued {
			continue
		}
		relayStage := stageByIssue[row.ID.Bytes]
		closed := row.Closed.Bool
		if closed || relayStage == issuerelay.StageApproved || !hidden.CanSeeProject(row.ProjectID) {
			continue
		}
		item := RelayWaitingBlocker{
			IssueID:    uuidToString(row.ID),
			Identifier: service.IssueIdentifier(prefix, row.Number),
			Title:      row.Title,
			Status:     row.Status,
		}
		if relayStage != "" {
			stage := relayStage
			item.RelayStage = &stage
		}
		waiting[issueKey] = append(waiting[issueKey], item)
	}
	return blockedBy, waiting
}

// releaseDependentRelays releases the queued relays that wait on issueID once
// every direct prerequisite of each is ready. The completion of an upstream
// relay (approved) and the closing of an upstream issue are the two events that
// can make a prerequisite ready, so both call this.
func (h *Handler) releaseDependentRelays(ctx context.Context, workspaceID, issueID pgtype.UUID) {
	dependents, err := h.Queries.ListIssueDependents(ctx, db.ListIssueDependentsParams{
		WorkspaceID: workspaceID,
		IssueID:     issueID,
	})
	if err != nil {
		slog.Warn("release dependent relays: list dependents failed", "issue_id", uuidToString(issueID), "error", err)
		return
	}
	if len(dependents) == 0 {
		return
	}
	issueIDs := make([]pgtype.UUID, len(dependents))
	for i, dependent := range dependents {
		issueIDs[i] = dependent.ID
	}
	runs, err := h.Queries.ListQueuedIssueRelayRunsByIssueIDs(ctx, db.ListQueuedIssueRelayRunsByIssueIDsParams{
		WorkspaceID: workspaceID,
		IssueIds:    issueIDs,
	})
	if err != nil {
		slog.Warn("release dependent relays: list queued runs failed", "issue_id", uuidToString(issueID), "error", err)
		return
	}
	for _, run := range runs {
		h.releaseQueuedRelayByID(ctx, workspaceID, run)
	}
}

// releaseQueuedRelayForIssue rechecks the issue's own queued relay, for the
// write that removed or changed its blocked_by edges.
func (h *Handler) releaseQueuedRelayForIssue(ctx context.Context, issue db.Issue) {
	run, found, err := h.loadIssueRelayRun(ctx, issue.ID)
	if err != nil || !found || run.Stage != issuerelay.StageQueuedDependency {
		return
	}
	h.releaseQueuedRelayByID(ctx, issue.WorkspaceID, run)
}

// releaseQueuedRelayByID loads the issue a queued run belongs to and releases
// it. A run that stayed queued publishes nothing; the caller already answered.
func (h *Handler) releaseQueuedRelayByID(ctx context.Context, workspaceID pgtype.UUID, run db.IssueRelayRun) {
	issue, err := h.Queries.GetIssue(ctx, run.IssueID)
	if err != nil {
		slog.Warn("release queued relay: load issue failed", "relay_run_id", uuidToString(run.ID), "error", err)
		return
	}
	released, err := h.releaseQueuedRelay(ctx, issue, run, run.CreatedByUserID)
	if err != nil {
		slog.Warn("release queued relay failed", "relay_run_id", uuidToString(run.ID), "issue_id", uuidToString(issue.ID), "error", err)
		return
	}
	if released.Revision == run.Revision {
		return
	}
	h.publishRelayUpdated(ctx, issue, released)
}

// releaseQueuedRelay moves a queued run into coding and dispatches its first
// round when every direct prerequisite is ready. The revision CAS makes two
// prerequisites finishing at once safe: one release wins the swap, the other
// loses it and dispatches nothing. A run whose prerequisites are still unmet,
// or whose revision moved, is returned unchanged.
func (h *Handler) releaseQueuedRelay(ctx context.Context, issue db.Issue, run db.IssueRelayRun, actorUserID pgtype.UUID) (db.IssueRelayRun, error) {
	if run.Stage != issuerelay.StageQueuedDependency {
		return run, nil
	}
	blockers, err := h.loadRelayBlockers(ctx, issue.WorkspaceID, issue.ID)
	if err != nil {
		return run, err
	}
	if !relayBlockersReady(blockers) {
		return run, nil
	}
	prefix := h.getIssuePrefix(ctx, issue.WorkspaceID)
	// The coder's task may name the prerequisites it continues from, but the
	// pending note is persisted and returned by every relay read, so it stays
	// identity-free.
	dispatchNote := issuerelay.StartNoteWithBlockers(
		issuerelay.DefaultMaxTotalRounds,
		textToPtrValue(run.FocusedTestCmd),
		relayPrerequisiteContext(blockers, prefix),
	)
	pendingNote := issuerelay.StartNote(issuerelay.DefaultMaxTotalRounds, textToPtrValue(run.FocusedTestCmd))
	released, err := h.Queries.AdvanceIssueRelayRunWithRevision(ctx, db.AdvanceIssueRelayRunWithRevisionParams{
		ID:                 run.ID,
		Revision:           run.Revision,
		Stage:              issuerelay.StageCoding,
		Round:              1,
		PendingHandoffNote: textOrNull(pendingNote),
		BlockedReason:      textOrNull(""),
		// The released run starts a new delivery lifecycle.
		SetDelivery:    true,
		DeliveryJson:   nil,
		DeliveryStatus: pgtype.Text{},
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if reloaded, found, loadErr := h.loadIssueRelayRun(ctx, issue.ID); loadErr == nil && found {
			return reloaded, nil
		}
		return run, nil
	}
	if err != nil {
		return run, err
	}
	dispatched, dispatchErr := h.dispatchReleasedRelayStage(ctx, issue, released, actorUserID, dispatchNote)
	if dispatchErr != nil {
		// The run is now coding with no active task, which Resume repairs.
		return released, dispatchErr
	}
	return dispatched, nil
}

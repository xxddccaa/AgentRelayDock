package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	dualReviewNoteMaxRunes = 1200
	dualReviewContextIntro = "Independent secondary dual-review (read-only: inspect the diff for bugs, security risks, edge cases, and regressions; do not edit files)."
)

// DispatchIssueRelayDualReviewRequest asks a second independent reviewer agent
// to review the issue's relay changes in a clean session.
type DispatchIssueRelayDualReviewRequest struct {
	SecondaryReviewerAgentID string `json:"secondary_reviewer_agent_id"`
	Note                     string `json:"note"`
}

// DispatchIssueRelayDualReviewResponse identifies the enqueued independent
// secondary review task and both reviewer agents.
type DispatchIssueRelayDualReviewResponse struct {
	TaskID                   string `json:"task_id"`
	SecondaryReviewerAgentID string `json:"secondary_reviewer_agent_id"`
	PrimaryReviewerAgentID   string `json:"primary_reviewer_agent_id"`
	IssueID                  string `json:"issue_id"`
}

// DispatchIssueRelayDualReview enqueues a standalone force_fresh_session review
// task for a distinct secondary reviewer without altering the active single-
// reviewer 8+2 state machine.
func (h *Handler) DispatchIssueRelayDualReview(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, humanActorOnlyMessage)
		return
	}
	if _, ok := h.workspaceMember(w, r, uuidToString(issue.WorkspaceID)); !ok {
		return
	}
	var req DispatchIssueRelayDualReviewRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	rawSecondaryID := strings.TrimSpace(req.SecondaryReviewerAgentID)
	if rawSecondaryID == "" {
		writeError(w, http.StatusBadRequest, "secondary_reviewer_agent_id is required")
		return
	}
	secondaryID, ok := parseUUIDOrBadRequest(w, rawSecondaryID, "secondary_reviewer_agent_id")
	if !ok {
		return
	}
	note := strings.TrimSpace(req.Note)
	if len([]rune(note)) > dualReviewNoteMaxRunes {
		writeError(w, http.StatusBadRequest, "note is too long")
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

	secondaryAgent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{
		ID:          secondaryID,
		WorkspaceID: issue.WorkspaceID,
	})
	if err != nil {
		if writeQueryCancellation(w, r, err) {
			return
		}
		writeError(w, http.StatusBadRequest, "secondary reviewer agent not found in this workspace")
		return
	}
	if secondaryAgent.ArchivedAt.Valid {
		writeError(w, http.StatusBadRequest, "secondary reviewer agent is archived")
		return
	}
	if !secondaryAgent.RuntimeID.Valid {
		writeError(w, http.StatusBadRequest, "secondary reviewer agent has no runtime and cannot run")
		return
	}
	// Anti-self-review: compare resolved agent UUIDs so equivalent spellings of
	// the coder or primary reviewer cannot bypass independence.
	if sameUUID(secondaryAgent.ID, run.CoderAgentID) {
		writeError(w, http.StatusBadRequest, "secondary_reviewer_agent_id must differ from coder_agent_id")
		return
	}
	if sameUUID(secondaryAgent.ID, run.ReviewerAgentID) {
		writeError(w, http.StatusBadRequest, "secondary_reviewer_agent_id must differ from reviewer_agent_id")
		return
	}

	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	reviewContext := dualReviewContextIntro
	if note != "" {
		reviewContext += "\n\nFocus note:\n" + note
	}
	handoff := issuerelay.ReviewNote(int(run.Round), int(run.MaxTotalRounds), int(run.MaxContextRounds), reviewContext)

	// Do not bind active_task_id: relayShouldProcess ignores unbound tasks so
	// the secondary review never mutates the single-reviewer 8+2 state machine.
	task, err := h.TaskService.EnqueueRelayTask(r.Context(), issue, secondaryAgent.ID, true, handoff, parseUUID(userID))
	if err != nil {
		h.writeRelayDispatchError(w, r, issue, run, err)
		return
	}
	writeJSON(w, http.StatusOK, DispatchIssueRelayDualReviewResponse{
		TaskID:                   uuidToString(task.ID),
		SecondaryReviewerAgentID: uuidToString(secondaryAgent.ID),
		PrimaryReviewerAgentID:   uuidToString(run.ReviewerAgentID),
		IssueID:                  uuidToString(issue.ID),
	})
}

package handler

import (
	"log/slog"
	"net/http"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// GetWorkspaceRelayMetrics returns the workspace-wide 8+2 observability
// summary. Private projects the caller has not joined stay excluded like they
// are on the relay board: a metric that counts a hidden run leaks its
// existence through the totals.
func (h *Handler) GetWorkspaceRelayMetrics(w http.ResponseWriter, r *http.Request) {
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
	metrics, err := h.Queries.GetWorkspaceRelayMetrics(r.Context(), db.GetWorkspaceRelayMetricsParams{
		WorkspaceID:      wsUUID,
		HiddenProjectIds: hidden.Param(),
	})
	if err != nil {
		slog.Warn("get workspace relay metrics failed", "workspace_id", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load relay metrics")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"metrics": metrics})
}

package handler

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/issuerelay"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const stuckRelayTaskFailureReason = "watchdog_stuck_idle"

type stuckRelayCandidate struct {
	runID             pgtype.UUID
	revision          int32
	issueID           pgtype.UUID
	stage             string
	round             int32
	maxContextRounds  int32
	taskID            pgtype.UUID
	taskStatus        string
	taskCreatedAt     pgtype.Timestamptz
	taskStartedAt     pgtype.Timestamptz
	runtimeLastSeenAt pgtype.Timestamptz
	lastMessageAt     pgtype.Timestamptz
	taskHandoffNote   pgtype.Text
	rescueCount       int
}

const listStuckRelayCandidatesSQL = `
SELECT r.id,
       r.revision,
       r.issue_id,
       r.stage,
       r.round,
       r.max_context_rounds,
       t.id,
       t.status,
       t.created_at,
       t.started_at,
       rt.last_seen_at AS runtime_last_seen_at,
       (
           SELECT MAX(tm.created_at)
           FROM task_message tm
           WHERE tm.task_id = t.id
       ) AS last_message_at,
       t.handoff_note,
       (
           SELECT COUNT(*)::int
           FROM comment c
           WHERE c.issue_id = r.issue_id
             AND c.type = 'system'
             -- Literal POSITION avoids regex cost and LIKE wildcard issues with '_' while closing on ']' so round=1 never matches round=10.
             AND POSITION('[' || $2 || ' relay_run_id=' || r.id::text || ' round=' || r.round::text || ']' IN c.content) > 0
       ) AS rescue_count
FROM issue_relay_run r
JOIN agent_task_queue t
  ON t.id = r.active_task_id
 AND t.issue_id = r.issue_id
LEFT JOIN agent_runtime rt
  ON rt.id = t.runtime_id
WHERE r.stage IN ('coding', 'reviewing', 'b1_pending', 'full_testing')
  AND t.status = 'running'
  AND NOT EXISTS (
      SELECT 1 FROM issue_relay_decision d
      WHERE d.relay_run_id = r.id
        AND LOWER(d.category) = 'b2'
        AND d.status = 'pending'
  )
ORDER BY COALESCE(t.started_at, t.created_at) ASC, r.id ASC
LIMIT $1
`

// SweepStuckRelayTasks finds running relay tasks that have exceeded the
// configured idle threshold, safely detaches and cancels them, and
// redispatches the same stage without consuming a round.
func (h *Handler) SweepStuckRelayTasks(ctx context.Context) error {
	cfg := issuerelay.LoadStuckTaskWatchdogConfig()
	if !cfg.Enabled() {
		return nil
	}
	candidates, err := h.listStuckRelayCandidates(ctx, relayOrphanSweepLimit)
	if err != nil {
		return err
	}
	now := time.Now()
	for _, c := range candidates {
		h.rescueStuckRelayTask(ctx, cfg, now, c)
	}
	return nil
}

func (h *Handler) listStuckRelayCandidates(ctx context.Context, limit int) ([]stuckRelayCandidate, error) {
	rows, err := h.DB.Query(ctx, listStuckRelayCandidatesSQL, limit, issuerelay.WatchdogRescueMarker)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []stuckRelayCandidate
	for rows.Next() {
		var c stuckRelayCandidate
		if err := rows.Scan(
			&c.runID,
			&c.revision,
			&c.issueID,
			&c.stage,
			&c.round,
			&c.maxContextRounds,
			&c.taskID,
			&c.taskStatus,
			&c.taskCreatedAt,
			&c.taskStartedAt,
			&c.runtimeLastSeenAt,
			&c.lastMessageAt,
			&c.taskHandoffNote,
			&c.rescueCount,
		); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (h *Handler) rescueStuckRelayTask(ctx context.Context, cfg issuerelay.StuckTaskWatchdogConfig, now time.Time, c stuckRelayCandidate) {
	decision := issuerelay.EvaluateStuckTask(cfg, issuerelay.StuckTaskInput{
		Stage:             c.stage,
		TaskStatus:        c.taskStatus,
		HasPendingB2:      false,
		RescueCount:       c.rescueCount,
		CreatedAt:         timestamptzTime(c.taskCreatedAt),
		StartedAt:         timestamptzTime(c.taskStartedAt),
		RuntimeLastSeenAt: timestamptzTime(c.runtimeLastSeenAt),
		LastMessageAt:     timestamptzTime(c.lastMessageAt),
		Now:               now,
	})
	if !decision.ShouldRescue {
		return
	}

	role, fresh := issuerelay.ResumeStage(c.stage, int(c.round), int(c.maxContextRounds))
	if role == issuerelay.RoleNone {
		return
	}

	// Claim and detach active_task_id before cancelling the task so the
	// cancel path does not pause this relay run as a user/system interruption.
	claimed, err := h.Queries.ClearOrphanedIssueRelayActiveTask(ctx, db.ClearOrphanedIssueRelayActiveTaskParams{
		ID:                   c.runID,
		Revision:             c.revision,
		ExpectedActiveTaskID: c.taskID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return
	}
	if err != nil {
		slog.Warn("relay stuck watchdog: clear active task failed", "relay_run_id", uuidToString(c.runID), "error", err)
		return
	}

	idleMinutes := int(decision.IdleFor / time.Minute)
	if h.TaskService != nil {
		reason := fmt.Sprintf("%s: task idle for %d minutes without activity", stuckRelayTaskFailureReason, idleMinutes)
		if _, err := h.TaskService.CancelTaskWithReason(ctx, c.taskID, reason, stuckRelayTaskFailureReason); err != nil {
			slog.Warn("relay stuck watchdog: cancel task failed", "relay_run_id", uuidToString(claimed.ID), "task_id", uuidToString(c.taskID), "error", err)
			// Restore active_task_id so the orphan sweep does not concurrently
			// redispatch while the stuck task may still be running and bypass MaxRescues.
			if _, rebindErr := h.Queries.SetIssueRelayRunActiveTask(ctx, db.SetIssueRelayRunActiveTaskParams{
				ID:           claimed.ID,
				Stage:        claimed.Stage,
				Round:        claimed.Round,
				ActiveTaskID: c.taskID,
			}); rebindErr != nil && !errors.Is(rebindErr, pgx.ErrNoRows) {
				slog.Warn("relay stuck watchdog: restore active task failed", "relay_run_id", uuidToString(claimed.ID), "task_id", uuidToString(c.taskID), "error", rebindErr)
			}
			return
		}
	}

	issue, err := h.Queries.GetIssue(ctx, claimed.IssueID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			_, _ = h.failRelayDispatch(ctx, claimed, err)
		} else {
			slog.Warn("relay stuck watchdog: load issue failed", "relay_run_id", uuidToString(claimed.ID), "error", err)
		}
		return
	}

	note := h.watchdogResumeNote(ctx, claimed, role, c.taskHandoffNote)
	dispatched, dispatchErr := h.dispatchRelayStage(ctx, issue, claimed, role, fresh, note, claimed.CreatedByUserID)
	if dispatchErr != nil {
		slog.Warn("relay stuck watchdog: redispatch failed", "relay_run_id", uuidToString(claimed.ID), "stage", claimed.Stage, "error", dispatchErr)
		if errors.Is(dispatchErr, errRelayRunMoved) || errors.Is(dispatchErr, service.ErrDuplicatePendingTask) {
			return
		}
		if failed, failErr := h.failRelayDispatch(ctx, claimed, dispatchErr); failErr == nil {
			h.publishRelayUpdated(ctx, issue, failed)
		}
		return
	}

	marker := issuerelay.FormatWatchdogRescueMarker(uuidToString(claimed.ID), int(claimed.Round))
	comment := fmt.Sprintf(
		"Watchdog rescued stuck %s task %s after %d minutes without activity; redispatched without consuming a round. [%s]",
		claimed.Stage,
		uuidToString(c.taskID),
		idleMinutes,
		marker,
	)
	h.postRelaySystemComment(ctx, issue, comment)
	h.publishRelayUpdated(ctx, issue, dispatched)
}

func (h *Handler) watchdogResumeNote(ctx context.Context, claimed db.IssueRelayRun, role string, taskHandoffNote pgtype.Text) string {
	if claimed.Stage == issuerelay.StageFullTesting && strings.TrimSpace(claimed.FullTestCmd.String) != "" {
		return h.relayStageResumeNote(ctx, claimed, role)
	}
	if strings.TrimSpace(taskHandoffNote.String) != "" {
		return taskHandoffNote.String
	}
	return h.relayStageResumeNote(ctx, claimed, role)
}

func timestamptzTime(ts pgtype.Timestamptz) time.Time {
	if !ts.Valid {
		return time.Time{}
	}
	return ts.Time
}

package scheduler

import (
	"context"
	"errors"
	"time"
)

// JobNameIssueRelayOrphanSweep is the canonical name used in audit rows.
const JobNameIssueRelayOrphanSweep = "issue_relay_orphan_sweep"

type IssueRelayOrphanSweeper interface {
	SweepOrphanedIssueRelays(context.Context) error
}

// StuckRelayTaskSweeper is an optional interface implemented alongside
// IssueRelayOrphanSweeper to recover idle running relay tasks.
type StuckRelayTaskSweeper interface {
	SweepStuckRelayTasks(context.Context) error
}

// IssueRelayOrphanSweepJob periodically recovers working relay runs whose bound
// task is missing or already terminal past the grace window, and optionally
// sweeps idle running relay tasks when supported by the sweeper.
func IssueRelayOrphanSweepJob(sweeper IssueRelayOrphanSweeper) JobSpec {
	return JobSpec{
		Name:              JobNameIssueRelayOrphanSweep,
		Cadence:           60 * time.Second,
		CatchUpMode:       CatchUpLatestOnly,
		CatchUpWindow:     time.Hour,
		RunTimeout:        45 * time.Second,
		StaleTimeout:      90 * time.Second,
		HeartbeatInterval: 10 * time.Second,
		AllowStaleReentry: true,
		MaxAttempts:       1,
		Scopes:            StaticScopes(ScopeGlobal),
		Handler: func(ctx context.Context, _ HandlerInput) (HandlerResult, error) {
			orphanErr := sweeper.SweepOrphanedIssueRelays(ctx)
			var stuckErr error
			if w, ok := sweeper.(StuckRelayTaskSweeper); ok {
				stuckErr = w.SweepStuckRelayTasks(ctx)
			}
			return HandlerResult{}, errors.Join(orphanErr, stuckErr)
		},
	}
}

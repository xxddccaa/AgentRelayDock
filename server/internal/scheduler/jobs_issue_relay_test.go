package scheduler

import (
	"context"
	"errors"
	"testing"
	"time"
)

type stubRelayOrphanSweeper struct {
	called int
	err    error
}

func (s *stubRelayOrphanSweeper) SweepOrphanedIssueRelays(context.Context) error {
	s.called++
	return s.err
}

func TestIssueRelayOrphanSweepJobSpecAndHandler(t *testing.T) {
	sweeper := &stubRelayOrphanSweeper{err: errors.New("boom")}
	spec := IssueRelayOrphanSweepJob(sweeper)

	if spec.Name != JobNameIssueRelayOrphanSweep {
		t.Fatalf("Name = %q, want %q", spec.Name, JobNameIssueRelayOrphanSweep)
	}
	if spec.Cadence != 60*time.Second {
		t.Fatalf("Cadence = %s, want 1m0s", spec.Cadence)
	}
	if spec.CatchUpMode != CatchUpLatestOnly {
		t.Fatalf("CatchUpMode = %v, want CatchUpLatestOnly", spec.CatchUpMode)
	}
	if spec.StaleTimeout < spec.RunTimeout {
		t.Fatalf("StaleTimeout (%s) must be >= RunTimeout (%s)", spec.StaleTimeout, spec.RunTimeout)
	}
	_, err := spec.Handler(context.Background(), HandlerInput{})
	if sweeper.called != 1 {
		t.Fatalf("sweeper called %d times, want 1", sweeper.called)
	}
	if !errors.Is(err, sweeper.err) {
		t.Fatalf("handler err = %v, want %v", err, sweeper.err)
	}
}

type stubRelayOrphanAndStuckSweeper struct {
	order       []string
	orphanErr   error
	watchdogErr error
}

func (s *stubRelayOrphanAndStuckSweeper) SweepOrphanedIssueRelays(context.Context) error {
	s.order = append(s.order, "orphan")
	return s.orphanErr
}

func (s *stubRelayOrphanAndStuckSweeper) SweepStuckRelayTasks(context.Context) error {
	s.order = append(s.order, "watchdog")
	return s.watchdogErr
}

func TestIssueRelayOrphanSweepJobRunsWatchdogAndJoinsErrors(t *testing.T) {
	t.Run("runs both and propagates watchdog error", func(t *testing.T) {
		watchdogErr := errors.New("watchdog boom")
		sweeper := &stubRelayOrphanAndStuckSweeper{watchdogErr: watchdogErr}
		spec := IssueRelayOrphanSweepJob(sweeper)

		_, err := spec.Handler(context.Background(), HandlerInput{})
		if len(sweeper.order) != 2 || sweeper.order[0] != "orphan" || sweeper.order[1] != "watchdog" {
			t.Fatalf("call order = %v, want [orphan watchdog]", sweeper.order)
		}
		if !errors.Is(err, watchdogErr) {
			t.Fatalf("handler err = %v, want %v", err, watchdogErr)
		}
	})

	t.Run("orphan error does not skip watchdog", func(t *testing.T) {
		orphanErr := errors.New("orphan boom")
		watchdogErr := errors.New("watchdog boom")
		sweeper := &stubRelayOrphanAndStuckSweeper{
			orphanErr:   orphanErr,
			watchdogErr: watchdogErr,
		}
		spec := IssueRelayOrphanSweepJob(sweeper)

		_, err := spec.Handler(context.Background(), HandlerInput{})
		if len(sweeper.order) != 2 || sweeper.order[0] != "orphan" || sweeper.order[1] != "watchdog" {
			t.Fatalf("call order = %v, want [orphan watchdog]", sweeper.order)
		}
		if !errors.Is(err, orphanErr) || !errors.Is(err, watchdogErr) {
			t.Fatalf("handler err = %v, want both %v and %v", err, orphanErr, watchdogErr)
		}
	})
}

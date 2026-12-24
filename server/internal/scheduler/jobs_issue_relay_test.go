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

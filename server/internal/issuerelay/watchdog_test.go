package issuerelay

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestParseStuckTaskWatchdogConfig(t *testing.T) {
	defaultCfg := StuckTaskWatchdogConfig{
		IdleTimeout:            DefaultStuckIdleMinutes * time.Minute,
		FullTestingIdleTimeout: DefaultStuckFullTestingIdleMinutes * time.Minute,
		MaxRescues:             DefaultStuckMaxRescues,
	}

	tests := []struct {
		name string
		env  map[string]string
		want StuckTaskWatchdogConfig
	}{
		{
			name: "defaults when empty",
			env:  map[string]string{},
			want: defaultCfg,
		},
		{
			name: "custom valid values with whitespace",
			env: map[string]string{
				EnvRelayStuckIdleMinutes:            " 25 ",
				EnvRelayStuckFullTestingIdleMinutes: " 60 ",
				EnvRelayStuckMaxRescues:             " 3 ",
			},
			want: StuckTaskWatchdogConfig{IdleTimeout: 25 * time.Minute, FullTestingIdleTimeout: 60 * time.Minute, MaxRescues: 3},
		},
		{
			name: "high idle timeout raises default full testing timeout",
			env:  map[string]string{EnvRelayStuckIdleMinutes: "60"},
			want: StuckTaskWatchdogConfig{IdleTimeout: 60 * time.Minute, FullTestingIdleTimeout: 60 * time.Minute, MaxRescues: DefaultStuckMaxRescues},
		},
		{
			name: "zero disables idle timeout",
			env:  map[string]string{EnvRelayStuckIdleMinutes: "0"},
			want: StuckTaskWatchdogConfig{IdleTimeout: 0, FullTestingIdleTimeout: DefaultStuckFullTestingIdleMinutes * time.Minute, MaxRescues: DefaultStuckMaxRescues},
		},
		{
			name: "zero disables full testing grace override",
			env:  map[string]string{EnvRelayStuckFullTestingIdleMinutes: "0"},
			want: StuckTaskWatchdogConfig{IdleTimeout: DefaultStuckIdleMinutes * time.Minute, FullTestingIdleTimeout: 0, MaxRescues: DefaultStuckMaxRescues},
		},
		{
			name: "zero disables max rescues",
			env:  map[string]string{EnvRelayStuckMaxRescues: "0"},
			want: StuckTaskWatchdogConfig{IdleTimeout: DefaultStuckIdleMinutes * time.Minute, FullTestingIdleTimeout: DefaultStuckFullTestingIdleMinutes * time.Minute, MaxRescues: 0},
		},
		{
			name: "invalid values fall back to defaults",
			env: map[string]string{
				EnvRelayStuckIdleMinutes:            "abc",
				EnvRelayStuckFullTestingIdleMinutes: "xyz",
				EnvRelayStuckMaxRescues:             "1.5",
			},
			want: defaultCfg,
		},
		{
			name: "negative values fall back to defaults",
			env: map[string]string{
				EnvRelayStuckIdleMinutes:            "-5",
				EnvRelayStuckFullTestingIdleMinutes: "-10",
				EnvRelayStuckMaxRescues:             "-1",
			},
			want: defaultCfg,
		},
		{
			name: "overflow idle minutes falls back to default",
			env: map[string]string{
				EnvRelayStuckIdleMinutes:            strconv.Itoa(maxWatchdogIdleMinutes + 1),
				EnvRelayStuckFullTestingIdleMinutes: strconv.Itoa(maxWatchdogIdleMinutes + 1),
			},
			want: defaultCfg,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseStuckTaskWatchdogConfig(func(k string) string { return tc.env[k] })
			if got != tc.want {
				t.Fatalf("ParseStuckTaskWatchdogConfig() = %+v, want %+v", got, tc.want)
			}
		})
	}

	if got := ParseStuckTaskWatchdogConfig(nil); got != defaultCfg {
		t.Fatalf("ParseStuckTaskWatchdogConfig(nil) = %+v, want %+v", got, defaultCfg)
	}
}

func TestEvaluateStuckTaskWatchdog(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	timeout := 15 * time.Minute
	cfg := StuckTaskWatchdogConfig{IdleTimeout: timeout, MaxRescues: 1}
	baseInput := func() StuckTaskInput {
		return StuckTaskInput{
			Stage:      StageCoding,
			TaskStatus: "running",
			CreatedAt:  now.Add(-20 * time.Minute),
			StartedAt:  now.Add(-15 * time.Minute),
			Now:        now,
		}
	}

	t.Run("disabled idle timeout skips", func(t *testing.T) {
		got := EvaluateStuckTask(StuckTaskWatchdogConfig{IdleTimeout: 0, MaxRescues: 1}, baseInput())
		if got.ShouldRescue {
			t.Fatalf("expected no rescue when disabled, got %+v", got)
		}
	})

	t.Run("disabled max rescues skips", func(t *testing.T) {
		got := EvaluateStuckTask(StuckTaskWatchdogConfig{IdleTimeout: timeout, MaxRescues: 0}, baseInput())
		if got.ShouldRescue {
			t.Fatalf("expected no rescue when max rescues is 0, got %+v", got)
		}
	})

	t.Run("threshold boundaries", func(t *testing.T) {
		under := baseInput()
		under.StartedAt = now.Add(-timeout + time.Nanosecond)
		got := EvaluateStuckTask(cfg, under)
		if got.ShouldRescue || got.IdleFor != timeout-time.Nanosecond {
			t.Fatalf("just under timeout = %+v, want ShouldRescue=false IdleFor=%s", got, timeout-time.Nanosecond)
		}

		exact := baseInput()
		exact.StartedAt = now.Add(-timeout)
		got = EvaluateStuckTask(cfg, exact)
		if !got.ShouldRescue || got.IdleFor != timeout || got.Reason == "" {
			t.Fatalf("exact timeout = %+v, want ShouldRescue=true IdleFor=%s", got, timeout)
		}

		over := baseInput()
		over.StartedAt = now.Add(-timeout - time.Second)
		got = EvaluateStuckTask(cfg, over)
		if !got.ShouldRescue || got.IdleFor != timeout+time.Second {
			t.Fatalf("over timeout = %+v, want ShouldRescue=true IdleFor=%s", got, timeout+time.Second)
		}
	})

	t.Run("last message resets idle timer", func(t *testing.T) {
		in := baseInput()
		in.CreatedAt = now.Add(-30 * time.Minute)
		in.StartedAt = now.Add(-25 * time.Minute)
		in.LastHeartbeatAt = now.Add(-20 * time.Minute)
		in.LastMessageAt = now.Add(-2 * time.Minute)
		got := EvaluateStuckTask(cfg, in)
		if got.ShouldRescue || got.IdleFor != 2*time.Minute {
			t.Fatalf("fresh LastMessageAt = %+v, want ShouldRescue=false IdleFor=2m", got)
		}
	})

	t.Run("last heartbeat resets idle timer", func(t *testing.T) {
		in := baseInput()
		in.CreatedAt = now.Add(-30 * time.Minute)
		in.StartedAt = now.Add(-25 * time.Minute)
		in.LastHeartbeatAt = now.Add(-5 * time.Minute)
		in.LastMessageAt = now.Add(-20 * time.Minute)
		got := EvaluateStuckTask(cfg, in)
		if got.ShouldRescue || got.IdleFor != 5*time.Minute {
			t.Fatalf("fresh LastHeartbeatAt = %+v, want ShouldRescue=false IdleFor=5m", got)
		}
	})

	t.Run("created at alone works when other timestamps are zero", func(t *testing.T) {
		in := StuckTaskInput{
			Stage:      StageCoding,
			TaskStatus: "running",
			CreatedAt:  now.Add(-20 * time.Minute),
			Now:        now,
		}
		got := EvaluateStuckTask(cfg, in)
		if !got.ShouldRescue || got.IdleFor != 20*time.Minute {
			t.Fatalf("created_at only = %+v, want ShouldRescue=true IdleFor=20m", got)
		}
	})

	t.Run("all zero timestamps skip", func(t *testing.T) {
		in := StuckTaskInput{
			Stage:      StageCoding,
			TaskStatus: "running",
			Now:        now,
		}
		got := EvaluateStuckTask(cfg, in)
		if got.ShouldRescue {
			t.Fatalf("expected no rescue with zero timestamps, got %+v", got)
		}
	})

	t.Run("non-running statuses skip", func(t *testing.T) {
		for _, status := range []string{"", "queued", "dispatched", "deferred", "completed", "failed", "cancelled"} {
			in := baseInput()
			in.TaskStatus = status
			if got := EvaluateStuckTask(cfg, in); got.ShouldRescue {
				t.Fatalf("status %q must not be rescued: %+v", status, got)
			}
		}
	})

	t.Run("working stages allowed and non-working stages skipped", func(t *testing.T) {
		for _, stage := range []string{StageCoding, StageReviewing, StageB1Pending, StageFullTesting} {
			in := baseInput()
			in.Stage = stage
			if got := EvaluateStuckTask(cfg, in); !got.ShouldRescue {
				t.Fatalf("working stage %q should be rescued: %+v", stage, got)
			}
		}
		for _, stage := range []string{"", StageB2Blocked, StagePaused, StageApproved, StageFailed, StageQueuedDependency} {
			in := baseInput()
			in.Stage = stage
			if got := EvaluateStuckTask(cfg, in); got.ShouldRescue {
				t.Fatalf("non-working stage %q must not be rescued: %+v", stage, got)
			}
		}
	})

	t.Run("pending B2 skips", func(t *testing.T) {
		in := baseInput()
		in.HasPendingB2 = true
		if got := EvaluateStuckTask(cfg, in); got.ShouldRescue {
			t.Fatalf("pending B2 must not be rescued: %+v", got)
		}
	})

	t.Run("rescue count at or above limit skips", func(t *testing.T) {
		for _, count := range []int{1, 2} {
			in := baseInput()
			in.RescueCount = count
			if got := EvaluateStuckTask(cfg, in); got.ShouldRescue {
				t.Fatalf("rescue count %d must not be rescued: %+v", count, got)
			}
		}
	})

	t.Run("full_testing uses lenient timeout only while runtime heartbeat is fresh", func(t *testing.T) {
		graceCfg := StuckTaskWatchdogConfig{
			IdleTimeout:            15 * time.Minute,
			FullTestingIdleTimeout: 45 * time.Minute,
			MaxRescues:             1,
		}
		aliveFull := baseInput()
		aliveFull.Stage = StageFullTesting
		aliveFull.CreatedAt = now.Add(-25 * time.Minute)
		aliveFull.StartedAt = now.Add(-20 * time.Minute)
		aliveFull.RuntimeLastSeenAt = now.Add(-1 * time.Minute)
		if got := EvaluateStuckTask(graceCfg, aliveFull); got.ShouldRescue {
			t.Fatalf("alive full_testing within grace window must not be rescued: %+v", got)
		}

		aliveOverCap := aliveFull
		aliveOverCap.CreatedAt = now.Add(-50 * time.Minute)
		aliveOverCap.StartedAt = now.Add(-45 * time.Minute)
		if got := EvaluateStuckTask(graceCfg, aliveOverCap); !got.ShouldRescue {
			t.Fatalf("alive full_testing at hard cap must be rescued: %+v", got)
		}

		staleRuntime := aliveFull
		staleRuntime.RuntimeLastSeenAt = now.Add(-15 * time.Minute)
		if got := EvaluateStuckTask(graceCfg, staleRuntime); !got.ShouldRescue {
			t.Fatalf("full_testing with stale runtime must fall back to IdleTimeout: %+v", got)
		}

		aliveCoding := aliveFull
		aliveCoding.Stage = StageCoding
		if got := EvaluateStuckTask(graceCfg, aliveCoding); !got.ShouldRescue {
			t.Fatalf("stuck coding task with alive daemon must still be rescued: %+v", got)
		}
	})

	t.Run("zero now skips", func(t *testing.T) {
		in := baseInput()
		in.Now = time.Time{}
		if got := EvaluateStuckTask(cfg, in); got.ShouldRescue {
			t.Fatalf("zero now must not be rescued: %+v", got)
		}
	})
}

func TestFormatWatchdogRescueMarker(t *testing.T) {
	got := FormatWatchdogRescueMarker("run-123", 2)
	want := "watchdog_rescue relay_run_id=run-123 round=2"
	if got != want {
		t.Fatalf("FormatWatchdogRescueMarker() = %q, want %q", got, want)
	}
	if other := FormatWatchdogRescueMarker("run-123", 3); other == got || !strings.Contains(other, "round=3") {
		t.Fatalf("marker for round 3 = %q, want distinct marker", other)
	}
}

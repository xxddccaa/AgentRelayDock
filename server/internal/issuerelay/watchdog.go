package issuerelay

import (
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultStuckIdleMinutes             = 15
	DefaultStuckFullTestingIdleMinutes  = 45
	DefaultStuckMaxRescues              = 1
	WatchdogRescueMarker                = "watchdog_rescue"
	EnvRelayStuckIdleMinutes            = "MULTICA_RELAY_STUCK_IDLE_MINUTES"
	EnvRelayStuckFullTestingIdleMinutes = "MULTICA_RELAY_STUCK_FULL_TESTING_IDLE_MINUTES"
	EnvRelayStuckMaxRescues             = "MULTICA_RELAY_STUCK_MAX_RESCUES"
)

const maxWatchdogIdleMinutes = int(math.MaxInt64 / int64(time.Minute))

// StuckTaskWatchdogConfig controls automatic recovery of idle running relay tasks.
type StuckTaskWatchdogConfig struct {
	IdleTimeout            time.Duration
	FullTestingIdleTimeout time.Duration
	MaxRescues             int
}

// Enabled reports whether automatic stuck-task rescue is active.
func (c StuckTaskWatchdogConfig) Enabled() bool {
	return c.IdleTimeout > 0 && c.MaxRescues > 0
}

// StuckTaskInput holds the state required to judge whether a running relay task is stuck.
type StuckTaskInput struct {
	Stage             string
	TaskStatus        string
	HasPendingB2      bool
	RescueCount       int
	CreatedAt         time.Time
	StartedAt         time.Time
	LastHeartbeatAt   time.Time
	RuntimeLastSeenAt time.Time
	LastMessageAt     time.Time
	Now               time.Time
}

// StuckTaskDecision is the outcome of evaluating one running relay task.
type StuckTaskDecision struct {
	ShouldRescue bool
	Reason       string
	IdleFor      time.Duration
}

// ParseStuckTaskWatchdogConfig parses watchdog settings from getenv.
// Zero disables the corresponding behavior; missing, negative, or invalid
// values fall back to defaults.
func ParseStuckTaskWatchdogConfig(getenv func(string) string) StuckTaskWatchdogConfig {
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	idleMinutes := parseNonNegativeInt(getenv(EnvRelayStuckIdleMinutes), DefaultStuckIdleMinutes)
	if idleMinutes > maxWatchdogIdleMinutes {
		idleMinutes = DefaultStuckIdleMinutes
	}
	fullTestingDefault := DefaultStuckFullTestingIdleMinutes
	if idleMinutes > fullTestingDefault {
		fullTestingDefault = idleMinutes
	}
	fullTestingIdleMinutes := parseNonNegativeInt(getenv(EnvRelayStuckFullTestingIdleMinutes), fullTestingDefault)
	if fullTestingIdleMinutes > maxWatchdogIdleMinutes {
		fullTestingIdleMinutes = fullTestingDefault
	}
	maxRescues := parseNonNegativeInt(getenv(EnvRelayStuckMaxRescues), DefaultStuckMaxRescues)
	return StuckTaskWatchdogConfig{
		IdleTimeout:            time.Duration(idleMinutes) * time.Minute,
		FullTestingIdleTimeout: time.Duration(fullTestingIdleMinutes) * time.Minute,
		MaxRescues:             maxRescues,
	}
}

// LoadStuckTaskWatchdogConfig reads watchdog settings from process environment variables.
func LoadStuckTaskWatchdogConfig() StuckTaskWatchdogConfig {
	return ParseStuckTaskWatchdogConfig(os.Getenv)
}

// FormatWatchdogRescueMarker returns the stable system-comment marker used to
// count watchdog rescues per relay run and round.
func FormatWatchdogRescueMarker(relayRunID string, round int) string {
	return fmt.Sprintf("%s relay_run_id=%s round=%d", WatchdogRescueMarker, strings.TrimSpace(relayRunID), round)
}

// EvaluateStuckTask decides whether a relay task has been idle long enough to
// cancel and redispatch without consuming a round.
func EvaluateStuckTask(cfg StuckTaskWatchdogConfig, in StuckTaskInput) StuckTaskDecision {
	if cfg.IdleTimeout <= 0 {
		return StuckTaskDecision{Reason: "watchdog disabled"}
	}
	if cfg.MaxRescues <= 0 {
		return StuckTaskDecision{Reason: "automatic rescue disabled"}
	}
	if strings.ToLower(strings.TrimSpace(in.TaskStatus)) != "running" {
		return StuckTaskDecision{Reason: "task is not running"}
	}
	if role, _ := ResumeStage(in.Stage, 0, 0); role == RoleNone {
		return StuckTaskDecision{Reason: "stage is not working"}
	}
	if in.HasPendingB2 {
		return StuckTaskDecision{Reason: "pending B2 decision"}
	}
	if in.RescueCount >= cfg.MaxRescues {
		return StuckTaskDecision{Reason: "rescue limit reached"}
	}
	if in.Now.IsZero() {
		return StuckTaskDecision{Reason: "missing current time"}
	}
	lastActivity := latestNonZeroTime(in.StartedAt, in.LastHeartbeatAt, in.LastMessageAt, in.CreatedAt)
	if lastActivity.IsZero() {
		return StuckTaskDecision{Reason: "missing activity timestamp"}
	}
	idle := in.Now.Sub(lastActivity)
	if idle < 0 {
		idle = 0
	}
	timeout := cfg.IdleTimeout
	// Only grant full_testing the longer grace window while its daemon is still
	// heartbeating; a dead daemon or a stuck non-test stage stays on IdleTimeout.
	runtimeAlive := !in.RuntimeLastSeenAt.IsZero() && in.Now.Sub(in.RuntimeLastSeenAt) < cfg.IdleTimeout
	if in.Stage == StageFullTesting && runtimeAlive && cfg.FullTestingIdleTimeout > timeout {
		timeout = cfg.FullTestingIdleTimeout
	}
	if idle < timeout {
		return StuckTaskDecision{Reason: "task still within idle timeout", IdleFor: idle}
	}
	return StuckTaskDecision{
		ShouldRescue: true,
		Reason:       "task exceeded idle timeout",
		IdleFor:      idle,
	}
}

func parseNonNegativeInt(raw string, fallback int) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil || n < 0 {
		return fallback
	}
	return n
}

func latestNonZeroTime(times ...time.Time) time.Time {
	var latest time.Time
	for _, t := range times {
		if !t.IsZero() && (latest.IsZero() || t.After(latest)) {
			latest = t
		}
	}
	return latest
}

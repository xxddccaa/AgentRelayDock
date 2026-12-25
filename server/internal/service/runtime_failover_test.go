package service

import (
	"testing"
)

func TestEvaluateRuntimeFailover_AllHealthyReturnsEmpty(t *testing.T) {
	runtimes := []RuntimeHealthInput{
		{ID: "rt-1", Name: "Claude A", Provider: "claude", Status: "online"},
		{ID: "rt-2", Name: "Codex B", Provider: "codex", Status: "online"},
	}
	failures := map[string]int{
		"rt-1": 2,
		"rt-2": 0,
	}

	advisories := EvaluateRuntimeFailover(runtimes, failures, 0)
	if advisories == nil {
		t.Fatal("expected non-nil empty slice")
	}
	if len(advisories) != 0 {
		t.Fatalf("expected 0 advisories, got %d: %+v", len(advisories), advisories)
	}
}

func TestEvaluateRuntimeFailover_OfflinePrefersSameProviderThenOtherOnline(t *testing.T) {
	runtimes := []RuntimeHealthInput{
		{ID: "rt-off", Name: "Claude Primary", Provider: "claude", Status: "offline"},
		{ID: "rt-codex", Name: "Codex Fast", Provider: "codex", Status: "online"},
		{ID: "rt-claude-b", Name: "Claude Backup", Provider: "Claude", Status: "online"},
		{ID: "rt-claude-failing", Name: "Claude Flaky", Provider: "claude", Status: "online"},
		{ID: "rt-other-off", Name: "Other Offline", Provider: "claude", Status: "offline"},
	}
	failures := map[string]int{
		"rt-claude-failing": 3,
		"rt-codex":          1,
		"rt-claude-b":       0,
	}

	advisories := EvaluateRuntimeFailover(runtimes, failures, 0)
	if len(advisories) != 3 {
		t.Fatalf("expected 3 advisories (2 offline + 1 failing), got %d: %+v", len(advisories), advisories)
	}

	// Offline advisories come first, sorted by name.
	if advisories[0].RuntimeID != "rt-off" || advisories[0].Reason != RuntimeFailoverReasonOffline {
		t.Fatalf("unexpected first advisory: %+v", advisories[0])
	}
	if advisories[0].Threshold != DefaultRuntimeFailoverThreshold {
		t.Fatalf("expected default threshold %d, got %d", DefaultRuntimeFailoverThreshold, advisories[0].Threshold)
	}
	if advisories[0].Recommended == nil || advisories[0].Recommended.ID != "rt-claude-b" || !advisories[0].Recommended.SameProvider {
		t.Fatalf("expected same-provider backup rt-claude-b, got %+v", advisories[0].Recommended)
	}
	if len(advisories[0].Candidates) != 2 {
		t.Fatalf("expected 2 healthy candidates, got %+v", advisories[0].Candidates)
	}
	if advisories[0].Candidates[1].ID != "rt-codex" || advisories[0].Candidates[1].SameProvider {
		t.Fatalf("expected cross-provider fallback rt-codex second, got %+v", advisories[0].Candidates[1])
	}

	// Consecutive-failure advisory comes after offline ones.
	flaky := advisories[2]
	if flaky.RuntimeID != "rt-claude-failing" || flaky.Reason != RuntimeFailoverReasonConsecutiveFailures {
		t.Fatalf("unexpected failing advisory: %+v", flaky)
	}
	if flaky.ConsecutiveFailures != 3 {
		t.Fatalf("expected 3 consecutive failures, got %d", flaky.ConsecutiveFailures)
	}
	if flaky.Recommended == nil || flaky.Recommended.ID != "rt-claude-b" {
		t.Fatalf("expected rt-claude-b recommended for flaky runtime, got %+v", flaky.Recommended)
	}
}

func TestEvaluateRuntimeFailover_FallsBackToOtherProviderAndHandlesNoBackup(t *testing.T) {
	t.Run("cross-provider fallback", func(t *testing.T) {
		runtimes := []RuntimeHealthInput{
			{ID: "rt-claude", Name: "Claude", Provider: "claude", Status: "offline"},
			{ID: "rt-codex-busy", Name: "Codex A", Provider: "codex", Status: "online"},
			{ID: "rt-codex-clean", Name: "Codex B", Provider: "codex", Status: "online"},
		}
		failures := map[string]int{
			"rt-codex-busy":  2,
			"rt-codex-clean": 0,
		}
		advisories := EvaluateRuntimeFailover(runtimes, failures, 3)
		if len(advisories) != 1 {
			t.Fatalf("expected 1 advisory, got %d", len(advisories))
		}
		if advisories[0].Recommended == nil || advisories[0].Recommended.ID != "rt-codex-clean" || advisories[0].Recommended.SameProvider {
			t.Fatalf("expected cleanest cross-provider candidate rt-codex-clean, got %+v", advisories[0].Recommended)
		}
	})

	t.Run("no healthy backup available", func(t *testing.T) {
		runtimes := []RuntimeHealthInput{
			{ID: "rt-only", Name: "Only Runtime", Provider: "claude", Status: "offline"},
		}
		advisories := EvaluateRuntimeFailover(runtimes, nil, 3)
		if len(advisories) != 1 {
			t.Fatalf("expected 1 advisory, got %d", len(advisories))
		}
		if advisories[0].Recommended != nil {
			t.Fatalf("expected nil recommendation, got %+v", advisories[0].Recommended)
		}
		if advisories[0].Candidates == nil || len(advisories[0].Candidates) != 0 {
			t.Fatalf("expected non-nil empty candidates slice, got %#v", advisories[0].Candidates)
		}
	})

	t.Run("custom threshold and offline takes precedence over failures", func(t *testing.T) {
		runtimes := []RuntimeHealthInput{
			{ID: "rt-off", Name: "Alpha", Provider: "claude", Status: "offline"},
			{ID: "rt-fail", Name: "Beta", Provider: "claude", Status: "online"},
			{ID: "rt-ok", Name: "Gamma", Provider: "claude", Status: "online"},
		}
		failures := map[string]int{
			"rt-off":  5,
			"rt-fail": 2,
		}
		advisories := EvaluateRuntimeFailover(runtimes, failures, 2)
		if len(advisories) != 2 {
			t.Fatalf("expected 2 advisories, got %d: %+v", len(advisories), advisories)
		}
		if advisories[0].Reason != RuntimeFailoverReasonOffline || advisories[0].ConsecutiveFailures != 5 {
			t.Fatalf("expected offline reason with 5 failures preserved, got %+v", advisories[0])
		}
		if advisories[1].Reason != RuntimeFailoverReasonConsecutiveFailures || advisories[1].Threshold != 2 {
			t.Fatalf("expected consecutive_failures with threshold 2, got %+v", advisories[1])
		}
	})
}

func TestEvaluateRuntimeFailover_RateLimitedAndHighWatermarkExcludedFromCandidates(t *testing.T) {
	pct100 := 100.0
	pct88 := 88.0
	pct40 := 40.0
	runtimes := []RuntimeHealthInput{
		{ID: "rt-off", Name: "Alpha Offline", Provider: "claude", Status: "offline"},
		{
			ID:                   "rt-rej",
			Name:                 "Beta Rejected",
			Provider:             "claude",
			Status:               "online",
			RateLimitStatus:      "rejected",
			RateLimitUsedPercent: &pct100,
			RateLimitResetsAt:    "2026-12-26T02:00:00Z",
			RateLimited:          true,
		},
		{
			ID:                   "rt-high",
			Name:                 "Gamma High",
			Provider:             "claude",
			Status:               "online",
			RateLimitStatus:      "warning",
			RateLimitUsedPercent: &pct88,
			RateLimitResetsAt:    "2026-12-26T01:30:00Z",
			RateLimitHighUsage:   true,
		},
		{
			ID:                   "rt-ok",
			Name:                 "Delta Healthy",
			Provider:             "codex",
			Status:               "online",
			RateLimitStatus:      "allowed",
			RateLimitUsedPercent: &pct40,
		},
	}

	advisories := EvaluateRuntimeFailover(runtimes, nil, 3)
	if len(advisories) != 3 {
		t.Fatalf("expected 3 advisories (offline, rate_limited, rate_limit_high), got %d: %+v", len(advisories), advisories)
	}
	if advisories[0].Reason != RuntimeFailoverReasonOffline || advisories[1].Reason != RuntimeFailoverReasonRateLimited || advisories[2].Reason != RuntimeFailoverReasonRateLimitHigh {
		t.Fatalf("unexpected advisory order/reasons: %+v", advisories)
	}
	for _, adv := range advisories {
		if adv.Recommended == nil || adv.Recommended.ID != "rt-ok" || len(adv.Candidates) != 1 {
			t.Fatalf("expected only healthy rt-ok as candidate for %s, got %+v", adv.RuntimeID, adv)
		}
	}
	if advisories[1].RateLimitStatus != "rejected" || advisories[1].RateLimitResetsAt != "2026-12-26T02:00:00Z" || advisories[1].RateLimitUsedPercent == nil || *advisories[1].RateLimitUsedPercent != 100 {
		t.Fatalf("rate_limited advisory missing metadata: %+v", advisories[1])
	}
	if advisories[2].RateLimitStatus != "warning" || advisories[2].RateLimitResetsAt != "2026-12-26T01:30:00Z" || advisories[2].RateLimitUsedPercent == nil || *advisories[2].RateLimitUsedPercent != 88 {
		t.Fatalf("rate_limit_high advisory missing metadata: %+v", advisories[2])
	}
}

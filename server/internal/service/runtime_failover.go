package service

import (
	"slices"
	"strings"
)

// DefaultRuntimeFailoverThreshold is the default consecutive failure count at
// which an online runtime triggers a failover advisory.
const DefaultRuntimeFailoverThreshold = 3

// RuntimeFailoverReason identifies why a runtime needs a failover advisory.
type RuntimeFailoverReason string

const (
	RuntimeFailoverReasonOffline             RuntimeFailoverReason = "runtime_offline"
	RuntimeFailoverReasonRateLimited         RuntimeFailoverReason = "rate_limited"
	RuntimeFailoverReasonConsecutiveFailures RuntimeFailoverReason = "consecutive_failures"
	RuntimeFailoverReasonRateLimitHigh       RuntimeFailoverReason = "rate_limit_high"
)

// RuntimeHealthInput is the minimal visible runtime snapshot needed by
// EvaluateRuntimeFailover.
type RuntimeHealthInput struct {
	ID                   string
	Name                 string
	Provider             string
	Status               string
	RateLimitStatus      string
	RateLimitUsedPercent *float64
	RateLimitResetsAt    string
	RateLimited          bool
	RateLimitHighUsage   bool
}

// RuntimeFailoverRecommendation describes one healthy backup candidate.
type RuntimeFailoverRecommendation struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Provider     string `json:"provider"`
	SameProvider bool   `json:"same_provider"`
}

// RuntimeFailoverAdvisory captures a single runtime that is offline, hitting
// consecutive task failures, or rate-limited / at high quota watermark,
// together with ranked healthy backup candidates.
type RuntimeFailoverAdvisory struct {
	RuntimeID            string                          `json:"runtime_id"`
	RuntimeName          string                          `json:"runtime_name"`
	Provider             string                          `json:"provider"`
	Status               string                          `json:"status"`
	Reason               RuntimeFailoverReason           `json:"reason"`
	ConsecutiveFailures  int                             `json:"consecutive_failures"`
	Threshold            int                             `json:"threshold"`
	RateLimitStatus      string                          `json:"rate_limit_status,omitempty"`
	RateLimitUsedPercent *float64                        `json:"rate_limit_used_percent,omitempty"`
	RateLimitResetsAt    string                          `json:"rate_limit_resets_at,omitempty"`
	Recommended          *RuntimeFailoverRecommendation  `json:"recommended"`
	Candidates           []RuntimeFailoverRecommendation `json:"candidates"`
}

// EvaluateRuntimeFailover inspects visible workspace runtimes, recent
// consecutive failure counts, and optional rate-limit signals, returning
// advisories for any runtime that is offline, rate-limited, has reached
// threshold consecutive failures, or sits at high quota watermark.
//
// Candidates are drawn exclusively from the caller-supplied healthy online
// runtimes (preserving visibility boundaries) and ranked same-provider first,
// then by lower recent failure count, name, and id.
func EvaluateRuntimeFailover(
	runtimes []RuntimeHealthInput,
	recentFailures map[string]int,
	threshold int,
) []RuntimeFailoverAdvisory {
	if threshold <= 0 {
		threshold = DefaultRuntimeFailoverThreshold
	}

	healthy := make([]RuntimeHealthInput, 0, len(runtimes))
	for _, rt := range runtimes {
		status := strings.ToLower(strings.TrimSpace(rt.Status))
		failures := failureCount(recentFailures, rt.ID)
		if status == "online" && failures < threshold && !rt.RateLimited && !rt.RateLimitHighUsage {
			healthy = append(healthy, rt)
		}
	}

	advisories := make([]RuntimeFailoverAdvisory, 0)
	for _, rt := range runtimes {
		status := strings.ToLower(strings.TrimSpace(rt.Status))
		failures := failureCount(recentFailures, rt.ID)

		var reason RuntimeFailoverReason
		switch {
		case status == "offline":
			reason = RuntimeFailoverReasonOffline
		case rt.RateLimited:
			reason = RuntimeFailoverReasonRateLimited
		case failures >= threshold:
			reason = RuntimeFailoverReasonConsecutiveFailures
		case rt.RateLimitHighUsage:
			reason = RuntimeFailoverReasonRateLimitHigh
		default:
			continue
		}

		candidates := rankFailoverCandidates(rt, healthy, recentFailures)
		var recommended *RuntimeFailoverRecommendation
		if len(candidates) > 0 {
			best := candidates[0]
			recommended = &best
		}

		advisories = append(advisories, RuntimeFailoverAdvisory{
			RuntimeID:            rt.ID,
			RuntimeName:          rt.Name,
			Provider:             rt.Provider,
			Status:               status,
			Reason:               reason,
			ConsecutiveFailures:  failures,
			Threshold:            threshold,
			RateLimitStatus:      rt.RateLimitStatus,
			RateLimitUsedPercent: rt.RateLimitUsedPercent,
			RateLimitResetsAt:    rt.RateLimitResetsAt,
			Recommended:          recommended,
			Candidates:           candidates,
		})
	}

	slices.SortFunc(advisories, func(a, b RuntimeFailoverAdvisory) int {
		if a.Reason != b.Reason {
			return failoverReasonRank(a.Reason) - failoverReasonRank(b.Reason)
		}
		if a.ConsecutiveFailures != b.ConsecutiveFailures {
			if a.ConsecutiveFailures > b.ConsecutiveFailures {
				return -1
			}
			return 1
		}
		if cmp := strings.Compare(strings.ToLower(a.RuntimeName), strings.ToLower(b.RuntimeName)); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.RuntimeID, b.RuntimeID)
	})

	return advisories
}

func failoverReasonRank(reason RuntimeFailoverReason) int {
	switch reason {
	case RuntimeFailoverReasonOffline:
		return 0
	case RuntimeFailoverReasonRateLimited:
		return 1
	case RuntimeFailoverReasonConsecutiveFailures:
		return 2
	case RuntimeFailoverReasonRateLimitHigh:
		return 3
	default:
		return 4
	}
}

func failureCount(recentFailures map[string]int, runtimeID string) int {
	if recentFailures == nil {
		return 0
	}
	count := recentFailures[runtimeID]
	if count < 0 {
		return 0
	}
	return count
}

func rankFailoverCandidates(
	target RuntimeHealthInput,
	healthy []RuntimeHealthInput,
	recentFailures map[string]int,
) []RuntimeFailoverRecommendation {
	targetProvider := strings.ToLower(strings.TrimSpace(target.Provider))
	candidates := make([]RuntimeFailoverRecommendation, 0, len(healthy))

	for _, candidate := range healthy {
		if candidate.ID == target.ID {
			continue
		}
		candProvider := strings.ToLower(strings.TrimSpace(candidate.Provider))
		sameProvider := targetProvider != "" && candProvider == targetProvider
		candidates = append(candidates, RuntimeFailoverRecommendation{
			ID:           candidate.ID,
			Name:         candidate.Name,
			Provider:     candidate.Provider,
			SameProvider: sameProvider,
		})
	}

	slices.SortFunc(candidates, func(a, b RuntimeFailoverRecommendation) int {
		if a.SameProvider != b.SameProvider {
			if a.SameProvider {
				return -1
			}
			return 1
		}
		af := failureCount(recentFailures, a.ID)
		bf := failureCount(recentFailures, b.ID)
		if af != bf {
			if af < bf {
				return -1
			}
			return 1
		}
		if cmp := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.ID, b.ID)
	})

	return candidates
}

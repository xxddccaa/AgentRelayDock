package issuerelay

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// MaxTransientRelayRetries is the maximum number of automatic same-stage
// retries allowed for consecutive transient network or rate-limit failures
// before escalating the relay run to a human.
const MaxTransientRelayRetries = 3

// Bounds for automatic deferred relay retries.
const (
	MinTransientRetryDelay     = 5 * time.Second
	MaxTransientRetryDelay     = 30 * time.Minute
	TransientRetrySafetyBuffer = 3 * time.Second
)

// TransientErrorKind categorizes a relay task error for retry backoff decisions.
type TransientErrorKind string

const (
	TransientErrorNone      TransientErrorKind = ""
	TransientErrorNetwork   TransientErrorKind = "network"
	TransientErrorRateLimit TransientErrorKind = "rate_limit"
)

// TransientErrorClassification holds the parsed retry class and any reset wait
// duration extracted from the provider error text (before safety buffer/clamping).
type TransientErrorClassification struct {
	Kind       TransientErrorKind
	RetryAfter time.Duration
}

var (
	// fileLineRefRe strips file:line tokens (e.g. "handler.go:429") and
	// positional numeric references (e.g. "line 502", "port 503") before
	// scanning for HTTP status codes so source locations are not mistaken for
	// gateway or rate-limit errors.
	fileLineRefRe = regexp.MustCompile(`\b[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+:\d+\b`)
	posNumberRe   = regexp.MustCompile(`\b(?:line|col|column|row|port|pid|byte|offset|char|attempt|round|exit\s+code|exit\s+status)\s*[:=#]?\s*\d+\b`)

	rateLimitStatusCodeRe = regexp.MustCompile(`\b429\b`)
	transientStatusCodeRe = regexp.MustCompile(`\b(?:502|503|504)\b`)
	permanentStatusCodeRe = regexp.MustCompile(`\b(?:400|401|402|403)\b`)
	eofWordRe             = regexp.MustCompile(`\beof\b`)

	resetsInRe     = regexp.MustCompile(`(?i)\b(?:resets?|retry)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)`)
	retryAfterRe   = regexp.MustCompile(`(?i)\bretry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)?\b`)
	durationPartRe = regexp.MustCompile(`(?i)(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)`)
)

// permanentErrorMarkers identify code, test, syntax, permission, auth,
// billing, or configuration failures that must not be retried automatically
// even if the message happens to mention a transient-looking keyword.
var permanentErrorMarkers = []string{
	"syntax error",
	"syntaxerror",
	"parse error",
	"while parsing",
	"unexpected token",
	"indentationerror",
	"typeerror",
	"referenceerror",
	"nameerror",
	"assertionerror",
	"assertion failed",
	"--- fail:",
	"test failed",
	"tests failed",
	"test timed out",
	"compilation failed",
	"build failed",
	"compile error",
	"cannot use ",
	"missing return",
	"undefined:",
	"nil pointer dereference",
	"index out of range",
	"panic:",
	"permission denied",
	"access denied",
	"unauthorized",
	"forbidden",
	"invalid api key",
	"invalid_api_key",
	"authentication failed",
	"auth failed",
	"not authenticated",
	"login required",
	"invalid configuration",
	"invalid config",
	"invalid argument",
	"missing required",
	"command not found",
	"executable file not found",
	"no such file or directory",
	"unknown flag",
	"invalid flag",
	"bad request",
	"insufficient quota",
	"insufficient_quota",
	"payment required",
	"account suspended",
	"billing",
}

// rateLimitErrorMarkers identify 429, quota-window, or capacity throttling
// errors that should honor reset countdowns and runtime rate-limit snapshots.
var rateLimitErrorMarkers = []string{
	"rate limit",
	"rate_limit",
	"rate-limit",
	"ratelimit",
	"too many requests",
	"requests per minute",
	"quota reached",
	"quota_reached",
	"quota exceeded",
	"quota_exceeded",
	"resource_exhausted",
	"resource exhausted",
	"overloaded",
	"capacity exceeded",
}

// transientErrorMarkers identify temporary network, stream, or gateway
// disruptions safe to retry in the same relay stage and round with backoff.
var transientErrorMarkers = []string{
	"temporarily unavailable",
	"temporary failure",
	"try again later",
	"connection reset",
	"connection refused",
	"connection stalled",
	"connection closed",
	"connection aborted",
	"connection dropped",
	"closed network connection",
	"broken pipe",
	"econnreset",
	"econnrefused",
	"etimedout",
	"epipe",
	"ehostunreach",
	"enetunreach",
	"socket hang up",
	"i/o timeout",
	"tls handshake timeout",
	"gateway timeout",
	"request timeout",
	"client.timeout",
	"connection timed out",
	"read timeout",
	"write timeout",
	"context deadline exceeded",
	"bad gateway",
	"service unavailable",
	"upstream error",
	"upstream connect error",
	"stream was interrupted",
	"network issue connecting to the server",
	"network error",
	"network is unreachable",
	"no such host",
	"dial tcp",
	"http2: server sent goaway",
	"agent_error.provider_network",
	"provider_network",
	"fetch failed",
	"remote error: tls",
	"ssl handshake",
}

// ClassifyTransientError classifies errText into non-transient, network jitter,
// or rate-limit/quota exhaustion, and extracts any reset/retry-after duration.
func ClassifyTransientError(errText string) TransientErrorClassification {
	trimmed := strings.TrimSpace(errText)
	if trimmed == "" {
		return TransientErrorClassification{}
	}
	lower := strings.ToLower(trimmed)
	for _, marker := range permanentErrorMarkers {
		if strings.Contains(lower, marker) {
			return TransientErrorClassification{}
		}
	}

	// Strip reset/retry-after phrases alongside source locations so numeric
	// values like "Retry-After: 400" are not mistaken for HTTP status codes.
	sanitized := fileLineRefRe.ReplaceAllString(lower, " ")
	sanitized = posNumberRe.ReplaceAllString(sanitized, " ")
	sanitized = retryAfterRe.ReplaceAllString(sanitized, " ")
	sanitized = resetsInRe.ReplaceAllString(sanitized, " ")

	if permanentStatusCodeRe.MatchString(sanitized) {
		return TransientErrorClassification{}
	}

	if rateLimitStatusCodeRe.MatchString(sanitized) || containsAnyMarker(lower, rateLimitErrorMarkers) {
		return TransientErrorClassification{
			Kind:       TransientErrorRateLimit,
			RetryAfter: parseTransientRetryAfter(trimmed),
		}
	}
	if transientStatusCodeRe.MatchString(sanitized) || eofWordRe.MatchString(sanitized) || containsAnyMarker(lower, transientErrorMarkers) {
		return TransientErrorClassification{
			Kind:       TransientErrorNetwork,
			RetryAfter: parseTransientRetryAfter(trimmed),
		}
	}
	return TransientErrorClassification{}
}

// IsTransientRelayTaskError reports whether a failed relay task error message
// looks like a transient network, rate-limit, or gateway disruption that can
// be safely retried without consuming a review round.
func IsTransientRelayTaskError(errMsg string) bool {
	return ClassifyTransientError(errMsg).Kind != TransientErrorNone
}

// ComputeTransientRetryDelay calculates the deferred retry wait duration for
// attempt (1-based). For rate-limit errors it combines the parsed error-text
// wait with any future resetAt from runtime_rate_limit and adds a safety buffer.
// It returns ok=false when the error is non-transient or when the required
// cooldown exceeds MaxTransientRetryDelay so the caller escalates to B2.
func ComputeTransientRetryDelay(class TransientErrorClassification, attempt int, resetAt, now time.Time) (time.Duration, bool) {
	switch class.Kind {
	case TransientErrorNetwork:
		return exponentialNetworkBackoff(attempt), true
	case TransientErrorRateLimit:
		wait := class.RetryAfter
		if !resetAt.IsZero() && resetAt.After(now) {
			if snapWait := resetAt.Sub(now); snapWait > wait {
				wait = snapWait
			}
		}
		if wait > MaxTransientRetryDelay {
			return 0, false
		}
		if wait <= 0 {
			return exponentialNetworkBackoff(attempt), true
		}
		delay := wait + TransientRetrySafetyBuffer
		if delay < MinTransientRetryDelay {
			delay = MinTransientRetryDelay
		}
		if delay > MaxTransientRetryDelay {
			delay = MaxTransientRetryDelay
		}
		return delay, true
	default:
		return 0, false
	}
}

func exponentialNetworkBackoff(attempt int) time.Duration {
	switch {
	case attempt <= 1:
		return 5 * time.Second
	case attempt == 2:
		return 15 * time.Second
	default:
		return 30 * time.Second
	}
}

func containsAnyMarker(lower string, markers []string) bool {
	for _, marker := range markers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func parseTransientRetryAfter(text string) time.Duration {
	var best time.Duration
	for _, match := range resetsInRe.FindAllStringSubmatch(text, -1) {
		if d := parseCompoundDuration(match[1]); d > best {
			best = d
		}
	}
	for _, match := range retryAfterRe.FindAllStringSubmatch(text, -1) {
		val, err := strconv.ParseFloat(match[1], 64)
		if err != nil || math.IsNaN(val) || math.IsInf(val, 0) || val <= 0 {
			continue
		}
		unit := strings.ToLower(match[2])
		if unit == "" {
			unit = "s"
		}
		if d := scaledDuration(val, unit); d > best {
			best = d
		}
	}
	return best
}

func parseCompoundDuration(raw string) time.Duration {
	var total time.Duration
	for _, part := range durationPartRe.FindAllStringSubmatch(raw, -1) {
		val, err := strconv.ParseFloat(part[1], 64)
		if err != nil || math.IsNaN(val) || math.IsInf(val, 0) || val <= 0 {
			continue
		}
		d := scaledDuration(val, strings.ToLower(part[2]))
		if d <= 0 {
			continue
		}
		if d > math.MaxInt64-total {
			return time.Duration(math.MaxInt64)
		}
		total += d
	}
	return total
}

func scaledDuration(val float64, unit string) time.Duration {
	var mult float64
	switch {
	case strings.HasPrefix(unit, "d"):
		mult = float64(24 * time.Hour)
	case strings.HasPrefix(unit, "h"):
		mult = float64(time.Hour)
	case strings.HasPrefix(unit, "m"):
		mult = float64(time.Minute)
	default:
		mult = float64(time.Second)
	}
	ns := val * mult
	if ns >= float64(math.MaxInt64) {
		return time.Duration(math.MaxInt64)
	}
	return time.Duration(ns)
}

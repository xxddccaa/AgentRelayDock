package issuerelay

import (
	"regexp"
	"strings"
)

// MaxTransientRelayRetries is the maximum number of automatic same-stage
// retries allowed for consecutive transient network or rate-limit failures
// before escalating the relay run to a human.
const MaxTransientRelayRetries = 3

var (
	// fileLineRefRe strips file:line tokens (e.g. "handler.go:429") and
	// positional numeric references (e.g. "line 502", "port 503") before
	// scanning for HTTP status codes so source locations are not mistaken for
	// gateway or rate-limit errors.
	fileLineRefRe = regexp.MustCompile(`\b[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]+:\d+\b`)
	posNumberRe   = regexp.MustCompile(`\b(?:line|col|column|row|port|pid|byte|offset|char|attempt|round|exit\s+code|exit\s+status)\s*[:=#]?\s*\d+\b`)

	transientStatusCodeRe = regexp.MustCompile(`\b(?:429|502|503|504)\b`)
	permanentStatusCodeRe = regexp.MustCompile(`\b(?:400|401|402|403)\b`)
	eofWordRe             = regexp.MustCompile(`\beof\b`)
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

// transientErrorMarkers identify temporary network, stream, gateway, or
// rate-limit disruptions safe to retry in the same relay stage and round.
var transientErrorMarkers = []string{
	"rate limit",
	"rate_limit",
	"rate-limit",
	"ratelimit",
	"too many requests",
	"requests per minute",
	"quota exceeded",
	"resource_exhausted",
	"resource exhausted",
	"overloaded",
	"capacity exceeded",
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

// IsTransientRelayTaskError reports whether a failed relay task error message
// looks like a transient network, rate-limit, or gateway disruption that can
// be safely retried without consuming a review round.
func IsTransientRelayTaskError(errMsg string) bool {
	trimmed := strings.TrimSpace(errMsg)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, marker := range permanentErrorMarkers {
		if strings.Contains(lower, marker) {
			return false
		}
	}

	sanitized := posNumberRe.ReplaceAllString(fileLineRefRe.ReplaceAllString(lower, " "), " ")
	if permanentStatusCodeRe.MatchString(sanitized) {
		return false
	}
	if transientStatusCodeRe.MatchString(sanitized) {
		return true
	}
	if eofWordRe.MatchString(sanitized) {
		return true
	}
	for _, marker := range transientErrorMarkers {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

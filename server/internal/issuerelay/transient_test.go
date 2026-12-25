package issuerelay

import (
	"testing"
	"time"
)

func TestIsTransientRelayTaskError(t *testing.T) {
	cases := []struct {
		name string
		msg  string
		want bool
	}{
		// Empty / whitespace
		{name: "empty", msg: "", want: false},
		{name: "whitespace only", msg: "   \n\t  ", want: false},

		// Transient HTTP / rate limit / quota jitter
		{name: "http 429", msg: "HTTP 429 Too Many Requests", want: true},
		{name: "bare 429 status", msg: "API returned status=429", want: true},
		{name: "rate limit phrase", msg: "error: rate limit reached, retry shortly", want: true},
		{name: "rate_limit token", msg: "provider error: rate_limit_exceeded", want: true},
		{name: "quota exceeded jitter", msg: "Quota exceeded for quota metric 'Requests' per minute", want: true},
		{name: "resource exhausted", msg: "rpc error: code = ResourceExhausted desc = resource_exhausted", want: true},
		{name: "502 bad gateway", msg: "502 Bad Gateway", want: true},
		{name: "503 service unavailable", msg: "upstream returned 503 Service Unavailable", want: true},
		{name: "504 gateway timeout", msg: "POST /v1/messages: 504 Gateway Timeout", want: true},
		{name: "overloaded", msg: "API Error: Overloaded, please try again later", want: true},

		// Transient transport / stream / timeout errors
		{name: "unexpected eof", msg: "Post \"https://api.example.com\": unexpected EOF", want: true},
		{name: "io eof", msg: "stream read error: EOF", want: true},
		{name: "connection reset", msg: "read tcp 10.0.0.1:12345->1.2.3.4:443: read: connection reset by peer", want: true},
		{name: "broken pipe", msg: "write tcp: broken pipe", want: true},
		{name: "i/o timeout", msg: "dial tcp 1.2.3.4:443: i/o timeout", want: true},
		{name: "tls handshake timeout", msg: "net/http: TLS handshake timeout", want: true},
		{name: "context deadline exceeded", msg: "Get \"https://api.example.com\": context deadline exceeded", want: true},
		{name: "connection stalled cursor", msg: "cursor-agent exited with error: exit status 1; cursor stderr: RetriableError: Connection stalled", want: true},
		{name: "stream interrupted antigravity", msg: "The stream was interrupted. Please continue the task you were working on.", want: true},
		{name: "network issue antigravity", msg: "There was a network issue connecting to the server, please try again.", want: true},
		{name: "provider network reason", msg: "agent failed\nagent_error.provider_network", want: true},
		{name: "socket hang up", msg: "Error: socket hang up", want: true},
		{name: "no such host", msg: "dial tcp: lookup api.example.com: no such host", want: true},
		{name: "http2 goaway", msg: "http2: server sent GOAWAY and closed the connection", want: true},
		{name: "fetch failed", msg: "request error: fetch failed", want: true},

		// Permanent code / test / syntax errors
		{name: "syntax error", msg: "SyntaxError: invalid syntax", want: false},
		{name: "syntax error with eof", msg: "bash: syntax error: unexpected EOF", want: false},
		{name: "python eof while parsing", msg: "SyntaxError: unexpected EOF while parsing", want: false},
		{name: "file line 429 syntax", msg: "server/internal/handler/issue_relay.go:429: syntax error: unexpected }", want: false},
		{name: "line 502 undefined", msg: "undefined: fooBar at line 502", want: false},
		{name: "port 503 permission", msg: "bind port 503: permission denied", want: false},
		{name: "go test failure mentioning 429", msg: "--- FAIL: TestHandle429RateLimit (0.01s)", want: false},
		{name: "test timed out", msg: "panic: test timed out after 10m0s", want: false},
		{name: "tests failed", msg: "tests failed with 2 assertion errors", want: false},
		{name: "assertion failed", msg: "AssertionError: expected 200 got 503", want: false},
		{name: "compile error", msg: "compilation failed: cannot use string as int", want: false},
		{name: "build failed", msg: "build failed: missing return at end of function", want: false},
		{name: "nil pointer panic", msg: "panic: runtime error: invalid memory address or nil pointer dereference", want: false},
		{name: "exit code 429 not status", msg: "process failed with exit code 429", want: false},

		// Permanent permission / auth / config / billing errors
		{name: "permission denied", msg: "open /etc/secret: permission denied", want: false},
		{name: "permission denied on dial", msg: "dial tcp 1.2.3.4:443: connect: permission denied", want: false},
		{name: "unauthorized 401", msg: "HTTP 401 Unauthorized: invalid API key", want: false},
		{name: "forbidden 403", msg: "403 Forbidden: access denied", want: false},
		{name: "bad request 400", msg: "400 Bad Request: invalid model parameter", want: false},
		{name: "command not found", msg: "sh: claude: command not found", want: false},
		{name: "no such file", msg: "exec: no such file or directory", want: false},
		{name: "invalid config", msg: "invalid configuration: missing required token", want: false},
		{name: "unknown flag", msg: "flag provided but not defined: unknown flag --bogus", want: false},
		{name: "insufficient quota billing", msg: "You exceeded your current quota, insufficient_quota: check your billing details", want: false},
		{name: "payment required 402", msg: "HTTP 402 Payment Required", want: false},
		{name: "generic agent crash", msg: "agent crashed", want: false},
		{name: "generic non-transient", msg: "unexpected exit status 1", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsTransientRelayTaskError(tc.msg); got != tc.want {
				t.Fatalf("IsTransientRelayTaskError(%q) = %v, want %v", tc.msg, got, tc.want)
			}
		})
	}
}

func TestClassifyTransientError(t *testing.T) {
	cases := []struct {
		name      string
		msg       string
		wantKind  TransientErrorKind
		wantAfter time.Duration
	}{
		{
			name:      "individual quota reached resets in 2h23m13s",
			msg:       "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h23m13s.",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 2*time.Hour + 23*time.Minute + 13*time.Second,
		},
		{
			name:      "resets in 30s",
			msg:       "429 Too Many Requests. Resets in 30s",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 30 * time.Second,
		},
		{
			name:      "resets in 2m5s",
			msg:       "RESOURCE_EXHAUSTED: quota exceeded, resets in 2m5s",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 2*time.Minute + 5*time.Second,
		},
		{
			name:      "resets in 1h2m3s",
			msg:       "rate limit reached; Resets in 1h2m3s",
			wantKind:  TransientErrorRateLimit,
			wantAfter: time.Hour + 2*time.Minute + 3*time.Second,
		},
		{
			name:      "resets in 2d 3h",
			msg:       "quota reached; Resets in 2d 3h",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 51 * time.Hour,
		},
		{
			name:      "retry-after 45",
			msg:       "HTTP 429 Too Many Requests; Retry-After: 45",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 45 * time.Second,
		},
		{
			name:      "retry-after 400 not treated as http 400",
			msg:       "capacity exceeded; Retry-After: 400",
			wantKind:  TransientErrorRateLimit,
			wantAfter: 400 * time.Second,
		},
		{
			name:      "huge duration does not overflow",
			msg:       "quota reached; Resets in 99999999999999h",
			wantKind:  TransientErrorRateLimit,
			wantAfter: time.Duration(1<<63 - 1),
		},
		{
			name:      "network jitter distinct from rate limit",
			msg:       "read tcp 10.0.0.1:443: connection reset by peer",
			wantKind:  TransientErrorNetwork,
			wantAfter: 0,
		},
		{
			name:      "502 bad gateway is network",
			msg:       "502 Bad Gateway",
			wantKind:  TransientErrorNetwork,
			wantAfter: 0,
		},
		{
			name:      "insufficient quota remains permanent",
			msg:       "You exceeded your current quota, insufficient_quota: check your billing details",
			wantKind:  TransientErrorNone,
			wantAfter: 0,
		},
		{
			name:      "syntax error with resets in remains permanent",
			msg:       "SyntaxError: rate limit Resets in 30s",
			wantKind:  TransientErrorNone,
			wantAfter: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyTransientError(tc.msg)
			if got.Kind != tc.wantKind || got.RetryAfter != tc.wantAfter {
				t.Fatalf("ClassifyTransientError(%q) = %+v, want kind=%q after=%v",
					tc.msg, got, tc.wantKind, tc.wantAfter)
			}
		})
	}
}

func TestComputeTransientRetryDelay(t *testing.T) {
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)

	t.Run("network exponential backoff", func(t *testing.T) {
		class := TransientErrorClassification{Kind: TransientErrorNetwork}
		for _, tc := range []struct {
			attempt int
			want    time.Duration
		}{
			{attempt: 1, want: 5 * time.Second},
			{attempt: 2, want: 15 * time.Second},
			{attempt: 3, want: 30 * time.Second},
		} {
			got, ok := ComputeTransientRetryDelay(class, tc.attempt, time.Time{}, now)
			if !ok || got != tc.want {
				t.Fatalf("attempt %d: got (%v, %v), want (%v, true)", tc.attempt, got, ok, tc.want)
			}
		}
	})

	t.Run("rate limit adds buffer and enforces bounds", func(t *testing.T) {
		cases := []struct {
			name    string
			after   time.Duration
			resetAt time.Time
			attempt int
			want    time.Duration
			wantOK  bool
		}{
			{name: "no hint uses exponential backoff", attempt: 2, want: 15 * time.Second, wantOK: true},
			{name: "30s plus 3s buffer", after: 30 * time.Second, attempt: 1, want: 33 * time.Second, wantOK: true},
			{name: "1s plus 3s clamped to min 5s", after: time.Second, attempt: 1, want: MinTransientRetryDelay, wantOK: true},
			{name: "30m boundary capped at 30m", after: 30 * time.Minute, attempt: 1, want: MaxTransientRetryDelay, wantOK: true},
			{name: "30m1s exceeds cap escalates", after: 30*time.Minute + time.Second, attempt: 1, want: 0, wantOK: false},
			{name: "2h23m13s exceeds cap escalates", after: 2*time.Hour + 23*time.Minute + 13*time.Second, attempt: 1, want: 0, wantOK: false},
			{name: "snapshot reset overrides shorter text", after: 30 * time.Second, resetAt: now.Add(5 * time.Minute), attempt: 1, want: 5*time.Minute + 3*time.Second, wantOK: true},
			{name: "past snapshot reset ignored", after: 30 * time.Second, resetAt: now.Add(-5 * time.Minute), attempt: 1, want: 33 * time.Second, wantOK: true},
			{name: "snapshot reset over 30m escalates", resetAt: now.Add(45 * time.Minute), attempt: 1, want: 0, wantOK: false},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				class := TransientErrorClassification{Kind: TransientErrorRateLimit, RetryAfter: tc.after}
				got, ok := ComputeTransientRetryDelay(class, tc.attempt, tc.resetAt, now)
				if ok != tc.wantOK || got != tc.want {
					t.Fatalf("got (%v, %v), want (%v, %v)", got, ok, tc.want, tc.wantOK)
				}
			})
		}
	})

	t.Run("non-transient returns false", func(t *testing.T) {
		if got, ok := ComputeTransientRetryDelay(TransientErrorClassification{}, 1, time.Time{}, now); ok || got != 0 {
			t.Fatalf("got (%v, %v), want (0, false)", got, ok)
		}
	})
}

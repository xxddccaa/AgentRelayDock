package issuerelay

import "testing"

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

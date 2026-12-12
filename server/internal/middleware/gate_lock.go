package middleware

import (
	"errors"
	"net/http"
	"os"
	"strings"
)

const EnvGateLockFile = "MULTICA_GATE_LOCK_FILE"

// GateLock pauses mutating requests and WebSocket upgrades while lockFile
// exists on disk so an upgrade health-gate window cannot commit business
// writes or daemon task claims that a rollback would discard.
func GateLock(lockFile string) func(http.Handler) http.Handler {
	lockFile = strings.TrimSpace(lockFile)
	if lockFile == "" {
		return func(next http.Handler) http.Handler { return next }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if gateLockActive(lockFile) && !gateLockAllows(r) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Retry-After", "2")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"engine promotion gate active; writes are paused"}`))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func gateLockActive(lockFile string) bool {
	_, err := os.Stat(lockFile)
	if err == nil {
		return true
	}
	// Fail closed on unexpected stat errors so permission issues do not drop isolation.
	return !errors.Is(err, os.ErrNotExist)
}

func gateLockAllows(r *http.Request) bool {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	switch r.URL.Path {
	case "/ws", "/api/daemon/ws", "/collab":
		return false
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	case http.MethodPost:
		return r.URL.Path == "/api/daemon/register" || r.URL.Path == "/api/daemon/heartbeat"
	default:
		return false
	}
}

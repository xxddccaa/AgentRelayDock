package middleware

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestGateLock(t *testing.T) {
	okHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	t.Run("disabled when env path is empty", func(t *testing.T) {
		h := GateLock("")(okHandler)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/issues", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("got status %d, want 200", rec.Code)
		}
	})

	lockFile := filepath.Join(t.TempDir(), "promote-gate.lock")
	if err := os.WriteFile(lockFile, []byte("locked\n"), 0o600); err != nil {
		t.Fatalf("create lock file: %v", err)
	}
	h := GateLock(lockFile)(okHandler)

	allowedWhileLocked := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/health"},
		{http.MethodGet, "/api/issues"},
		{http.MethodHead, "/health"},
		{http.MethodOptions, "/api/issues"},
		{http.MethodPost, "/api/daemon/register"},
		{http.MethodPost, "/api/daemon/heartbeat"},
	}
	for _, tc := range allowedWhileLocked {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s while locked: got %d, want 200", tc.method, tc.path, rec.Code)
		}
	}

	blockedWhileLocked := []struct {
		method string
		path   string
		ws     bool
	}{
		{http.MethodPost, "/api/issues", false},
		{http.MethodPatch, "/api/issues/123", false},
		{http.MethodPut, "/api/agents/123/management", false},
		{http.MethodDelete, "/api/issues/123", false},
		{http.MethodPost, "/api/daemon/tasks/claim", false},
		{http.MethodPost, "/api/daemon/claim", false},
		{http.MethodPost, "/api/daemon/runtimes/r1/tasks/claim", false},
		{http.MethodGet, "/api/daemon/ws", true},
		{http.MethodGet, "/ws", true},
		{http.MethodGet, "/collab", false},
		{http.MethodGet, "/api/github/setup", false},
		{http.MethodGet, "/api/github/setup/", false},
		{http.MethodGet, "/api/integrations/composio/callback", false},
		{http.MethodGet, "/api/apps/oauth/callback", false},
	}
	for _, tc := range blockedWhileLocked {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.ws {
			req.Header.Set("Upgrade", "websocket")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s while locked: got %d, want 503", tc.method, tc.path, rec.Code)
		}
		if rec.Header().Get("Retry-After") == "" {
			t.Fatalf("%s %s missing Retry-After header", tc.method, tc.path)
		}
	}

	if err := os.Remove(lockFile); err != nil {
		t.Fatalf("remove lock file: %v", err)
	}
	for _, tc := range blockedWhileLocked {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if tc.ws {
			req.Header.Set("Upgrade", "websocket")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s after unlock: got %d, want 200", tc.method, tc.path, rec.Code)
		}
	}
}

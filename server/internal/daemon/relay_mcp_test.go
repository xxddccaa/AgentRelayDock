package daemon

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRelayMCPBroker(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/relay/mcp" || r.Header.Get("Authorization") != "Bearer mat_relay" {
			http.Error(w, "unexpected upstream request", http.StatusBadRequest)
			return
		}
		if r.Header.Get("X-Workspace-ID") != "" || r.Header.Get("X-Task-ID") != "" {
			http.Error(w, "daemon must not trust client task headers", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer upstream.Close()
	config, broker, err := startRelayMCP(upstream.URL, "mat_relay")
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	var parsed struct {
		MCPServers map[string]struct{ URL string }
	}
	if err := json.Unmarshal(config, &parsed); err != nil {
		t.Fatal(err)
	}
	endpoint := parsed.MCPServers["multica-relay"].URL
	if endpoint == "" {
		t.Fatal("relay MCP config does not name a multica-relay server")
	}
	for _, testCase := range []struct {
		endpoint string
		origin   string
		status   int
	}{
		{endpoint, "", http.StatusAccepted},
		{endpoint + "/wrong", "", http.StatusNotFound},
		{endpoint, "https://example.test", http.StatusNotFound},
	} {
		request, err := http.NewRequest(http.MethodPost, testCase.endpoint, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("X-Task-ID", "client supplied")
		if testCase.origin != "" {
			request.Header.Set("Origin", testCase.origin)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != testCase.status {
			t.Errorf("got %d, want %d: %s", response.StatusCode, testCase.status, body)
		}
	}
}

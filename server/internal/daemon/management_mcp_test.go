package daemon

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestManagementMCPBroker(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/management/mcp" || r.Header.Get("Authorization") != "Bearer mat_test" || r.Header.Get("X-Workspace-ID") != "" {
			http.Error(w, "unexpected upstream request", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer upstream.Close()
	config, broker, err := startManagementMCP(upstream.URL, "mat_test")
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
	endpoint := parsed.MCPServers["multica-management"].URL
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
		request.Header.Set("X-Workspace-ID", "client supplied")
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

package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

func setupRelayTestEnv(t *testing.T, serverURL, token string) {
	t.Helper()
	redirectTestHome(t, t.TempDir())
	t.Setenv("MULTICA_SERVER_URL", serverURL)
	t.Setenv("MULTICA_TOKEN", token)
	t.Setenv("MULTICA_WORKSPACE_ID", "ws-relay-test")
	t.Setenv("MULTICA_AGENT_ID", "agent-relay-test")
	t.Setenv("MULTICA_TASK_ID", "task-relay-test")
}

func runRelayTestCmd(t *testing.T, args ...string) (string, error) {
	t.Helper()
	cmd := &cobra.Command{Use: "multica", SilenceUsage: true, SilenceErrors: true}
	cmd.PersistentFlags().String("server-url", "", "")
	cmd.PersistentFlags().String("workspace-id", "", "")
	cmd.PersistentFlags().String("profile", "", "")
	cmd.AddCommand(newRelayCmd())

	var stdout bytes.Buffer
	cmd.SetOut(&stdout)
	cmd.SetErr(&bytes.Buffer{})
	cmd.SetArgs(append([]string{"relay"}, args...))
	err := cmd.Execute()
	return stdout.String(), err
}

func TestRelaySubmitReviewSendsRPCAndNormalizesPayload(t *testing.T) {
	var gotPath, gotAuth, gotWS, gotTaskID string
	var gotBody struct {
		JSONRPC string `json:"jsonrpc"`
		Method  string `json:"method"`
		Params  struct {
			Name      string         `json:"name"`
			Arguments map[string]any `json:"arguments"`
		} `json:"params"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotWS = r.Header.Get("X-Workspace-ID")
		gotTaskID = r.Header.Get("X-Task-ID")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"result": map[string]any{
				"content": []map[string]string{{"type": "text", "text": "Stored this relay_submit_review submission for the relay's reviewing stage."}},
				"isError": false,
			},
		})
	}))
	defer srv.Close()

	// Exercise ws:// -> http:// URL conversion as well as task credential headers.
	wsURL := "ws://" + strings.TrimPrefix(srv.URL, "http://") + "/ws"
	setupRelayTestEnv(t, wsURL, "mat_relay_secret_token")

	out, err := runRelayTestCmd(t,
		"submit-review",
		"--verdict", "revise",
		"--summary", "  needs a small fix  ",
		"--items-json", `[{"category":"a","title":"rename var","text":"use clearer name","options":{"a":"x","b":"y"},"recommended":"a"}]`,
	)
	if err != nil {
		t.Fatalf("submit-review failed: %v", err)
	}
	if !strings.Contains(out, "Stored this relay_submit_review submission") {
		t.Fatalf("stdout = %q", out)
	}
	if gotPath != "/api/relay/mcp" {
		t.Fatalf("path = %q, want /api/relay/mcp", gotPath)
	}
	if gotAuth != "Bearer mat_relay_secret_token" {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	if gotWS != "ws-relay-test" || gotTaskID != "task-relay-test" {
		t.Fatalf("headers ws=%q task=%q", gotWS, gotTaskID)
	}
	if gotBody.JSONRPC != "2.0" || gotBody.Method != "tools/call" || gotBody.Params.Name != "relay_submit_review" {
		t.Fatalf("unexpected RPC envelope: %+v", gotBody)
	}
	if gotBody.Params.Arguments["verdict"] != "REVISE" {
		t.Fatalf("verdict = %v, want REVISE", gotBody.Params.Arguments["verdict"])
	}
	if gotBody.Params.Arguments["summary"] != "needs a small fix" {
		t.Fatalf("summary = %v", gotBody.Params.Arguments["summary"])
	}
	items, _ := gotBody.Params.Arguments["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("items = %v", gotBody.Params.Arguments["items"])
	}
	item, _ := items[0].(map[string]any)
	if item["category"] != "A" || item["recommended"] != "A" || item["text"] != "use clearer name" {
		t.Fatalf("unexpected item: %v", item)
	}
}

func TestRelaySubmitReviewRejectsInvalidInputs(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatalf("server should not be called on invalid input")
	}))
	defer srv.Close()
	setupRelayTestEnv(t, srv.URL, "mat_test")

	cases := []struct {
		name string
		args []string
	}{
		{"approve with blocker", []string{"submit-review", "--verdict", "APPROVE", "--items-json", `[{"category":"A","text":"fix"}]`}},
		{"b2 without blocked", []string{"submit-review", "--verdict", "REVISE", "--items-json", `[{"category":"B2","text":"schema"}]`}},
		{"unknown field", []string{"submit-review", "--verdict", "APPROVE", "--items-json", `[{"category":"D","text":"ok","extra":1}]`}},
		{"non-array json", []string{"submit-review", "--verdict", "APPROVE", "--items-json", `null`}},
		{"trailing json", []string{"submit-review", "--verdict", "APPROVE", "--items-json", `[] {}`}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := runRelayTestCmd(t, tc.args...); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRelaySubmitLeadSendsDecision(t *testing.T) {
	var gotName string
	var gotArgs map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		gotName = body.Params.Name
		gotArgs = body.Params.Arguments
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"result": map[string]any{
				"content": []map[string]string{{"type": "text", "text": "Stored lead decision."}},
				"isError": false,
			},
		})
	}))
	defer srv.Close()
	setupRelayTestEnv(t, srv.URL, "mat_lead_token")

	if _, err := runRelayTestCmd(t,
		"submit-lead",
		"--decision", "update_full_test",
		"--rationale", "host lacks protoc",
		"--full-test-cmd", "go test ./cmd/multica -count=1",
	); err != nil {
		t.Fatalf("submit-lead failed: %v", err)
	}
	if gotName != "relay_submit_lead_decision" {
		t.Fatalf("tool name = %q", gotName)
	}
	if gotArgs["decision"] != "UPDATE_FULL_TEST" || gotArgs["full_test_cmd"] != "go test ./cmd/multica -count=1" {
		t.Fatalf("unexpected args: %v", gotArgs)
	}

	if _, err := runRelayTestCmd(t, "submit-lead", "--decision", "UPDATE_FULL_TEST", "--rationale", "missing cmd"); err == nil {
		t.Fatal("expected error when UPDATE_FULL_TEST omits --full-test-cmd")
	}
}

func TestRelaySubmitFullTestSupportsDirtyFilesAndDiffStatFile(t *testing.T) {
	var gotName string
	var gotArgs map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		gotName = body.Params.Name
		gotArgs = body.Params.Arguments
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"result": map[string]any{
				"content": []map[string]string{{"type": "text", "text": "Stored full-test submission."}},
				"isError": false,
			},
		})
	}))
	defer srv.Close()
	setupRelayTestEnv(t, srv.URL, "mat_full_test_token")

	statFile := filepath.Join(t.TempDir(), "diffstat.txt")
	if err := os.WriteFile(statFile, []byte("2 files changed, 10 insertions(+)\n"), 0o600); err != nil {
		t.Fatalf("write diff stat file: %v", err)
	}

	if _, err := runRelayTestCmd(t,
		"submit-full-test",
		"--status", "pass",
		"--summary", "all green",
		"--commit-sha", "abc1234",
		"--branch", "selfdev/wave3-backend",
		"--diff-stat-file", statFile,
		"--dirty-files", "a.go, b.go",
		"--dirty-files", "c.go",
		"--test-summary", "go test passed",
	); err != nil {
		t.Fatalf("submit-full-test failed: %v", err)
	}
	if gotName != "relay_submit_full_test" {
		t.Fatalf("tool name = %q", gotName)
	}
	if gotArgs["status"] != "PASS" ||
		gotArgs["commit_sha"] != "abc1234" ||
		gotArgs["branch"] != "selfdev/wave3-backend" ||
		gotArgs["diff_stat"] != "2 files changed, 10 insertions(+)" ||
		gotArgs["test_summary"] != "go test passed" {
		t.Fatalf("unexpected args: %v", gotArgs)
	}
	var gotDirty []string
	for _, entry := range gotArgs["dirty_files"].([]any) {
		gotDirty = append(gotDirty, entry.(string))
	}
	if want := []string{"a.go", "b.go", "c.go"}; !reflect.DeepEqual(gotDirty, want) {
		t.Fatalf("dirty_files = %v, want %v", gotDirty, want)
	}

	if _, err := runRelayTestCmd(t,
		"submit-full-test",
		"--status", "PASS",
		"--diff-stat", "inline",
		"--diff-stat-file", statFile,
	); err == nil {
		t.Fatal("expected error when both --diff-stat and --diff-stat-file are set")
	}
}

func TestRelaySubmitFullTestSupportsDiffPreviewAndFile(t *testing.T) {
	var gotArgs map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Params struct {
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request: %v", err)
		}
		gotArgs = body.Params.Arguments
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"result": map[string]any{
				"content": []map[string]string{{"type": "text", "text": "Stored full-test submission."}},
				"isError": false,
			},
		})
	}))
	defer srv.Close()
	setupRelayTestEnv(t, srv.URL, "mat_diff_preview_token")

	diff := " context\n+added\n-removed"
	if _, err := runRelayTestCmd(t,
		"submit-full-test",
		"--status", "PASS",
		"--diff-preview", diff,
	); err != nil {
		t.Fatalf("submit-full-test --diff-preview failed: %v", err)
	}
	if gotArgs["diff_preview"] != diff {
		t.Fatalf("diff_preview = %q, want %q", gotArgs["diff_preview"], diff)
	}

	previewFile := filepath.Join(t.TempDir(), "change.diff")
	fileDiff := "diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+new\n"
	if err := os.WriteFile(previewFile, []byte(fileDiff), 0o600); err != nil {
		t.Fatalf("write diff preview file: %v", err)
	}
	if _, err := runRelayTestCmd(t,
		"submit-full-test",
		"--status", "PASS",
		"--diff-preview-file", previewFile,
	); err != nil {
		t.Fatalf("submit-full-test --diff-preview-file failed: %v", err)
	}
	if gotArgs["diff_preview"] != strings.TrimRight(fileDiff, "\r\n") {
		t.Fatalf("diff_preview from file = %q, want %q", gotArgs["diff_preview"], strings.TrimRight(fileDiff, "\r\n"))
	}

	if _, err := runRelayTestCmd(t,
		"submit-full-test",
		"--status", "PASS",
		"--diff-preview", "+inline",
		"--diff-preview-file", previewFile,
	); err == nil {
		t.Fatal("expected error when both --diff-preview and --diff-preview-file are set")
	}
}

func TestRelaySubmitErrorsDoNotLeakToken(t *testing.T) {
	const secret = "mat_super_secret_do_not_leak"

	t.Run("http json error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "rejected token " + secret})
		}))
		defer srv.Close()
		setupRelayTestEnv(t, srv.URL, secret)

		_, err := runRelayTestCmd(t, "submit-review", "--verdict", "APPROVE")
		if err == nil {
			t.Fatal("expected error")
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatalf("error leaked token: %v", err)
		}
		if !strings.Contains(err.Error(), "HTTP 403") || !strings.Contains(err.Error(), "[REDACTED]") {
			t.Fatalf("unexpected error message: %v", err)
		}
	})

	t.Run("jsonrpc error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"error":   map[string]any{"code": -32602, "message": "bad token " + secret},
			})
		}))
		defer srv.Close()
		setupRelayTestEnv(t, srv.URL, secret)

		_, err := runRelayTestCmd(t, "submit-lead", "--decision", "A")
		if err == nil {
			t.Fatal("expected error")
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatalf("error leaked token: %v", err)
		}
	})

	t.Run("tool isError response", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"result": map[string]any{
					"content": []map[string]string{{"type": "text", "text": "wrong stage for " + secret}},
					"isError": true,
				},
			})
		}))
		defer srv.Close()
		setupRelayTestEnv(t, srv.URL, secret)

		_, err := runRelayTestCmd(t, "submit-full-test", "--status", "FAIL")
		if err == nil {
			t.Fatal("expected error")
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatalf("error leaked token: %v", err)
		}
		if !strings.Contains(err.Error(), "wrong stage") {
			t.Fatalf("unexpected error message: %v", err)
		}
	})

	t.Run("missing server url", func(t *testing.T) {
		setupRelayTestEnv(t, "", secret)
		_, err := runRelayTestCmd(t, "submit-review", "--verdict", "APPROVE")
		if err == nil || !strings.Contains(err.Error(), "MULTICA_SERVER_URL") {
			t.Fatalf("unexpected error: %v", err)
		}
	})
}

func TestRelayCommandRegisteredInRoot(t *testing.T) {
	found := false
	for _, c := range rootCmd.Commands() {
		if c.Name() == "relay" {
			found = true
			break
		}
	}
	if !found {
		t.Fatal("relay command is not registered on rootCmd")
	}
}

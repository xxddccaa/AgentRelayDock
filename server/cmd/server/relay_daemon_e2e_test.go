package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/handler"
	"github.com/multica-ai/multica/server/internal/issuerelay"
)

// fakeCLISource is compiled into a temp binary per test run so the fake agent
// can parse Claude's stream-json stdin line, invoke the daemon's real loopback
// multica-relay MCP broker over HTTP, coordinate file barriers, and emit valid
// stream-json responses with zero dependency on python3, curl, or real CLIs.
const fakeCLISource = `package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type mcpCallSpec struct {
	Tool      string         ` + "`json:\"tool\"`" + `
	Arguments map[string]any ` + "`json:\"arguments\"`" + `
}

type stepSpec struct {
	Summary     string       ` + "`json:\"summary\"`" + `
	MCPCall     *mcpCallSpec ` + "`json:\"mcp_call,omitempty\"`" + `
	EnteredFile string       ` + "`json:\"entered_file,omitempty\"`" + `
	ReleaseFile string       ` + "`json:\"release_file,omitempty\"`" + `
}

type scenarioConfig struct {
	Issues   map[string]string   ` + "`json:\"issues\"`" + `
	Steps    map[string]stepSpec ` + "`json:\"steps\"`" + `
	TraceDir string              ` + "`json:\"trace_dir\"`" + `
}

type traceEntry struct {
	CaseTag   string ` + "`json:\"case_tag\"`" + `
	Stage     string ` + "`json:\"stage\"`" + `
	Round     int    ` + "`json:\"round\"`" + `
	Event     string ` + "`json:\"event\"`" + `
	TimeNS    int64  ` + "`json:\"time_ns\"`" + `
	Prompt    string ` + "`json:\"prompt\"`" + `
	MCPURL    string ` + "`json:\"mcp_url,omitempty\"`" + `
	MCPTool   string ` + "`json:\"mcp_tool,omitempty\"`" + `
	MCPCalled bool   ` + "`json:\"mcp_called\"`" + `
}

var (
	issueIDRe = regexp.MustCompile(` + "`Your assigned issue ID is:\\s*([0-9a-fA-F-]+)`" + `)
	stageRe   = regexp.MustCompile(` + "`Relay round (\\d+)/\\d+ — (Coding|Review|B1 decision|Full test)`" + `)
)

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--version" || arg == "-v" {
			fmt.Println("2.1.110 (Claude Code)")
			return
		}
	}

	mcpConfigPath := ""
	for i := 1; i < len(os.Args)-1; i++ {
		if os.Args[i] == "--mcp-config" {
			mcpConfigPath = os.Args[i+1]
			break
		}
	}

	cfgPath := os.Getenv("RELAY_E2E_SCENARIO_FILE")
	if cfgPath == "" {
		fail("RELAY_E2E_SCENARIO_FILE is not set")
	}
	rawCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		fail("read scenario file: %v", err)
	}
	var cfg scenarioConfig
	if err := json.Unmarshal(rawCfg, &cfg); err != nil {
		fail("decode scenario file: %v", err)
	}

	reader := bufio.NewReaderSize(os.Stdin, 4*1024*1024)
	var prompt string
	for {
		line, err := reader.ReadString('\n')
		if strings.TrimSpace(line) != "" {
			var frame struct {
				Type      string ` + "`json:\"type\"`" + `
				RequestID string ` + "`json:\"request_id\"`" + `
			}
			if jsonErr := json.Unmarshal([]byte(line), &frame); jsonErr == nil && frame.Type == "control_request" {
				emit(map[string]any{
					"type": "control_response",
					"response": map[string]any{
						"subtype":    "success",
						"request_id": frame.RequestID,
						"response":   map[string]any{},
					},
				})
				if err == io.EOF {
					fail("EOF after control_request without receiving prompt")
				}
				continue
			}
			prompt = extractPrompt(line)
			break
		}
		if err != nil {
			fail("read stdin: %v", err)
		}
	}

	issueMatch := issueIDRe.FindStringSubmatch(prompt)
	stageMatch := stageRe.FindStringSubmatch(prompt)
	if len(issueMatch) < 2 || len(stageMatch) < 3 {
		fail("missing assigned issue ID or Relay round header in prompt: %q", clip(prompt, 400))
	}
	issueID := issueMatch[1]
	caseTag, ok := cfg.Issues[issueID]
	if !ok {
		fail("no E2E case mapped for issue ID %s", issueID)
	}
	round, err := strconv.Atoi(stageMatch[1])
	if err != nil {
		fail("parse round: %v", err)
	}
	stage := normalizeStage(stageMatch[2])
	key := fmt.Sprintf("%s:%s:%d", caseTag, stage, round)

	spec, ok := cfg.Steps[key]
	if !ok {
		fail("no fake CLI step configured for %s", key)
	}

	mcpURL := ""
	if mcpConfigPath != "" {
		mcpURL, err = loadRelayMCPURL(mcpConfigPath)
		if err != nil {
			fail("read mcp config: %v", err)
		}
	}

	writeTrace(cfg.TraceDir, traceEntry{
		CaseTag: caseTag, Stage: stage, Round: round,
		Event: "start", TimeNS: time.Now().UnixNano(),
		Prompt: prompt, MCPURL: mcpURL,
	})

	if spec.EnteredFile != "" {
		if err := os.WriteFile(spec.EnteredFile, []byte(fmt.Sprintf("%d\n", time.Now().UnixNano())), 0o600); err != nil {
			fail("write entered file: %v", err)
		}
	}
	if spec.ReleaseFile != "" {
		deadline := time.Now().Add(30 * time.Second)
		for {
			if _, err := os.Stat(spec.ReleaseFile); err == nil {
				break
			}
			if time.Now().After(deadline) {
				fail("timed out waiting for release file %s", spec.ReleaseFile)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}

	mcpCalled := false
	mcpTool := ""
	if spec.MCPCall != nil {
		if mcpURL == "" {
			fail("step %s expects MCP call %s, but no multica-relay MCP URL was provided", key, spec.MCPCall.Tool)
		}
		if err := callRelayMCP(mcpURL, spec.MCPCall.Tool, spec.MCPCall.Arguments); err != nil {
			fail("step %s MCP call %s failed: %v", key, spec.MCPCall.Tool, err)
		}
		mcpCalled = true
		mcpTool = spec.MCPCall.Tool
	}

	writeTrace(cfg.TraceDir, traceEntry{
		CaseTag: caseTag, Stage: stage, Round: round,
		Event: "end", TimeNS: time.Now().UnixNano(),
		Prompt: prompt, MCPURL: mcpURL, MCPTool: mcpTool, MCPCalled: mcpCalled,
	})

	sessionID := fmt.Sprintf("fake-sess-%s-%s-%d", caseTag, stage, round)
	emit(map[string]any{
		"type":       "system",
		"session_id": sessionID,
	})
	emit(map[string]any{
		"type":       "result",
		"subtype":    "success",
		"is_error":   false,
		"session_id": sessionID,
		"result":     spec.Summary,
	})
}

func extractPrompt(rawLine string) string {
	var envelope struct {
		Message struct {
			Content any ` + "`json:\"content\"`" + `
		} ` + "`json:\"message\"`" + `
	}
	if err := json.Unmarshal([]byte(rawLine), &envelope); err == nil {
		switch content := envelope.Message.Content.(type) {
		case string:
			return content
		case []any:
			var parts []string
			for _, item := range content {
				if m, ok := item.(map[string]any); ok {
					if text, ok := m["text"].(string); ok {
						parts = append(parts, text)
					}
				}
			}
			if len(parts) > 0 {
				return strings.Join(parts, "\n")
			}
		}
	}
	return rawLine
}

func normalizeStage(label string) string {
	switch label {
	case "Coding":
		return "coding"
	case "Review":
		return "reviewing"
	case "B1 decision":
		return "b1_pending"
	case "Full test":
		return "full_testing"
	default:
		return strings.ToLower(strings.ReplaceAll(label, " ", "_"))
	}
}

func loadRelayMCPURL(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var cfg struct {
		MCPServers map[string]struct {
			URL string ` + "`json:\"url\"`" + `
		} ` + "`json:\"mcpServers\"`" + `
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return "", err
	}
	entry, ok := cfg.MCPServers["multica-relay"]
	if !ok {
		return "", nil
	}
	return entry.URL, nil
}

func callRelayMCP(endpoint, tool string, args map[string]any) error {
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      tool,
			"arguments": args,
		},
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, string(respBody))
	}
	var rpcResp struct {
		Error  any ` + "`json:\"error\"`" + `
		Result struct {
			IsError bool ` + "`json:\"isError\"`" + `
			Content []struct {
				Text string ` + "`json:\"text\"`" + `
			} ` + "`json:\"content\"`" + `
		} ` + "`json:\"result\"`" + `
	}
	if err := json.Unmarshal(respBody, &rpcResp); err != nil {
		return fmt.Errorf("decode rpc response: %w (%s)", err, string(respBody))
	}
	if rpcResp.Error != nil {
		return fmt.Errorf("rpc error: %v", rpcResp.Error)
	}
	if rpcResp.Result.IsError {
		msg := string(respBody)
		if len(rpcResp.Result.Content) > 0 {
			msg = rpcResp.Result.Content[0].Text
		}
		return fmt.Errorf("tool error: %s", msg)
	}
	return nil
}

func writeTrace(dir string, entry traceEntry) {
	if dir == "" {
		return
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return
	}
	name := fmt.Sprintf("%020d-%s-%s-%d-%s.json", entry.TimeNS, entry.CaseTag, entry.Stage, entry.Round, entry.Event)
	_ = os.WriteFile(filepath.Join(dir, name), data, 0o600)
}

func emit(v any) {
	data, err := json.Marshal(v)
	if err != nil {
		fail("marshal output: %v", err)
	}
	fmt.Println(string(data))
}

func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "..."
}

func fail(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "fake-claude: "+format+"\n", args...)
	os.Exit(1)
}
`

type fakeCLIMCPCall struct {
	Tool      string         `json:"tool"`
	Arguments map[string]any `json:"arguments"`
}

type fakeCLIStep struct {
	Summary     string          `json:"summary"`
	MCPCall     *fakeCLIMCPCall `json:"mcp_call,omitempty"`
	EnteredFile string          `json:"entered_file,omitempty"`
	ReleaseFile string          `json:"release_file,omitempty"`
}

type fakeCLIScenario struct {
	Issues   map[string]string      `json:"issues"`
	Steps    map[string]fakeCLIStep `json:"steps"`
	TraceDir string                 `json:"trace_dir"`
}

type fakeCLITrace struct {
	CaseTag   string `json:"case_tag"`
	Stage     string `json:"stage"`
	Round     int    `json:"round"`
	Event     string `json:"event"`
	TimeNS    int64  `json:"time_ns"`
	Prompt    string `json:"prompt"`
	MCPURL    string `json:"mcp_url"`
	MCPTool   string `json:"mcp_tool"`
	MCPCalled bool   `json:"mcp_called"`
}

type relayDaemonE2EEnv struct {
	t            *testing.T
	userID       string
	userToken    string
	workspaceID  string
	daemonID     string
	runtimeID    string
	coderID      string
	reviewerID   string
	leadID       string
	scenarioPath string
	traceDir     string
	scenario     fakeCLIScenario
	cancelDaemon context.CancelFunc
	daemonDone   chan struct{}
	daemonErrMu  sync.Mutex
	daemonErr    error
}

// otherAgentPathEnvVars pins every built-in CLI other than claude to a
// nonexistent path so the daemon can never probe or execute user-installed CLIs.
var otherAgentPathEnvVars = []string{
	"MULTICA_CODEX_PATH",
	"MULTICA_OPENCODE_PATH",
	"MULTICA_CODEARTS_PATH",
	"MULTICA_DEVECO_PATH",
	"MULTICA_OPENCLAW_PATH",
	"MULTICA_HERMES_PATH",
	"MULTICA_PI_PATH",
	"MULTICA_CURSOR_PATH",
	"MULTICA_COPILOT_PATH",
	"MULTICA_KIMI_PATH",
	"MULTICA_REASONIX_PATH",
	"MULTICA_DSH_PATH",
	"MULTICA_KIRO_PATH",
	"MULTICA_CODEBUDDY_PATH",
	"MULTICA_ANTIGRAVITY_PATH",
	"MULTICA_MUSE_PATH",
	"MULTICA_DEVIN_PATH",
	"MULTICA_QODER_PATH",
	"MULTICA_QODERCLICN_PATH",
	"MULTICA_TRAECLI_PATH",
	"MULTICA_GROK_PATH",
	"MULTICA_QWEN_PATH",
	"MULTICA_AMP_PATH",
	"MULTICA_DROID_PATH",
	"MULTICA_QWENPAW_PATH",
	"MULTICA_DIM_PATH",
	"MULTICA_MCODE_PATH",
	"MULTICA_ZEROCLAW_PATH",
	"MULTICA_ZCODE_PATH",
	"MULTICA_OMP_PATH",
	"MULTICA_XDCODE_PATH",
}

func newRelayDaemonE2EEnv(t *testing.T) *relayDaemonE2EEnv {
	t.Helper()
	if testPool == nil || testServer == nil {
		t.Skip("database not available")
	}

	ctx := context.Background()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	tmpDir := t.TempDir()

	// Build the standalone fake Claude CLI inside t.TempDir().
	fakeSrc := filepath.Join(tmpDir, "fake_claude.go")
	if err := os.WriteFile(fakeSrc, []byte(fakeCLISource), 0o600); err != nil {
		t.Fatalf("write fake CLI source: %v", err)
	}
	fakeBinName := "claude"
	if runtime.GOOS == "windows" {
		fakeBinName = "claude.exe"
	}
	fakeCLI := filepath.Join(tmpDir, fakeBinName)
	buildCmd := exec.Command("go", "build", "-o", fakeCLI, fakeSrc)
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build fake CLI: %v\n%s", err, out)
	}

	missingCLI := filepath.Join(tmpDir, "nonexistent-cli")
	t.Setenv("MULTICA_CLAUDE_PATH", fakeCLI)
	for _, envVar := range otherAgentPathEnvVars {
		t.Setenv(envVar, missingCLI)
	}

	traceDir := filepath.Join(tmpDir, "trace")
	if err := os.MkdirAll(traceDir, 0o700); err != nil {
		t.Fatalf("mkdir trace dir: %v", err)
	}
	scenarioPath := filepath.Join(tmpDir, "scenario.json")
	env := &relayDaemonE2EEnv{
		t:            t,
		daemonID:     "daemon-relay-e2e-" + suffix,
		scenarioPath: scenarioPath,
		traceDir:     traceDir,
		scenario: fakeCLIScenario{
			Issues:   map[string]string{},
			Steps:    map[string]fakeCLIStep{},
			TraceDir: traceDir,
		},
		daemonDone: make(chan struct{}),
	}
	env.saveScenario()
	t.Setenv("RELAY_E2E_SCENARIO_FILE", scenarioPath)

	// Isolate the fixture in its own user and workspace so the live daemon only
	// ever sees tasks created by this test and cannot claim work from sibling
	// tests sharing testPool.
	email := "relay-e2e-" + suffix + "@multica.ai"
	if err := testPool.QueryRow(ctx, `
		INSERT INTO "user" (name, email)
		VALUES ($1, $2)
		RETURNING id::text
	`, "Relay E2E User "+suffix, email).Scan(&env.userID); err != nil {
		t.Fatalf("insert user: %v", err)
	}
	t.Cleanup(func() {
		cleanupCtx := context.Background()
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM personal_access_token WHERE user_id = $1`, env.userID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM "user" WHERE id = $1`, env.userID)
	})
	if err := testPool.QueryRow(ctx, `
		INSERT INTO workspace (name, slug, description)
		VALUES ($1, $2, $3)
		RETURNING id::text
	`, "Relay E2E "+suffix, "relay-e2e-"+suffix, "Isolated workspace for daemon relay E2E tests").Scan(&env.workspaceID); err != nil {
		t.Fatalf("insert workspace: %v", err)
	}
	// Register workspace cleanup before any later setup step can call t.Fatalf.
	// LIFO ordering ensures the daemon cleanup registered after cmd.Start()
	// stops the daemon before these rows are deleted.
	t.Cleanup(func() {
		cleanupCtx := context.Background()
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM inbox_item WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM task_context_receipt WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM issue_relay_submission WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM issue_relay_decision WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM issue_relay_run WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM issue_blocker WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM agent_task_queue WHERE issue_id IN (SELECT id FROM issue WHERE workspace_id = $1)`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM comment WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM issue WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM project_resource WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM project WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM agent WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM agent_runtime WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM member WHERE workspace_id = $1`, env.workspaceID)
		_, _ = testPool.Exec(cleanupCtx, `DELETE FROM workspace WHERE id = $1`, env.workspaceID)
	})
	if _, err := testPool.Exec(ctx, `
		INSERT INTO member (workspace_id, user_id, role)
		VALUES ($1, $2, 'owner')
	`, env.workspaceID, env.userID); err != nil {
		t.Fatalf("insert member: %v", err)
	}

	jwtToken, err := generateTestJWT(env.userID, email, "Relay E2E User "+suffix)
	if err != nil {
		t.Fatalf("generate user JWT: %v", err)
	}
	env.userToken = jwtToken

	daemonPAT := "mul_relay_e2e_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := testPool.Exec(ctx, `
		INSERT INTO personal_access_token (user_id, name, token_hash, token_prefix)
		VALUES ($1, $2, $3, $4)
	`, env.userID, "relay-e2e-"+suffix, auth.HashToken(daemonPAT), daemonPAT[:12]); err != nil {
		t.Fatalf("insert PAT: %v", err)
	}

	profilesHome := filepath.Join(tmpDir, "profiles")
	profileName := "relay-e2e-" + suffix
	t.Setenv(cli.TaskConfigRootEnv, "")
	t.Setenv(cli.DevProfilesHomeEnv, profilesHome)
	if err := cli.SaveCLIConfigForProfile(cli.CLIConfig{
		ServerURL:   testServer.URL,
		WorkspaceID: env.workspaceID,
		Token:       daemonPAT,
	}, profileName); err != nil {
		t.Fatalf("save CLI profile config: %v", err)
	}

	// Build the real multica CLI binary so the daemon executes with its full
	// production runtime including the isolated execenv helper subprocess.
	multicaBinName := "multica"
	if runtime.GOOS == "windows" {
		multicaBinName = "multica.exe"
	}
	multicaBin := filepath.Join(tmpDir, multicaBinName)
	multicaBuild := exec.Command("go", "build", "-o", multicaBin, "../multica")
	if out, err := multicaBuild.CombinedOutput(); err != nil {
		t.Fatalf("build multica binary: %v\n%s", err, out)
	}

	// Isolate HOME and strip all outer MULTICA_* variables so this test daemon
	// can start inside a daemon-managed coding run without inheriting outer
	// tokens, profiles, or CLI paths.
	fakeHome := filepath.Join(tmpDir, "home")
	if err := os.MkdirAll(fakeHome, 0o700); err != nil {
		t.Fatalf("mkdir fake home: %v", err)
	}
	var daemonEnv []string
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.HasPrefix(key, "MULTICA_") || key == "HOME" {
			continue
		}
		daemonEnv = append(daemonEnv, entry)
	}
	daemonEnv = append(daemonEnv,
		"HOME="+fakeHome,
		cli.DevProfilesHomeEnv+"="+profilesHome,
		"MULTICA_CLAUDE_PATH="+fakeCLI,
		"MULTICA_GC_ENABLED=false",
		"RELAY_E2E_SCENARIO_FILE="+scenarioPath,
	)
	for _, envVar := range otherAgentPathEnvVars {
		daemonEnv = append(daemonEnv, envVar+"="+missingCLI)
	}

	var logBuf syncBuffer
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	env.cancelDaemon = cancelDaemon
	t.Cleanup(cancelDaemon)
	cmd := exec.CommandContext(daemonCtx, multicaBin,
		"daemon", "start", "--foreground",
		"--profile", profileName,
		"--daemon-id", env.daemonID,
		"--device-name", "relay-e2e-device",
		"--runtime-name", "Relay E2E Claude",
		"--workspaces-root", filepath.Join(tmpDir, "workspaces"),
		"--poll-interval", "100ms",
		"--ws-claim-poll-interval", "250ms",
		"--heartbeat-interval", "2s",
		"--agent-timeout", "30s",
		"--max-concurrent-tasks", "4",
		"--no-auto-update",
		"--no-auto-reload",
	)
	cmd.Dir = tmpDir
	cmd.Stdout = &logBuf
	cmd.Stderr = &logBuf
	cmd.Env = daemonEnv
	if err := cmd.Start(); err != nil {
		t.Fatalf("start multica daemon: %v", err)
	}
	go func() {
		err := cmd.Wait()
		env.daemonErrMu.Lock()
		env.daemonErr = err
		env.daemonErrMu.Unlock()
		close(env.daemonDone)
	}()

	t.Cleanup(func() {
		if runtime.GOOS != "windows" && cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGTERM)
		}
		select {
		case <-env.daemonDone:
			cancelDaemon()
		case <-time.After(10 * time.Second):
			cancelDaemon()
			select {
			case <-env.daemonDone:
			case <-time.After(5 * time.Second):
				t.Errorf("daemon did not shut down within 15s; logs:\n%s", logBuf.String())
			}
		}
		if t.Failed() && logBuf.Len() > 0 {
			t.Logf("daemon logs:\n%s", logBuf.String())
		}
	})

	// Wait until the real daemon finishes auth preflight, registers its claude
	// runtime, and starts reporting online.
	deadline := time.Now().Add(20 * time.Second)
	for {
		var rtID string
		err := testPool.QueryRow(ctx, `
			SELECT id::text
			FROM agent_runtime
			WHERE workspace_id = $1 AND daemon_id = $2 AND provider = 'claude' AND status = 'online'
			LIMIT 1
		`, env.workspaceID, env.daemonID).Scan(&rtID)
		if err == nil && rtID != "" {
			env.runtimeID = rtID
			break
		}
		select {
		case <-env.daemonDone:
			env.daemonErrMu.Lock()
			runErr := env.daemonErr
			env.daemonErrMu.Unlock()
			t.Fatalf("daemon exited before registering runtime: %v\nlogs:\n%s", runErr, logBuf.String())
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for daemon runtime registration\nlogs:\n%s", logBuf.String())
		}
		time.Sleep(50 * time.Millisecond)
	}

	env.coderID = env.createAgent("Coder " + suffix)
	env.reviewerID = env.createAgent("Reviewer " + suffix)
	env.leadID = env.createAgent("Lead " + suffix)
	return env
}

func (e *relayDaemonE2EEnv) saveScenario() {
	e.t.Helper()
	data, err := json.MarshalIndent(e.scenario, "", "  ")
	if err != nil {
		e.t.Fatalf("marshal scenario: %v", err)
	}
	tmp := e.scenarioPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		e.t.Fatalf("write scenario tmp: %v", err)
	}
	if err := os.Rename(tmp, e.scenarioPath); err != nil {
		e.t.Fatalf("rename scenario: %v", err)
	}
}

func (e *relayDaemonE2EEnv) setStep(caseTag, stage string, round int, step fakeCLIStep) {
	e.t.Helper()
	e.scenario.Steps[fmt.Sprintf("%s:%s:%d", caseTag, stage, round)] = step
	e.saveScenario()
}

func (e *relayDaemonE2EEnv) createAgent(name string) string {
	e.t.Helper()
	var id string
	if err := testPool.QueryRow(context.Background(), `
		INSERT INTO agent (workspace_id, name, runtime_id, runtime_mode, visibility, owner_id, status)
		VALUES ($1, $2, $3, 'local', 'workspace', $4, 'idle')
		RETURNING id::text
	`, e.workspaceID, name, e.runtimeID, e.userID).Scan(&id); err != nil {
		e.t.Fatalf("insert agent %s: %v", name, err)
	}
	return id
}

func (e *relayDaemonE2EEnv) createProject(name string) string {
	e.t.Helper()
	var id string
	if err := testPool.QueryRow(context.Background(), `
		INSERT INTO project (workspace_id, title, status)
		VALUES ($1, $2, 'in_progress')
		RETURNING id::text
	`, e.workspaceID, name).Scan(&id); err != nil {
		e.t.Fatalf("insert project %s: %v", name, err)
	}
	return id
}

func (e *relayDaemonE2EEnv) attachInPlaceLocalDir(projectID, localPath, label string) {
	e.t.Helper()
	status, body := e.doJSON(http.MethodPost, "/api/projects/"+projectID+"/resources", map[string]any{
		"resource_type": "local_directory",
		"label":         label,
		"resource_ref": map[string]any{
			"local_path":     localPath,
			"daemon_id":      e.daemonID,
			"label":          label,
			"execution_mode": "in_place",
		},
	})
	if status != http.StatusOK && status != http.StatusCreated {
		e.t.Fatalf("attach local_directory: HTTP %d: %s", status, body)
	}
}

func (e *relayDaemonE2EEnv) createIssue(caseTag, title, projectID string) string {
	e.t.Helper()
	desc := fmt.Sprintf("Relay E2E issue marker E2E_CASE=%s", caseTag)
	fullTitle := fmt.Sprintf("%s [E2E_CASE=%s]", title, caseTag)
	var id string
	var proj any
	if projectID != "" {
		proj = projectID
	}
	if err := testPool.QueryRow(context.Background(), `
		WITH next_num AS (
			SELECT COALESCE(MAX(number), 0) + 1 AS num
			FROM issue
			WHERE workspace_id = $1
		)
		INSERT INTO issue (workspace_id, title, description, status, creator_type, creator_id, project_id, number)
		SELECT $1, $2, $3, 'in_progress', 'member', $4, $5, next_num.num
		FROM next_num
		RETURNING id::text
	`, e.workspaceID, fullTitle, desc, e.userID, proj).Scan(&id); err != nil {
		e.t.Fatalf("insert issue %s: %v", title, err)
	}
	e.scenario.Issues[id] = caseTag
	e.saveScenario()
	return id
}

func (e *relayDaemonE2EEnv) addBlocker(issueID, blockerIssueID string) {
	e.t.Helper()
	if _, err := testPool.Exec(context.Background(), `
		INSERT INTO issue_blocker (workspace_id, issue_id, blocker_issue_id, created_by_type, created_by_id)
		VALUES ($1, $2, $3, 'member', $4)
		ON CONFLICT DO NOTHING
	`, e.workspaceID, issueID, blockerIssueID, e.userID); err != nil {
		e.t.Fatalf("insert blocker: %v", err)
	}
}

type relayAPIResponse struct {
	Run       handler.RelayRunResponse        `json:"run"`
	Decisions []handler.RelayDecisionResponse `json:"decisions"`
}

func (e *relayDaemonE2EEnv) startRelay(issueID string, withLead, waitForBlockers bool) relayAPIResponse {
	e.t.Helper()
	payload := map[string]any{
		"coder_agent_id":    e.coderID,
		"reviewer_agent_id": e.reviewerID,
		"focused_test_cmd":  "go test ./focused",
		"full_test_cmd":     "go test ./full",
		"wait_for_blockers": waitForBlockers,
	}
	if withLead {
		payload["lead_agent_id"] = e.leadID
	}
	status, body := e.doJSON(http.MethodPost, "/api/issues/"+issueID+"/relay", payload)
	if status != http.StatusOK {
		e.t.Fatalf("start relay for %s: HTTP %d: %s", issueID, status, body)
	}
	var out relayAPIResponse
	if err := json.Unmarshal(body, &out); err != nil {
		e.t.Fatalf("decode start relay: %v (%s)", err, body)
	}
	return out
}

func (e *relayDaemonE2EEnv) getRelay(issueID string) relayAPIResponse {
	e.t.Helper()
	status, body := e.doJSON(http.MethodGet, "/api/issues/"+issueID+"/relay", nil)
	if status != http.StatusOK {
		e.t.Fatalf("get relay for %s: HTTP %d: %s", issueID, status, body)
	}
	var out relayAPIResponse
	if err := json.Unmarshal(body, &out); err != nil {
		e.t.Fatalf("decode get relay: %v (%s)", err, body)
	}
	return out
}

func (e *relayDaemonE2EEnv) resolveDecision(issueID, decisionID, option, note string) relayAPIResponse {
	e.t.Helper()
	status, body := e.doJSON(http.MethodPost, "/api/issues/"+issueID+"/relay/decisions/"+decisionID+"/resolve", map[string]any{
		"chosen_option":   option,
		"resolution_note": note,
	})
	if status != http.StatusOK {
		e.t.Fatalf("resolve decision %s: HTTP %d: %s", decisionID, status, body)
	}
	var out relayAPIResponse
	if err := json.Unmarshal(body, &out); err != nil {
		e.t.Fatalf("decode resolve decision: %v (%s)", err, body)
	}
	return out
}

func (e *relayDaemonE2EEnv) waitForRelay(issueID string, timeout time.Duration, pred func(relayAPIResponse) bool) relayAPIResponse {
	e.t.Helper()
	deadline := time.Now().Add(timeout)
	var last relayAPIResponse
	for {
		last = e.getRelay(issueID)
		if pred(last) {
			return last
		}
		if last.Run.Stage == issuerelay.StageFailed {
			e.t.Fatalf("relay %s unexpectedly failed: blocked_reason=%v last_summary=%v tasks=%s",
				issueID, strVal(last.Run.BlockedReason), strVal(last.Run.LastSummary), e.debugTasks(issueID))
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("timed out waiting for relay %s; last stage=%s round=%d blocked_reason=%v last_summary=%v tasks=%s",
				issueID, last.Run.Stage, last.Run.Round, strVal(last.Run.BlockedReason), strVal(last.Run.LastSummary), e.debugTasks(issueID))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (e *relayDaemonE2EEnv) waitForTaskStatus(issueID, wantStatus string, timeout time.Duration) (taskID string, waitReason string) {
	e.t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		var id, reason string
		err := testPool.QueryRow(context.Background(), `
			SELECT id::text, COALESCE(wait_reason, '')
			FROM agent_task_queue
			WHERE issue_id = $1 AND status = $2
			ORDER BY created_at DESC
			LIMIT 1
		`, issueID, wantStatus).Scan(&id, &reason)
		if err == nil && id != "" {
			return id, reason
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("timed out waiting for task on issue %s to reach %s; tasks=%s", issueID, wantStatus, e.debugTasks(issueID))
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func (e *relayDaemonE2EEnv) debugTasks(issueID string) string {
	rows, err := testPool.Query(context.Background(), `
		SELECT id::text, status, COALESCE(wait_reason, ''), COALESCE(error, '')
		FROM agent_task_queue
		WHERE issue_id = $1
		ORDER BY created_at, id
	`, issueID)
	if err != nil {
		return fmt.Sprintf("<query err: %v>", err)
	}
	defer rows.Close()
	var parts []string
	for rows.Next() {
		var id, status, wait, errMsg string
		if err := rows.Scan(&id, &status, &wait, &errMsg); err == nil {
			parts = append(parts, fmt.Sprintf("{id=%s status=%s wait=%q err=%q}", id[:8], status, wait, errMsg))
		}
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *syncBuffer) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Len()
}

func (e *relayDaemonE2EEnv) readTraces(caseTag string) []fakeCLITrace {
	e.t.Helper()
	entries, err := os.ReadDir(e.traceDir)
	if err != nil {
		e.t.Fatalf("read trace dir: %v", err)
	}
	var names []string
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	var out []fakeCLITrace
	for _, name := range names {
		raw, err := os.ReadFile(filepath.Join(e.traceDir, name))
		if err != nil {
			e.t.Fatalf("read trace %s: %v", name, err)
		}
		var tr fakeCLITrace
		if err := json.Unmarshal(raw, &tr); err != nil {
			e.t.Fatalf("decode trace %s: %v", name, err)
		}
		if tr.CaseTag == caseTag {
			out = append(out, tr)
		}
	}
	return out
}

func (e *relayDaemonE2EEnv) findTrace(caseTag, stage string, round int, event string) (fakeCLITrace, bool) {
	e.t.Helper()
	for _, tr := range e.readTraces(caseTag) {
		if tr.Stage == stage && tr.Round == round && tr.Event == event {
			return tr, true
		}
	}
	return fakeCLITrace{}, false
}

func (e *relayDaemonE2EEnv) doJSON(method, path string, body any) (int, []byte) {
	e.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal request %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, testServer.URL+path, reader)
	if err != nil {
		e.t.Fatalf("new request %s %s: %v", method, path, err)
	}
	req.Header.Set("Authorization", "Bearer "+e.userToken)
	req.Header.Set("X-Workspace-ID", e.workspaceID)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("request %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		e.t.Fatalf("read response %s %s: %v", method, path, err)
	}
	return resp.StatusCode, out
}

func strVal(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func waitForFile(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if _, err := os.Stat(path); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for file %s", path)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func TestRelayDaemonE2E(t *testing.T) {
	env := newRelayDaemonE2EEnv(t)

	t.Run("A_HappyPathAndDependencyUnlock", func(t *testing.T) {
		env.setStep("A1", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary: "implemented issue A",
		})
		env.setStep("A1", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "review approved",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictApprove,
					"summary": "LGTM",
				},
			},
		})
		env.setStep("A1", issuerelay.StageFullTesting, 1, fakeCLIStep{
			Summary: "full tests green",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "all focused and full checks passed",
					"commit_sha":   "1111111aaaaaaa",
					"branch":       "selfdev/e2e-a1",
					"diff_stat":    "1 file changed, 10 insertions(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		env.setStep("B1", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary: "implemented dependent issue B",
		})
		env.setStep("B1", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "review B approved",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictApprove,
					"summary": "B LGTM",
				},
			},
		})
		env.setStep("B1", issuerelay.StageFullTesting, 1, fakeCLIStep{
			Summary: "full test B green",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "B passed",
					"commit_sha":   "2222222bbbbbbb",
					"branch":       "selfdev/e2e-b1",
					"diff_stat":    "1 file changed, 5 insertions(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		issueA := env.createIssue("A1", "Happy path prerequisite", "")
		issueB := env.createIssue("B1", "Dependent relay", "")
		env.addBlocker(issueB, issueA)

		// Queue issue B before starting A so we observe real queued_dependency
		// waking up only after A's daemon-driven approval.
		startedB := env.startRelay(issueB, false, true)
		if startedB.Run.Stage != issuerelay.StageQueuedDependency {
			t.Fatalf("issue B initial stage = %q, want queued_dependency", startedB.Run.Stage)
		}
		if startedB.Run.ActiveTaskID != nil {
			t.Fatalf("issue B queued relay unexpectedly dispatched task %s", *startedB.Run.ActiveTaskID)
		}

		env.startRelay(issueA, false, false)

		gotA := env.waitForRelay(issueA, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})
		if gotA.Run.Round != 1 {
			t.Fatalf("issue A approved at round %d, want 1", gotA.Run.Round)
		}
		if gotA.Run.Delivery == nil || gotA.Run.Delivery.CommitSHA != "1111111aaaaaaa" || gotA.Run.Delivery.Branch != "selfdev/e2e-a1" {
			t.Fatalf("issue A delivery card = %+v, want commit_sha=1111111aaaaaaa branch=selfdev/e2e-a1", gotA.Run.Delivery)
		}

		gotB := env.waitForRelay(issueB, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})
		if gotB.Run.Round != 1 {
			t.Fatalf("issue B approved at round %d, want 1", gotB.Run.Round)
		}
		if revTrace, ok := env.findTrace("A1", issuerelay.StageReviewing, 1, "end"); !ok || !revTrace.MCPCalled || revTrace.MCPTool != issuerelay.ToolSubmitReview {
			t.Fatalf("issue A reviewing did not invoke %s via loopback MCP: %+v", issuerelay.ToolSubmitReview, revTrace)
		}
		if codeB, ok := env.findTrace("B1", issuerelay.StageCoding, 1, "start"); !ok || !strings.Contains(codeB.Prompt, "prerequisites this relay waited on are complete") {
			t.Fatalf("issue B coder prompt missing prerequisite context: ok=%v", ok)
		}
	})

	t.Run("B_ReviseAReworkLoop", func(t *testing.T) {
		env.setStep("R2", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary: "initial implementation",
		})
		env.setStep("R2", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "please add nil guard",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictRevise,
					"summary": "missing nil check",
					"items": []map[string]any{
						{"category": issuerelay.CategoryA, "text": "add nil check before dereference"},
					},
				},
			},
		})
		env.setStep("R2", issuerelay.StageCoding, 2, fakeCLIStep{
			Summary: "added nil guard",
		})
		env.setStep("R2", issuerelay.StageReviewing, 2, fakeCLIStep{
			Summary: "rework approved",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictApprove,
					"summary": "nil check verified",
				},
			},
		})
		env.setStep("R2", issuerelay.StageFullTesting, 2, fakeCLIStep{
			Summary: "full test passed after rework",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "passed on round 2",
					"commit_sha":   "3333333ccccccc",
					"branch":       "selfdev/e2e-r2",
					"diff_stat":    "1 file changed, 3 insertions(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		issueID := env.createIssue("R2", "Revise A rework loop", "")
		env.startRelay(issueID, false, false)

		got := env.waitForRelay(issueID, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})
		if got.Run.Round != 2 {
			t.Fatalf("issue R2 approved at round %d, want 2", got.Run.Round)
		}
		round2Code, ok := env.findTrace("R2", issuerelay.StageCoding, 2, "start")
		if !ok || !strings.Contains(round2Code.Prompt, "add nil check before dereference") {
			t.Fatalf("round 2 coder prompt missing [A] finding: ok=%v", ok)
		}

		// The rework must return to the original coder agent, not spawn another.
		var coderTasks, reviewerTasks int
		rows, err := testPool.Query(context.Background(), `
			SELECT agent_id::text
			FROM agent_task_queue
			WHERE issue_id = $1
		`, issueID)
		if err != nil {
			t.Fatalf("query tasks: %v", err)
		}
		defer rows.Close()
		for rows.Next() {
			var agentID string
			if err := rows.Scan(&agentID); err != nil {
				t.Fatalf("scan task: %v", err)
			}
			switch agentID {
			case env.coderID:
				coderTasks++
			case env.reviewerID:
				reviewerTasks++
			default:
				t.Fatalf("unexpected task agent %s (want coder %s or reviewer %s)", agentID, env.coderID, env.reviewerID)
			}
		}
		if coderTasks != 3 || reviewerTasks != 2 {
			t.Fatalf("task counts: coder=%d (want 3: 2 coding + 1 full_testing), reviewer=%d (want 2)", coderTasks, reviewerTasks)
		}
	})

	t.Run("C_B1LeadAndB2HumanRedline", func(t *testing.T) {
		env.setStep("C1", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary: "initial C implementation",
		})
		env.setStep("C1", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "needs B1 decision",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictRevise,
					"summary": "choose storage format",
					"items": []map[string]any{
						{
							"category":    issuerelay.CategoryB1,
							"title":       "storage format",
							"text":        "pick JSON or TOML for config",
							"options":     map[string]string{"a": "JSON", "b": "TOML"},
							"recommended": "A",
						},
					},
				},
			},
		})
		env.setStep("C1", issuerelay.StageB1Pending, 1, fakeCLIStep{
			Summary: "lead selected A",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitLeadDecision,
				Arguments: map[string]any{
					"decision":  "A",
					"rationale": "spec prefers JSON",
				},
			},
		})
		env.setStep("C1", issuerelay.StageCoding, 2, fakeCLIStep{
			Summary: "applied JSON config",
		})
		env.setStep("C1", issuerelay.StageReviewing, 2, fakeCLIStep{
			Summary: "API contract change requires human",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictBlocked,
					"summary": "public API redline",
					"items": []map[string]any{
						{
							"category":    issuerelay.CategoryB2,
							"title":       "public API contract",
							"text":        "breaking change needs human approval",
							"options":     map[string]string{"a": "keep v1", "b": "break v2"},
							"recommended": "A",
						},
					},
				},
			},
		})
		env.setStep("C1", issuerelay.StageCoding, 3, fakeCLIStep{
			Summary: "kept v1 contract",
		})
		env.setStep("C1", issuerelay.StageReviewing, 3, fakeCLIStep{
			Summary: "approved after B2",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitReview,
				Arguments: map[string]any{
					"verdict": issuerelay.VerdictApprove,
					"summary": "looks good now",
				},
			},
		})
		env.setStep("C1", issuerelay.StageFullTesting, 3, fakeCLIStep{
			Summary: "full test passed for C",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "C passed",
					"commit_sha":   "4444444ddddddd",
					"branch":       "selfdev/e2e-c1",
					"diff_stat":    "2 files changed, 20 insertions(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		issueID := env.createIssue("C1", "B1 lead and B2 human redline", "")
		env.startRelay(issueID, true, false)

		blocked := env.waitForRelay(issueID, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageB2Blocked
		})

		var b1Decision, b2Decision *handler.RelayDecisionResponse
		for i := range blocked.Decisions {
			d := &blocked.Decisions[i]
			switch d.Category {
			case issuerelay.DecisionB1:
				b1Decision = d
			case issuerelay.DecisionB2:
				b2Decision = d
			}
		}
		if b1Decision == nil || b1Decision.Status != issuerelay.StatusResolved || strVal(b1Decision.DecisionSource) != issuerelay.SourceLeadAgent || strVal(b1Decision.ChosenOption) != "A" {
			t.Fatalf("unexpected B1 decision state: %+v", b1Decision)
		}
		if b2Decision == nil || b2Decision.Status != issuerelay.StatusPending {
			t.Fatalf("unexpected B2 decision state: %+v", b2Decision)
		}

		// Verify the lead B1 decision actually ran through the lead agent and MCP.
		if leadTrace, ok := env.findTrace("C1", issuerelay.StageB1Pending, 1, "end"); !ok || !leadTrace.MCPCalled || leadTrace.MCPTool != issuerelay.ToolSubmitLeadDecision {
			t.Fatalf("B1 decision did not invoke %s via loopback MCP: %+v", issuerelay.ToolSubmitLeadDecision, leadTrace)
		}
		var leadInboxCount int
		if err := testPool.QueryRow(context.Background(), `
			SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND issue_id = $2 AND type = 'relay_b2_blocked'
		`, env.workspaceID, issueID).Scan(&leadInboxCount); err != nil {
			t.Fatalf("query inbox_item: %v", err)
		}
		if leadInboxCount == 0 {
			t.Fatal("expected relay_b2_blocked inbox notification for this issue")
		}

		env.resolveDecision(issueID, b2Decision.ID, "A", "keep backwards compatibility")

		approved := env.waitForRelay(issueID, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})
		if approved.Run.Round != 3 {
			t.Fatalf("issue C1 approved at round %d, want 3", approved.Run.Round)
		}
		var resolvedB2 *handler.RelayDecisionResponse
		for i := range approved.Decisions {
			if approved.Decisions[i].ID == b2Decision.ID {
				resolvedB2 = &approved.Decisions[i]
			}
		}
		if resolvedB2 == nil || resolvedB2.Status != issuerelay.StatusResolved || strVal(resolvedB2.DecisionSource) != issuerelay.SourceHuman {
			t.Fatalf("resolved B2 decision = %+v, want resolved by human", resolvedB2)
		}
		round3Code, ok := env.findTrace("C1", issuerelay.StageCoding, 3, "start")
		if !ok || !strings.Contains(round3Code.Prompt, "keep backwards compatibility") {
			t.Fatalf("round 3 coder prompt missing human resolution note: ok=%v", ok)
		}
	})

	t.Run("D_LocalDirectoryInPlaceLock", func(t *testing.T) {
		sharedDir := filepath.Join(t.TempDir(), "shared-repo")
		if err := os.MkdirAll(sharedDir, 0o755); err != nil {
			t.Fatalf("mkdir shared repo: %v", err)
		}
		projectID := env.createProject("Shared Local Dir Project")
		env.attachInPlaceLocalDir(projectID, sharedDir, "shared-e2e-repo")

		barrierDir := t.TempDir()
		d1Entered := filepath.Join(barrierDir, "d1.entered")
		d1Release := filepath.Join(barrierDir, "d1.release")

		env.setStep("D1", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary:     "D1 coding complete",
			EnteredFile: d1Entered,
			ReleaseFile: d1Release,
		})
		env.setStep("D1", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "D1 review approved",
			MCPCall: &fakeCLIMCPCall{
				Tool:      issuerelay.ToolSubmitReview,
				Arguments: map[string]any{"verdict": issuerelay.VerdictApprove, "summary": "D1 LGTM"},
			},
		})
		env.setStep("D1", issuerelay.StageFullTesting, 1, fakeCLIStep{
			Summary: "D1 full test passed",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "D1 passed",
					"commit_sha":   "5555555eeeeeee",
					"branch":       "selfdev/e2e-d1",
					"diff_stat":    "1 file changed, 1 insertion(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		env.setStep("D2", issuerelay.StageCoding, 1, fakeCLIStep{
			Summary: "D2 coding complete",
		})
		env.setStep("D2", issuerelay.StageReviewing, 1, fakeCLIStep{
			Summary: "D2 review approved",
			MCPCall: &fakeCLIMCPCall{
				Tool:      issuerelay.ToolSubmitReview,
				Arguments: map[string]any{"verdict": issuerelay.VerdictApprove, "summary": "D2 LGTM"},
			},
		})
		env.setStep("D2", issuerelay.StageFullTesting, 1, fakeCLIStep{
			Summary: "D2 full test passed",
			MCPCall: &fakeCLIMCPCall{
				Tool: issuerelay.ToolSubmitFullTest,
				Arguments: map[string]any{
					"status":       issuerelay.FullTestPass,
					"summary":      "D2 passed",
					"commit_sha":   "6666666fffffff",
					"branch":       "selfdev/e2e-d2",
					"diff_stat":    "1 file changed, 2 insertions(+)",
					"dirty_files":  []string{},
					"test_summary": "go test ./full PASS",
				},
			},
		})

		issueD1 := env.createIssue("D1", "Local dir lock holder", projectID)
		issueD2 := env.createIssue("D2", "Local dir lock waiter", projectID)

		env.startRelay(issueD1, false, false)
		waitForFile(t, d1Entered, 20*time.Second)

		env.startRelay(issueD2, false, false)
		waitTaskID, waitReason := env.waitForTaskStatus(issueD2, "waiting_local_directory", 20*time.Second)
		if !strings.Contains(waitReason, "shared-e2e-repo") {
			t.Fatalf("waiting task %s wait_reason = %q, want directory label shared-e2e-repo", waitTaskID, waitReason)
		}
		if d2Start, started := env.findTrace("D2", issuerelay.StageCoding, 1, "start"); started {
			t.Fatalf("D2 coding started while D1 still held the in_place directory lock: %+v", d2Start)
		}

		if err := os.WriteFile(d1Release, []byte("go\n"), 0o600); err != nil {
			t.Fatalf("write release barrier: %v", err)
		}

		env.waitForRelay(issueD1, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})
		env.waitForRelay(issueD2, 30*time.Second, func(r relayAPIResponse) bool {
			return r.Run.Stage == issuerelay.StageApproved
		})

		d1End, ok1 := env.findTrace("D1", issuerelay.StageCoding, 1, "end")
		d2Start, ok2 := env.findTrace("D2", issuerelay.StageCoding, 1, "start")
		if !ok1 || !ok2 {
			t.Fatalf("missing lock ordering traces: d1End=%v d2Start=%v", ok1, ok2)
		}
		if d2Start.TimeNS < d1End.TimeNS {
			t.Fatalf("D2 coding started (%d) before D1 coding finished (%d)", d2Start.TimeNS, d1End.TimeNS)
		}
	})
}

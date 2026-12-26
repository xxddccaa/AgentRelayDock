//go:build unix

package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const fakeXdcodeAppServerScript = `#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$1" in
--version)
  printf '%s\n' 'xdcode 1.0.0'
  exit 0
  ;;
models)
  [ "$2" = list ] && [ "$3" = --json ] || exit 2
  if [ -f "$dir/models-fail-always" ]; then
    exit 1
  fi
  if [ -f "$dir/models-fail-once" ]; then
    rm -f "$dir/models-fail-once"
    exit 1
  fi
  cat "$dir/catalog.json"
  exit 0
  ;;
app-server)
  ;;
*)
  exit 2
  ;;
esac

IFS= read -r line || exit 1
printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
IFS= read -r line || exit 1
IFS= read -r line || exit 1
printf '%s\n' "$line" >> "$dir/app-server.log"
case "$line" in
  *'"method":"thread/resume"'*)
    thread_id=$(printf '%s' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')
    [ -n "$thread_id" ] || exit 3
    printf '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"%s"}}}\n' "$thread_id"
    ;;
  *'"method":"thread/start"'*)
    thread_id=$(cat "$dir/next-session-id")
    [ -n "$thread_id" ] || exit 4
    printf '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"%s"}}}\n' "$thread_id"
    ;;
  *)
    exit 5
    ;;
esac
mkdir -p "$CODEX_HOME/sessions/2026/12/26"
printf '{}\n' > "$CODEX_HOME/sessions/2026/12/26/rollout-2026-12-26T00-00-00-$thread_id.jsonl"
IFS= read -r line || exit 6
printf '%s\n' "$line" >> "$dir/app-server.log"
case "$line" in
  *'"method":"thread/settings/update"'*)
    printf '%s\n' '{"jsonrpc":"2.0","id":3,"result":{}}'
    IFS= read -r line || exit 7
    printf '%s\n' "$line" >> "$dir/app-server.log"
    turn_id=4
    ;;
  *)
    turn_id=3
    ;;
esac
case "$line" in
  *'"method":"turn/start"'*) ;;
  *) exit 9 ;;
esac
printf '{"jsonrpc":"2.0","id":%s,"result":{"turn":{"id":"turn-1"}}}\n' "$turn_id"
printf '{"jsonrpc":"2.0","method":"turn/started","params":{"threadId":"%s","turn":{"id":"turn-1"}}}\n' "$thread_id"
printf '{"jsonrpc":"2.0","method":"item/completed","params":{"threadId":"%s","turnId":"turn-1","item":{"type":"agentMessage","id":"msg-1","text":"done"}}}\n' "$thread_id"
printf '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"%s","turn":{"id":"turn-1","status":"completed"}}}\n' "$thread_id"
while IFS= read -r line; do :; done
exit 0
`

const fakeOpenclawScript = `#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$1" in
--version)
  printf '%s\n' 'openclaw 2026.6.8'
  exit 0
  ;;
config)
  case "$2" in
  validate)
    printf '{"valid":true,"path":"%s/openclaw.json"}\n' "$dir"
    exit 0
    ;;
  get)
    printf '%s\n' 'null'
    exit 0
    ;;
  esac
  exit 2
  ;;
agents)
  if [ "$2" = "list" ]; then
    printf '%s\n' '[]'
    exit 0
  fi
  exit 2
  ;;
agent)
  sid=""
  model=""
  notice=no
  prev=""
  for a in "$@"; do
    case "$prev" in
      --session-id) sid="$a" ;;
      --model) model="$a" ;;
    esac
    case "$a" in
      *"Session Continuity Notice"*) notice=yes ;;
    esac
    prev="$a"
  done
  printf 'session=%s\nmodel=%s\nnotice=%s\n' "$sid" "$model" "$notice" >> "$dir/agent-calls.log"
  printf '{"payloads":[{"text":"done"}],"meta":{"durationMs":1,"agentMeta":{"sessionId":"%s","model":"%s"}}}\n' "$sid" "$model"
  exit 0
  ;;
esac
exit 1
`

func newModelBindingTestDaemon(t *testing.T, provider, bin string) *Daemon {
	t.Helper()
	redirectTestHome(t, t.TempDir())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"running"}`))
	}))
	t.Cleanup(srv.Close)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	d := &Daemon{
		client: NewClient(srv.URL), logger: logger,
		workspaces:     make(map[string]*workspaceState),
		runtimeIndex:   map[string]Runtime{"rt-" + provider: {ID: "rt-" + provider, Provider: provider}},
		activeEnvRoots: make(map[string]int),
		activeStores:   make(map[string]int),
		deletingStores: make(map[string]bool),
		agentVersions:  make(map[string]string),
		localPathLocks: NewLocalPathLocker(),
		cfg: Config{
			WorkspacesRoot: t.TempDir(), AgentTimeout: 10 * time.Second,
			ServerBaseURL: srv.URL,
			Agents:        map[string]AgentEntry{provider: {Path: bin}},
		},
	}
	d.activeStoresCond = sync.NewCond(&d.activeStoresMu)
	d.setAgentVersion(provider, "1.0.0")
	return d
}

func writeXdcodeCatalog(t *testing.T, path, provider, model string) {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"models": []map[string]string{{"id": "shared-id", "name": "Shared", "provider": provider, "model": model}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func writeTestTextFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func removeTestFile(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func readTestTextFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(data)
}

func readAgentCallFields(t *testing.T, path string) map[string]string {
	t.Helper()
	fields := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(readTestTextFile(t, path)), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok {
			fields[key] = value
		}
	}
	return fields
}

type xdcodeResumeFixture struct {
	daemon          *Daemon
	catalogPath     string
	nextSessionPath string
	logPath         string
	seedTask        Task
	seedResult      TaskResult
	logger          *slog.Logger
}

func newXdcodeResumeFixture(t *testing.T) *xdcodeResumeFixture {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "xdcode")
	writeTestExecutable(t, bin, []byte(fakeXdcodeAppServerScript))
	f := &xdcodeResumeFixture{
		daemon:          newModelBindingTestDaemon(t, "xdcode", bin),
		catalogPath:     filepath.Join(dir, "catalog.json"),
		nextSessionPath: filepath.Join(dir, "next-session-id"),
		logPath:         filepath.Join(dir, "app-server.log"),
		logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	writeXdcodeCatalog(t, f.catalogPath, "provider-a", "model-a")
	writeTestTextFile(t, f.nextSessionPath, "thread-seed")
	f.seedTask = Task{
		ID: "task-xdcode-seed", WorkspaceID: "ws-xdcode", RuntimeID: "rt-xdcode",
		IssueID: "issue-xdcode", AgentID: "agent-xdcode", AuthToken: "mat_xdcode_test",
		Agent: &AgentData{ID: "agent-xdcode", Name: "xdcode-agent", Model: "shared-id"},
	}
	seed, err := f.daemon.runTask(context.Background(), f.seedTask, "xdcode", 0, f.logger)
	if err != nil {
		t.Fatalf("seed runTask: %v", err)
	}
	if seed.Status != "completed" || seed.SessionID != "thread-seed" || seed.RetiredSessionID != "" || seed.WorkDir == "" {
		t.Fatalf("seed result = %+v, want completed thread-seed", seed)
	}
	f.seedResult = seed
	fingerprint, ok, err := f.daemon.sessionModelFingerprints.lookup(f.daemon.cfg.WorkspacesRoot, "xdcode", "thread-seed")
	if err != nil || !ok || fingerprint.Provider != "xdcode" || fingerprint.ResolvedModel != "provider-a/model-a" {
		t.Fatalf("seed fingerprint = (%+v, %v, %v), want xdcode/provider-a/model-a", fingerprint, ok, err)
	}
	seedLog := readTestTextFile(t, f.logPath)
	if !strings.Contains(seedLog, `"method":"thread/start"`) || strings.Contains(seedLog, `"method":"thread/resume"`) {
		t.Fatalf("seed launch did not start a fresh thread: %s", seedLog)
	}
	if _, ok := shouldReusePriorWorkdir(f.followUpTask("check-reuse"), nil, f.daemon.cfg.WorkspacesRoot); !ok {
		t.Fatal("seed workdir is not reusable for follow-up")
	}
	return f
}

func (f *xdcodeResumeFixture) followUpTask(id string) Task {
	task := f.seedTask
	task.ID = id
	task.PriorSessionID = f.seedResult.SessionID
	task.PriorWorkDir = f.seedResult.WorkDir
	task.Agent = &AgentData{ID: "agent-xdcode", Name: "xdcode-agent", Model: "shared-id"}
	return task
}

func TestRunTaskXdcodeModelBindingResumeGate(t *testing.T) {
	t.Run("same binding resumes normally", func(t *testing.T) {
		f := newXdcodeResumeFixture(t)
		removeTestFile(t, f.logPath)
		result, err := f.daemon.runTask(context.Background(), f.followUpTask("task-xdcode-same"), "xdcode", 0, f.logger)
		if err != nil {
			t.Fatalf("follow-up runTask: %v", err)
		}
		if result.Status != "completed" || result.SessionID != "thread-seed" || result.RetiredSessionID != "" {
			t.Fatalf("same binding result = %+v, want resumed thread-seed", result)
		}
		logs := readTestTextFile(t, f.logPath)
		if !strings.Contains(logs, `"method":"thread/resume"`) || !strings.Contains(logs, `"threadId":"thread-seed"`) {
			t.Fatalf("same binding did not resume the prior thread: %s", logs)
		}
		if strings.Contains(logs, `"method":"thread/start"`) {
			t.Fatalf("same binding started a fresh thread: %s", logs)
		}
		if strings.Contains(logs, "Session Continuity Notice") {
			t.Fatalf("same binding reported lost continuity: %s", logs)
		}
	})

	t.Run("changed xdcode mapping retires session", func(t *testing.T) {
		f := newXdcodeResumeFixture(t)
		writeXdcodeCatalog(t, f.catalogPath, "provider-b", "model-b")
		writeTestTextFile(t, f.nextSessionPath, "thread-fresh")
		removeTestFile(t, f.logPath)
		result, err := f.daemon.runTask(context.Background(), f.followUpTask("task-xdcode-changed"), "xdcode", 0, f.logger)
		if err != nil {
			t.Fatalf("changed mapping runTask: %v", err)
		}
		if result.Status != "completed" || result.SessionID != "thread-fresh" || result.RetiredSessionID != "thread-seed" {
			t.Fatalf("changed mapping result = %+v, want fresh thread-fresh retiring thread-seed", result)
		}
		logs := readTestTextFile(t, f.logPath)
		if !strings.Contains(logs, `"method":"thread/start"`) {
			t.Fatalf("changed mapping did not start a fresh thread: %s", logs)
		}
		if strings.Contains(logs, `"method":"thread/resume"`) || strings.Contains(logs, `"threadId":"thread-seed"`) {
			t.Fatalf("changed mapping sent the retired session: %s", logs)
		}
		if !strings.Contains(logs, "Session Continuity Notice") {
			t.Fatalf("changed mapping did not disclose lost continuity: %s", logs)
		}
		fingerprint, ok, err := f.daemon.sessionModelFingerprints.lookup(f.daemon.cfg.WorkspacesRoot, "xdcode", "thread-fresh")
		if err != nil || !ok || fingerprint.ResolvedModel != "provider-b/model-b" {
			t.Fatalf("fresh fingerprint = (%+v, %v, %v), want provider-b/model-b", fingerprint, ok, err)
		}
	})

	t.Run("legacy session without fingerprint resumes and backfills", func(t *testing.T) {
		f := newXdcodeResumeFixture(t)
		fingerprintPath := filepath.Join(f.daemon.cfg.WorkspacesRoot, sessionModelFingerprintFilename)
		removeTestFile(t, fingerprintPath)
		removeTestFile(t, f.logPath)
		result, err := f.daemon.runTask(context.Background(), f.followUpTask("task-xdcode-legacy"), "xdcode", 0, f.logger)
		if err != nil {
			t.Fatalf("legacy runTask: %v", err)
		}
		if result.Status != "completed" || result.SessionID != "thread-seed" || result.RetiredSessionID != "" {
			t.Fatalf("legacy result = %+v, want resumed thread-seed without retirement", result)
		}
		logs := readTestTextFile(t, f.logPath)
		if !strings.Contains(logs, `"method":"thread/resume"`) || !strings.Contains(logs, `"threadId":"thread-seed"`) {
			t.Fatalf("legacy session did not resume the prior thread: %s", logs)
		}
		fingerprint, ok, err := f.daemon.sessionModelFingerprints.lookup(f.daemon.cfg.WorkspacesRoot, "xdcode", "thread-seed")
		if err != nil || !ok || fingerprint.ResolvedModel != "provider-a/model-a" {
			t.Fatalf("legacy resume did not backfill fingerprint: (%+v, %v, %v)", fingerprint, ok, err)
		}
	})
}

func TestRunTaskOpenclawModelOverrideResumeGate(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "openclaw")
	writeTestExecutable(t, bin, []byte(fakeOpenclawScript))
	writeTestTextFile(t, filepath.Join(dir, "openclaw.json"), "{}\n")
	logPath := filepath.Join(dir, "agent-calls.log")
	d := newModelBindingTestDaemon(t, "openclaw", bin)
	d.setAgentVersion("openclaw", "2026.6.8")
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	seedTask := Task{
		ID: "task-openclaw-seed", WorkspaceID: "ws-openclaw", RuntimeID: "rt-openclaw",
		IssueID: "issue-openclaw", AgentID: "agent-openclaw", AuthToken: "mat_openclaw_test",
		ModelOverride: "model-a",
		Agent:         &AgentData{ID: "agent-openclaw", Name: "openclaw-agent", Model: "main"},
	}
	seed, err := d.runTask(context.Background(), seedTask, "openclaw", 0, logger)
	if err != nil {
		t.Fatalf("seed openclaw runTask: %v", err)
	}
	if seed.Status != "completed" || seed.SessionID == "" || seed.RetiredSessionID != "" || seed.WorkDir == "" {
		t.Fatalf("seed openclaw result = %+v", seed)
	}
	fields := readAgentCallFields(t, logPath)
	if fields["session"] != seed.SessionID || fields["model"] != "model-a" || fields["notice"] != "no" {
		t.Fatalf("seed openclaw call = %v, want session=%s model=model-a notice=no", fields, seed.SessionID)
	}
	fingerprint, ok, err := d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, "openclaw", seed.SessionID)
	if err != nil || !ok || fingerprint.OpenclawModelOverride != "model-a" || fingerprint.ResolvedModel != "main" {
		t.Fatalf("seed openclaw fingerprint = (%+v, %v, %v)", fingerprint, ok, err)
	}
	sessionID := seed.SessionID
	workDir := seed.WorkDir

	followUp := func(id, modelOverride string) Task {
		return Task{
			ID: id, WorkspaceID: seedTask.WorkspaceID, RuntimeID: seedTask.RuntimeID,
			IssueID: seedTask.IssueID, AgentID: seedTask.AgentID, AuthToken: seedTask.AuthToken,
			PriorSessionID: sessionID, PriorWorkDir: workDir, ModelOverride: modelOverride,
			Agent: &AgentData{ID: "agent-openclaw", Name: "openclaw-agent", Model: "main"},
		}
	}

	removeTestFile(t, logPath)
	same, err := d.runTask(context.Background(), followUp("task-openclaw-same", "model-a"), "openclaw", 0, logger)
	if err != nil {
		t.Fatalf("same override runTask: %v", err)
	}
	if same.Status != "completed" || same.SessionID != sessionID || same.RetiredSessionID != "" {
		t.Fatalf("same override result = %+v, want resumed %s", same, sessionID)
	}
	fields = readAgentCallFields(t, logPath)
	if fields["session"] != sessionID || fields["model"] != "model-a" || fields["notice"] != "no" {
		t.Fatalf("same override call = %v, want session=%s model=model-a notice=no", fields, sessionID)
	}

	removeTestFile(t, logPath)
	changed, err := d.runTask(context.Background(), followUp("task-openclaw-changed", "model-b"), "openclaw", 0, logger)
	if err != nil {
		t.Fatalf("changed override runTask: %v", err)
	}
	if changed.Status != "completed" || changed.SessionID == "" || changed.SessionID == sessionID || changed.RetiredSessionID != sessionID {
		t.Fatalf("changed override result = %+v, want fresh session retiring %s", changed, sessionID)
	}
	fields = readAgentCallFields(t, logPath)
	if fields["session"] != changed.SessionID || fields["model"] != "model-b" || fields["notice"] != "yes" {
		t.Fatalf("changed override call = %v, want new session with model-b and continuity notice", fields)
	}
	fingerprint, ok, err = d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, "openclaw", changed.SessionID)
	if err != nil || !ok || fingerprint.OpenclawModelOverride != "model-b" || fingerprint.ResolvedModel != "main" {
		t.Fatalf("changed openclaw fingerprint = (%+v, %v, %v)", fingerprint, ok, err)
	}
}

func TestRunTaskDefaultConfigModelBindingResumeGate(t *testing.T) {
	for _, tc := range []struct {
		name     string
		provider string
	}{
		{name: "codex", provider: "codex"},
		{name: "xdcode", provider: "xdcode"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sharedHome := t.TempDir()
			t.Setenv("CODEX_HOME", sharedHome)
			t.Setenv("XDCODE_HOME", sharedHome)
			writeTestTextFile(t, filepath.Join(sharedHome, "config.toml"), "model = \"model-a\"\nmodel_provider = \"provider-a\"\n")

			dir := t.TempDir()
			bin := filepath.Join(dir, "fake-"+tc.provider)
			writeTestExecutable(t, bin, []byte(fakeXdcodeAppServerScript))
			nextSessionPath := filepath.Join(dir, "next-session-id")
			logPath := filepath.Join(dir, "app-server.log")
			writeTestTextFile(t, nextSessionPath, "thread-seed")

			d := newModelBindingTestDaemon(t, tc.provider, bin)
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			seedTask := Task{
				ID: "task-config-seed-" + tc.provider, WorkspaceID: "ws-config-" + tc.provider,
				RuntimeID: "rt-" + tc.provider, IssueID: "issue-config-" + tc.provider,
				AgentID: "agent-config-" + tc.provider, AuthToken: "mat_config_test",
				Agent: &AgentData{ID: "agent-config-" + tc.provider, Name: tc.name + "-agent"},
			}
			seed, err := d.runTask(context.Background(), seedTask, tc.provider, 0, logger)
			if err != nil {
				t.Fatalf("seed runTask: %v", err)
			}
			if seed.Status != "completed" || seed.SessionID != "thread-seed" || seed.RetiredSessionID != "" || seed.WorkDir == "" {
				t.Fatalf("seed result = %+v, want completed thread-seed", seed)
			}
			fingerprint, ok, err := d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, tc.provider, "thread-seed")
			if err != nil || !ok || fingerprint.ResolvedModel != "" || fingerprint.DefaultModel != "model-a" || fingerprint.DefaultModelProvider != "provider-a" {
				t.Fatalf("seed fingerprint = (%+v, %v, %v), want default binding model-a/provider-a", fingerprint, ok, err)
			}

			// Only the synced config.toml default model changes; agent.model stays empty.
			writeTestTextFile(t, filepath.Join(sharedHome, "config.toml"), "model = \"model-b\"\nmodel_provider = \"provider-a\"\n")
			writeTestTextFile(t, nextSessionPath, "thread-model-changed")
			removeTestFile(t, logPath)
			followUp := seedTask
			followUp.ID = "task-config-follow-" + tc.provider
			followUp.PriorSessionID = seed.SessionID
			followUp.PriorWorkDir = seed.WorkDir
			result, err := d.runTask(context.Background(), followUp, tc.provider, 0, logger)
			if err != nil {
				t.Fatalf("follow-up runTask: %v", err)
			}
			if result.Status != "completed" || result.SessionID != "thread-model-changed" || result.RetiredSessionID != "thread-seed" {
				t.Fatalf("model change result = %+v, want fresh thread-model-changed retiring thread-seed", result)
			}
			logs := readTestTextFile(t, logPath)
			if !strings.Contains(logs, `"method":"thread/start"`) {
				t.Fatalf("default model change did not start a fresh thread: %s", logs)
			}
			if strings.Contains(logs, `"method":"thread/resume"`) || strings.Contains(logs, `"threadId":"thread-seed"`) {
				t.Fatalf("default model change resumed the retired session: %s", logs)
			}
			if !strings.Contains(logs, "Session Continuity Notice") {
				t.Fatalf("default model change did not disclose lost continuity: %s", logs)
			}
			fingerprint, ok, err = d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, tc.provider, "thread-model-changed")
			if err != nil || !ok || fingerprint.ResolvedModel != "" || fingerprint.DefaultModel != "model-b" || fingerprint.DefaultModelProvider != "provider-a" {
				t.Fatalf("model-changed fingerprint = (%+v, %v, %v), want default binding model-b/provider-a", fingerprint, ok, err)
			}

			// Only the synced config.toml default provider changes.
			writeTestTextFile(t, filepath.Join(sharedHome, "config.toml"), "model = \"model-b\"\nmodel_provider = \"provider-b\"\n")
			writeTestTextFile(t, nextSessionPath, "thread-provider-changed")
			removeTestFile(t, logPath)
			providerFollowUp := seedTask
			providerFollowUp.ID = "task-config-provider-" + tc.provider
			providerFollowUp.PriorSessionID = result.SessionID
			providerFollowUp.PriorWorkDir = result.WorkDir
			providerChanged, err := d.runTask(context.Background(), providerFollowUp, tc.provider, 0, logger)
			if err != nil {
				t.Fatalf("provider follow-up runTask: %v", err)
			}
			if providerChanged.Status != "completed" || providerChanged.SessionID != "thread-provider-changed" || providerChanged.RetiredSessionID != "thread-model-changed" {
				t.Fatalf("provider change result = %+v, want fresh thread-provider-changed retiring thread-model-changed", providerChanged)
			}
			logs = readTestTextFile(t, logPath)
			if strings.Contains(logs, `"method":"thread/resume"`) || strings.Contains(logs, `"threadId":"thread-model-changed"`) {
				t.Fatalf("default provider change resumed the retired session: %s", logs)
			}
			if !strings.Contains(logs, `"method":"thread/start"`) || !strings.Contains(logs, "Session Continuity Notice") {
				t.Fatalf("default provider change did not start a fresh thread with continuity notice: %s", logs)
			}
			fingerprint, ok, err = d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, tc.provider, "thread-provider-changed")
			if err != nil || !ok || fingerprint.ResolvedModel != "" || fingerprint.DefaultModel != "model-b" || fingerprint.DefaultModelProvider != "provider-b" {
				t.Fatalf("provider-changed fingerprint = (%+v, %v, %v), want default binding model-b/provider-b", fingerprint, ok, err)
			}

			removeTestFile(t, logPath)
			sameTask := seedTask
			sameTask.ID = "task-config-same-" + tc.provider
			sameTask.PriorSessionID = providerChanged.SessionID
			sameTask.PriorWorkDir = providerChanged.WorkDir
			same, err := d.runTask(context.Background(), sameTask, tc.provider, 0, logger)
			if err != nil {
				t.Fatalf("same defaults runTask: %v", err)
			}
			if same.Status != "completed" || same.SessionID != "thread-provider-changed" || same.RetiredSessionID != "" {
				t.Fatalf("same defaults result = %+v, want resumed thread-provider-changed", same)
			}
			logs = readTestTextFile(t, logPath)
			if !strings.Contains(logs, `"method":"thread/resume"`) || !strings.Contains(logs, `"threadId":"thread-provider-changed"`) {
				t.Fatalf("matching defaults did not resume thread-provider-changed: %s", logs)
			}
		})
	}
}

func TestRunTaskXdcodeCatalogProbeFailureNeverResumesPriorThread(t *testing.T) {
	t.Run("transient probe failure retries once and uses the resolved binding", func(t *testing.T) {
		f := newXdcodeResumeFixture(t)
		writeXdcodeCatalog(t, f.catalogPath, "provider-b", "model-b")
		writeTestTextFile(t, f.nextSessionPath, "thread-fresh")
		writeTestTextFile(t, filepath.Join(filepath.Dir(f.catalogPath), "models-fail-once"), "")
		removeTestFile(t, f.logPath)
		result, err := f.daemon.runTask(context.Background(), f.followUpTask("task-xdcode-probe-retry"), "xdcode", 0, f.logger)
		if err != nil {
			t.Fatalf("probe retry runTask: %v", err)
		}
		if result.Status != "completed" || result.SessionID != "thread-fresh" || result.RetiredSessionID != "thread-seed" {
			t.Fatalf("probe retry result = %+v, want fresh thread-fresh retiring thread-seed", result)
		}
		logs := readTestTextFile(t, f.logPath)
		if strings.Contains(logs, `"method":"thread/resume"`) || strings.Contains(logs, `"threadId":"thread-seed"`) {
			t.Fatalf("probe retry sent the retired session: %s", logs)
		}
		if !strings.Contains(logs, `"method":"thread/start"`) || !strings.Contains(logs, "Session Continuity Notice") {
			t.Fatalf("probe retry did not start a fresh thread with continuity notice: %s", logs)
		}
		if !strings.Contains(logs, `"provider":"provider-b"`) || !strings.Contains(logs, `"model":"model-b"`) {
			t.Fatalf("probe retry did not apply the resolved catalog mapping: %s", logs)
		}
		fingerprint, ok, err := f.daemon.sessionModelFingerprints.lookup(f.daemon.cfg.WorkspacesRoot, "xdcode", "thread-fresh")
		if err != nil || !ok || fingerprint.ResolvedModel != "provider-b/model-b" {
			t.Fatalf("probe retry fingerprint = (%+v, %v, %v), want provider-b/model-b", fingerprint, ok, err)
		}
	})

	t.Run("persistent probe failure refuses to resume", func(t *testing.T) {
		f := newXdcodeResumeFixture(t)
		writeXdcodeCatalog(t, f.catalogPath, "provider-b", "model-b")
		writeTestTextFile(t, filepath.Join(filepath.Dir(f.catalogPath), "models-fail-always"), "")
		removeTestFile(t, f.logPath)
		_, err := f.daemon.runTask(context.Background(), f.followUpTask("task-xdcode-probe-fail"), "xdcode", 0, f.logger)
		if err == nil || !strings.Contains(err.Error(), "xdcode") {
			t.Fatalf("persistent probe failure error = %v, want xdcode binding failure", err)
		}
		data, readErr := os.ReadFile(f.logPath)
		if readErr == nil {
			if strings.Contains(string(data), `"method":"thread/resume"`) || strings.Contains(string(data), `"threadId":"thread-seed"`) {
				t.Fatalf("persistent probe failure resumed the prior thread: %s", data)
			}
		} else if !os.IsNotExist(readErr) {
			t.Fatalf("read app-server log: %v", readErr)
		}
		fingerprint, ok, err := f.daemon.sessionModelFingerprints.lookup(f.daemon.cfg.WorkspacesRoot, "xdcode", "thread-seed")
		if err != nil || !ok || fingerprint.ResolvedModel != "provider-a/model-a" {
			t.Fatalf("failed probe changed prior fingerprint: (%+v, %v, %v)", fingerprint, ok, err)
		}
	})
}

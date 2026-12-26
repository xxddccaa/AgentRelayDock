package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/agent"
)

func decodeSessionModelLogEntry(t *testing.T, logs string) map[string]any {
	t.Helper()
	line := strings.TrimSpace(logs)
	if idx := strings.IndexByte(line, '\n'); idx >= 0 {
		line = line[:idx]
	}
	if line == "" {
		t.Fatal("expected a structured log line, got none")
	}
	var entry map[string]any
	if err := json.Unmarshal([]byte(line), &entry); err != nil {
		t.Fatalf("decode structured log %q: %v", logs, err)
	}
	return entry
}

func TestSessionModelFingerprintStoreRoundTrip(t *testing.T) {
	root := t.TempDir()
	var store sessionModelFingerprintStore
	fingerprint := sessionModelFingerprint{
		Provider:         "claude",
		ResolvedModel:    "claude-opus",
		CustomArgsDigest: agent.ModelCustomArgsDigest("claude", []string{"--model", "claude-opus", "--api-key", "sk-secret-token"}, false),
	}
	if fingerprint.CustomArgsDigest == "" {
		t.Fatal("test fixture produced an empty custom args digest")
	}
	if err := store.record(root, "claude", "session-a", fingerprint); err != nil {
		t.Fatalf("record session-a: %v", err)
	}
	if err := store.record(root, "claude", "session-b", sessionModelFingerprint{Provider: "claude", ResolvedModel: "claude-sonnet"}); err != nil {
		t.Fatalf("record session-b: %v", err)
	}
	got, ok, err := store.lookup(root, "claude", "session-a")
	if err != nil || !ok || got != fingerprint {
		t.Fatalf("lookup session-a = (%+v, %v, %v), want %+v", got, ok, err, fingerprint)
	}
	gotB, ok, err := store.lookup(root, "claude", "session-b")
	if err != nil || !ok || gotB.ResolvedModel != "claude-sonnet" {
		t.Fatalf("lookup session-b = (%+v, %v, %v)", gotB, ok, err)
	}
	if _, ok, err := store.lookup(root, "codex", "session-a"); err != nil || ok {
		t.Fatalf("cross-provider lookup = (%v, %v), want missing", ok, err)
	}
	if err := store.record("", "claude", "session-a", fingerprint); err != nil {
		t.Fatalf("record with empty root: %v", err)
	}
	if _, ok, err := store.lookup("", "claude", "session-a"); err != nil || ok {
		t.Fatalf("lookup with empty root = (%v, %v), want missing", ok, err)
	}

	data, err := os.ReadFile(store.filePath(root))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "sk-secret-token") {
		t.Fatalf("fingerprint file leaked raw custom args: %s", data)
	}
	var state sessionModelFingerprintState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatalf("decode fingerprint file: %v", err)
	}
	if state.Version != sessionModelFingerprintVersion || len(state.Sessions) != 2 {
		t.Fatalf("fingerprint state = %+v", state)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(store.filePath(root))
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("fingerprint file mode = %o, want 600", perm)
		}
	}
}

func TestSessionModelFingerprintMismatch(t *testing.T) {
	base := sessionModelFingerprint{
		Provider:              "xdcode",
		ResolvedModel:         "provider-a/model-a",
		OpenclawModelOverride: "model-a",
		CustomArgsDigest:      "digest-a",
	}
	for _, tc := range []struct {
		name   string
		mutate func(*sessionModelFingerprint)
		want   string
	}{
		{name: "identical", mutate: func(*sessionModelFingerprint) {}},
		{name: "provider", mutate: func(f *sessionModelFingerprint) { f.Provider = "codex" }, want: "provider"},
		{name: "resolved model", mutate: func(f *sessionModelFingerprint) { f.ResolvedModel = "provider-b/model-a" }, want: "resolved_model"},
		{name: "default model", mutate: func(f *sessionModelFingerprint) { f.DefaultModel = "model-b" }, want: "default_model"},
		{name: "default model provider", mutate: func(f *sessionModelFingerprint) { f.DefaultModelProvider = "provider-b" }, want: "default_model_provider"},
		{name: "openclaw override", mutate: func(f *sessionModelFingerprint) { f.OpenclawModelOverride = "model-b" }, want: "openclaw_model_override"},
		{name: "custom args", mutate: func(f *sessionModelFingerprint) { f.CustomArgsDigest = "digest-b" }, want: "custom_args"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			current := base
			tc.mutate(&current)
			if got := base.mismatch(current); got != tc.want {
				t.Fatalf("mismatch(%+v, %+v) = %q, want %q", base, current, got, tc.want)
			}
		})
	}
}

func TestGateResumeToSessionModelBinding(t *testing.T) {
	root := t.TempDir()
	var store sessionModelFingerprintStore
	const sessionID = "session-prior"
	prior := sessionModelFingerprint{
		Provider:         "xdcode",
		ResolvedModel:    "provider-a/model-a",
		CustomArgsDigest: "digest-a",
	}
	if err := store.record(root, "xdcode", sessionID, prior); err != nil {
		t.Fatal(err)
	}
	const openclawSessionID = "openclaw-prior"
	if err := store.record(root, "openclaw", openclawSessionID, sessionModelFingerprint{
		Provider:              "openclaw",
		ResolvedModel:         "main",
		OpenclawModelOverride: "model-a",
	}); err != nil {
		t.Fatal(err)
	}

	t.Run("matching binding keeps resume", func(t *testing.T) {
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		task := Task{PriorSessionID: sessionID}
		carrier := execenv.TaskContextForEnv{PriorSessionResumed: true}
		d := &Daemon{cfg: Config{WorkspacesRoot: root}}
		retired := gateResumeToSessionModelBinding(d, &task, &carrier, "xdcode", prior, true, logger)
		if retired != "" || task.PriorSessionID != sessionID || task.PriorSessionResumeUnavailable ||
			!carrier.PriorSessionResumed || carrier.PriorSessionResumeUnavailable {
			t.Fatalf("matching binding changed resume state: retired=%q task=%+v carrier=%+v", retired, task, carrier)
		}
		if logs.Len() != 0 {
			t.Fatalf("matching binding logged %s", logs.String())
		}
	})

	for _, tc := range []struct {
		name      string
		provider  string
		sessionID string
		binding   sessionModelFingerprint
		want      string
	}{
		{
			name:      "changed resolved model retires session",
			provider:  "xdcode",
			sessionID: sessionID,
			binding: sessionModelFingerprint{
				Provider:         "xdcode",
				ResolvedModel:    "provider-b/model-b",
				CustomArgsDigest: "digest-a",
			},
			want: "resolved_model",
		},
		{
			name:      "changed custom args retires session",
			provider:  "xdcode",
			sessionID: sessionID,
			binding: sessionModelFingerprint{
				Provider:         "xdcode",
				ResolvedModel:    "provider-a/model-a",
				CustomArgsDigest: "digest-b",
			},
			want: "custom_args",
		},
		{
			name:      "changed openclaw override retires session",
			provider:  "openclaw",
			sessionID: openclawSessionID,
			binding: sessionModelFingerprint{
				Provider:              "openclaw",
				ResolvedModel:         "main",
				OpenclawModelOverride: "model-b",
			},
			want: "openclaw_model_override",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logs, nil))
			task := Task{PriorSessionID: tc.sessionID}
			carrier := execenv.TaskContextForEnv{PriorSessionResumed: true}
			d := &Daemon{cfg: Config{WorkspacesRoot: root}}
			retired := gateResumeToSessionModelBinding(d, &task, &carrier, tc.provider, tc.binding, true, logger)
			if retired != tc.sessionID {
				t.Fatalf("retired = %q, want %q", retired, tc.sessionID)
			}
			if task.PriorSessionID != "" || !task.PriorSessionResumeUnavailable {
				t.Fatalf("task resume state not retired: %+v", task)
			}
			if carrier.PriorSessionResumed || !carrier.PriorSessionResumeUnavailable {
				t.Fatalf("carrier resume state not retired: %+v", carrier)
			}
			entry := decodeSessionModelLogEntry(t, logs.String())
			if entry["level"] != "WARN" ||
				entry["msg"] != "session model binding changed; starting a fresh session" ||
				entry["mismatch"] != tc.want ||
				entry["retired_session_id"] != tc.sessionID {
				t.Fatalf("retirement log = %v, want WARN mismatch %q for %q", entry, tc.want, tc.sessionID)
			}
		})
	}

	t.Run("legacy session without fingerprint keeps resume", func(t *testing.T) {
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		task := Task{PriorSessionID: "legacy-session"}
		carrier := execenv.TaskContextForEnv{PriorSessionResumed: true}
		d := &Daemon{cfg: Config{WorkspacesRoot: t.TempDir()}}
		retired := gateResumeToSessionModelBinding(d, &task, &carrier, "xdcode", prior, true, logger)
		if retired != "" || task.PriorSessionID != "legacy-session" || task.PriorSessionResumeUnavailable ||
			!carrier.PriorSessionResumed || carrier.PriorSessionResumeUnavailable {
			t.Fatalf("legacy session lost resume: retired=%q task=%+v carrier=%+v", retired, task, carrier)
		}
		if logs.Len() != 0 {
			t.Fatalf("legacy resume logged %s", logs.String())
		}
	})

	t.Run("unresolved binding keeps resume", func(t *testing.T) {
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		task := Task{PriorSessionID: sessionID}
		carrier := execenv.TaskContextForEnv{PriorSessionResumed: true}
		d := &Daemon{cfg: Config{WorkspacesRoot: root}}
		changed := sessionModelFingerprint{Provider: "xdcode", ResolvedModel: "provider-b/model-b"}
		retired := gateResumeToSessionModelBinding(d, &task, &carrier, "xdcode", changed, false, logger)
		if retired != "" || task.PriorSessionID != sessionID || task.PriorSessionResumeUnavailable ||
			!carrier.PriorSessionResumed || carrier.PriorSessionResumeUnavailable {
			t.Fatalf("unresolved binding changed resume: retired=%q task=%+v carrier=%+v", retired, task, carrier)
		}
	})

	t.Run("lookup failure keeps resume", func(t *testing.T) {
		corruptRoot := t.TempDir()
		if err := os.WriteFile(filepath.Join(corruptRoot, sessionModelFingerprintFilename), []byte("{not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		task := Task{PriorSessionID: sessionID}
		carrier := execenv.TaskContextForEnv{PriorSessionResumed: true}
		d := &Daemon{cfg: Config{WorkspacesRoot: corruptRoot}}
		changed := sessionModelFingerprint{Provider: "xdcode", ResolvedModel: "provider-b/model-b"}
		retired := gateResumeToSessionModelBinding(d, &task, &carrier, "xdcode", changed, true, logger)
		if retired != "" || task.PriorSessionID != sessionID || !carrier.PriorSessionResumed {
			t.Fatalf("corrupt store changed resume: retired=%q task=%+v carrier=%+v", retired, task, carrier)
		}
		if !strings.Contains(logs.String(), "session model binding lookup failed; continuing existing resume behavior") {
			t.Fatalf("missing lookup degradation warning: %s", logs.String())
		}
	})

	t.Run("no prior session ignores binding", func(t *testing.T) {
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		task := Task{}
		carrier := execenv.TaskContextForEnv{}
		d := &Daemon{cfg: Config{WorkspacesRoot: root}}
		changed := sessionModelFingerprint{Provider: "xdcode", ResolvedModel: "provider-b/model-b"}
		if retired := gateResumeToSessionModelBinding(d, &task, &carrier, "xdcode", changed, true, logger); retired != "" || task.PriorSessionID != "" || task.PriorSessionResumeUnavailable {
			t.Fatalf("fresh session changed: retired=%q task=%+v carrier=%+v", retired, task, carrier)
		}
	})
}

func TestResolveSessionModelBindingEffectiveFields(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	dir := t.TempDir()
	catalogPath := filepath.Join(dir, "catalog.json")
	bin := filepath.Join(dir, "xdcode")
	script := `#!/bin/sh
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$1" in
models)
  [ "$2" = list ] && [ "$3" = --json ] || exit 2
  cat "$dir/catalog.json"
  exit 0;;
esac
exit 1
`
	writeTestExecutable(t, bin, []byte(script))
	writeCatalog := func(provider, model string) {
		t.Helper()
		data, err := json.Marshal(map[string]any{
			"models": []map[string]string{{"id": "shared-id", "name": "Shared", "provider": provider, "model": model}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(catalogPath, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ctx := context.Background()

	writeCatalog("provider-a", "model-a")
	binding, selection, err := resolveSessionModelBinding(ctx, "xdcode", agent.NewCommand(bin, nil), t.TempDir(), "shared-id", "", nil, nil, nil, nil, "", logger)
	if err != nil || selection == nil || binding.Provider != "xdcode" || binding.ResolvedModel != "provider-a/model-a" ||
		selection.CatalogID != "shared-id" || selection.Provider != "provider-a" || selection.Model != "model-a" {
		t.Fatalf("provider-a binding = (%+v, %+v, %v), want xdcode/provider-a/model-a", binding, selection, err)
	}

	writeCatalog("provider-b", "model-b")
	binding, selection, err = resolveSessionModelBinding(ctx, "xdcode", agent.NewCommand(bin, nil), t.TempDir(), "shared-id", "", nil, nil, nil, nil, "", logger)
	if err != nil || selection == nil || binding.ResolvedModel != "provider-b/model-b" {
		t.Fatalf("provider-b binding = (%+v, %+v, %v), want xdcode/provider-b/model-b", binding, selection, err)
	}

	var logs bytes.Buffer
	unavailableLogger := slog.New(slog.NewJSONHandler(&logs, nil))
	if binding, selection, err := resolveSessionModelBinding(ctx, "xdcode", agent.NewCommand(filepath.Join(dir, "missing"), nil), t.TempDir(), "shared-id", "", nil, nil, nil, nil, "", unavailableLogger); err == nil || selection != nil || binding != (sessionModelFingerprint{}) {
		t.Fatalf("unavailable catalog binding = (%+v, %+v, %v), want error and zero binding", binding, selection, err)
	}
	if !strings.Contains(logs.String(), "xdcode session model binding unavailable; refusing to start or resume with an unverified model mapping") {
		t.Fatalf("missing catalog degradation warning: %s", logs.String())
	}

	binding, selection, err = resolveSessionModelBinding(ctx, "openclaw", agent.Command{}, "", "main", "model-a", nil, nil, []string{"--model", "ignored"}, nil, "", logger)
	if err != nil || selection != nil || binding.Provider != "openclaw" || binding.ResolvedModel != "main" || binding.OpenclawModelOverride != "model-a" || binding.CustomArgsDigest != "" {
		t.Fatalf("openclaw binding = (%+v, %+v, %v)", binding, selection, err)
	}

	binding, selection, err = resolveSessionModelBinding(ctx, "claude", agent.Command{}, "", "", "", nil, nil, []string{"--model", "o3"}, nil, "", logger)
	if err != nil || selection != nil || binding.CustomArgsDigest == "" {
		t.Fatalf("claude custom args binding = (%+v, %+v, %v), want digest", binding, selection, err)
	}
	binding, selection, err = resolveSessionModelBinding(ctx, "claude", agent.Command{}, "", "managed-model", "", nil, nil, []string{"--model", "o3"}, nil, "", logger)
	if err != nil || selection != nil || binding.CustomArgsDigest != "" || binding.ResolvedModel != "managed-model" {
		t.Fatalf("managed claude binding = (%+v, %+v, %v), want empty digest", binding, selection, err)
	}
}

func TestReadCodexConfigDefaultModelBinding(t *testing.T) {
	t.Run("missing config has no defaults", func(t *testing.T) {
		model, provider, err := readCodexConfigDefaultBinding(t.TempDir(), nil)
		if err != nil || model != "" || provider != "" {
			t.Fatalf("missing config = (%q, %q, %v), want empty", model, provider, err)
		}
	})

	t.Run("top level defaults", func(t *testing.T) {
		home := t.TempDir()
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("model = \"model-a\"\nmodel_provider = \"provider-a\"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		model, provider, err := readCodexConfigDefaultBinding(home, nil)
		if err != nil || model != "model-a" || provider != "provider-a" {
			t.Fatalf("top level = (%q, %q, %v)", model, provider, err)
		}
	})

	t.Run("active profile overrides base defaults", func(t *testing.T) {
		home := t.TempDir()
		config := "model = \"base-model\"\nmodel_provider = \"base-provider\"\nprofile = \"work\"\n\n[profiles.work]\nmodel = \"work-model\"\n"
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		model, provider, err := readCodexConfigDefaultBinding(home, nil)
		if err != nil || model != "work-model" || provider != "base-provider" {
			t.Fatalf("config profile = (%q, %q, %v)", model, provider, err)
		}
		// Interactive -p/-m flags are root TUI options; app-server ignores them.
		model, provider, err = readCodexConfigDefaultBinding(home, []string{"-p", "other", "-m", "direct-model"})
		if err != nil || model != "work-model" || provider != "base-provider" {
			t.Fatalf("interactive flags = (%q, %q, %v), want config profile unchanged", model, provider, err)
		}
	})

	t.Run("config profile override selects profile while interactive flags do not", func(t *testing.T) {
		home := t.TempDir()
		config := "model = \"base-model\"\nmodel_provider = \"base-provider\"\n\n[profiles.other]\nmodel = \"other-model\"\nmodel_provider = \"other-provider\"\n"
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{
			{"-c", `profile="other"`},
			{"-cprofile=other"},
			{"--config=profile=other"},
		} {
			model, provider, err := readCodexConfigDefaultBinding(home, args)
			if err != nil || model != "other-model" || provider != "other-provider" {
				t.Fatalf("profile config override %v = (%q, %q, %v), want other-model/other-provider", args, model, provider, err)
			}
		}
		for _, args := range [][]string{
			{"-p", "other"},
			{"--profile=other"},
			{"-pother"},
			{"-m", "other-model"},
			{"--model=other-model"},
		} {
			model, provider, err := readCodexConfigDefaultBinding(home, args)
			if err != nil || model != "base-model" || provider != "base-provider" {
				t.Fatalf("interactive flags %v = (%q, %q, %v), want base defaults", args, model, provider, err)
			}
		}
	})

	t.Run("malformed config fails closed", func(t *testing.T) {
		home := t.TempDir()
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("model = [\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, _, err := readCodexConfigDefaultBinding(home, nil); err == nil {
			t.Fatal("malformed config must return an error")
		}
	})
}

func TestReadEffectiveCodexModelBindingPrecedence(t *testing.T) {
	writeConfig := func(t *testing.T, config string) string {
		t.Helper()
		home := t.TempDir()
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		return home
	}

	t.Run("legacy profile wins over root config overrides", func(t *testing.T) {
		home := writeConfig(t, "model = \"base-model\"\nmodel_provider = \"base-provider\"\nprofile = \"work\"\n\n[profiles.work]\nmodel = \"work-model\"\nmodel_provider = \"work-provider\"\n\n[profiles.other]\nmodel = \"other-model\"\nmodel_provider = \"other-provider\"\n")
		model, provider, err := readEffectiveCodexModelBinding(home, nil, nil, nil, false)
		if err != nil || model != "work-model" || provider != "work-provider" {
			t.Fatalf("config profile binding = (%q, %q, %v), want work profile", model, provider, err)
		}

		prefix := []string{"-c", `model="prefix-model"`, "-c", `model_provider="prefix-provider"`}
		extra := []string{"-cmodel=extra-model"}
		custom := []string{"-c", `model_provider="custom-provider"`}
		model, provider, err = readEffectiveCodexModelBinding(home, prefix, extra, custom, false)
		if err != nil || model != "work-model" || provider != "work-provider" {
			t.Fatalf("root override binding = (%q, %q, %v), want profile to shadow root overrides", model, provider, err)
		}

		model, provider, err = readEffectiveCodexModelBinding(home, prefix, extra, custom, true)
		if err != nil || model != "work-model" || provider != "work-provider" {
			t.Fatalf("managed model binding = (%q, %q, %v), want config profile unchanged", model, provider, err)
		}

		model, provider, err = readEffectiveCodexModelBinding(home, nil, nil, []string{"-c", `profile="other"`, "-c", `model="flag-model"`}, false)
		if err != nil || model != "other-model" || provider != "other-provider" {
			t.Fatalf("profile override binding = (%q, %q, %v), want other profile over root override", model, provider, err)
		}
	})

	t.Run("root config overrides apply without a selected profile", func(t *testing.T) {
		home := writeConfig(t, "model = \"base-model\"\nmodel_provider = \"base-provider\"\n")
		prefix := []string{"-c", `model="prefix-model"`, "-c", `model_provider="prefix-provider"`}
		extra := []string{"-cmodel=extra-model"}
		custom := []string{"-c", `model_provider="custom-provider"`}
		model, provider, err := readEffectiveCodexModelBinding(home, prefix, extra, custom, false)
		if err != nil || model != "extra-model" || provider != "custom-provider" {
			t.Fatalf("root override binding = (%q, %q, %v), want extra-model/custom-provider", model, provider, err)
		}
	})

	t.Run("interactive model and profile flags do not affect app-server binding", func(t *testing.T) {
		home := writeConfig(t, "model = \"base-model\"\nmodel_provider = \"base-provider\"\nprofile = \"work\"\n\n[profiles.work]\nmodel = \"work-model\"\nmodel_provider = \"work-provider\"\n\n[profiles.other]\nmodel = \"other-model\"\nmodel_provider = \"other-provider\"\n")
		prefix := []string{"-m", "direct-model", "--model=direct-model-2", "-p", "other", "--profile=other"}
		extra := []string{"-mo3", "-pother"}
		custom := []string{"--model", "direct-model-3", "--profile", "other"}
		model, provider, err := readEffectiveCodexModelBinding(home, prefix, extra, custom, false)
		if err != nil || model != "work-model" || provider != "work-provider" {
			t.Fatalf("interactive flag binding = (%q, %q, %v), want config profile work-model/work-provider", model, provider, err)
		}
	})

	t.Run("child config override list replaces prefix config list", func(t *testing.T) {
		home := writeConfig(t, "model = \"file-model\"\nmodel_provider = \"file-provider\"\n")
		prefix := []string{"-c", `model="prefix-model"`, "-c", `model_provider="prefix-provider"`}
		model, provider, err := readEffectiveCodexModelBinding(home, prefix, []string{"-c", `model_reasoning_effort="low"`}, nil, false)
		if err != nil || model != "file-model" || provider != "file-provider" {
			t.Fatalf("mixed-key scope binding = (%q, %q, %v), want file defaults", model, provider, err)
		}
		model, provider, err = readEffectiveCodexModelBinding(home, prefix, []string{"-cmodel=child-model"}, []string{"--config=model_provider=child-provider"}, false)
		if err != nil || model != "child-model" || provider != "child-provider" {
			t.Fatalf("child scope binding = (%q, %q, %v), want child-model/child-provider", model, provider, err)
		}
	})

	t.Run("dotted profile overrides apply only to the selected profile", func(t *testing.T) {
		home := writeConfig(t, "model = \"base-model\"\nmodel_provider = \"base-provider\"\nprofile = \"work\"\n\n[profiles.work]\nmodel = \"work-model\"\nmodel_provider = \"work-provider\"\n\n[profiles.other]\nmodel = \"other-model\"\nmodel_provider = \"other-provider\"\n")
		args := []string{
			"-c", `profiles.work.model="dotted-work-model"`,
			"-c", `profiles.work.model_provider="dotted-work-provider"`,
			"-c", `profiles.other.model="dotted-other-model"`,
		}
		model, provider, err := readEffectiveCodexModelBinding(home, nil, nil, args, false)
		if err != nil || model != "dotted-work-model" || provider != "dotted-work-provider" {
			t.Fatalf("dotted profile binding = (%q, %q, %v)", model, provider, err)
		}
		model, provider, err = readEffectiveCodexModelBinding(home, nil, nil, args, true)
		if err != nil || model != "work-model" || provider != "work-provider" {
			t.Fatalf("managed dotted profile binding = (%q, %q, %v), want config profile unchanged", model, provider, err)
		}
	})
}

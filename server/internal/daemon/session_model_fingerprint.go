package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pelletier/go-toml/v2"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/agent"
)

const (
	sessionModelFingerprintFilename = ".session-model-fingerprints.json"
	sessionModelFingerprintVersion  = 1
	xdcodeBindingProbeAttempts      = 3
	xdcodeBindingProbeRetryDelay    = 50 * time.Millisecond
)

// sessionModelFingerprint is the minimal local record of the model binding a
// provider session was created or last resumed with. It deliberately keeps a
// custom_args digest instead of raw arguments so credentials passed there never
// land in daemon state.
type sessionModelFingerprint struct {
	Provider              string `json:"provider"`
	ResolvedModel         string `json:"resolved_model"`
	DefaultModel          string `json:"default_model,omitempty"`
	DefaultModelProvider  string `json:"default_model_provider,omitempty"`
	OpenclawModelOverride string `json:"openclaw_model_override,omitempty"`
	CustomArgsDigest      string `json:"custom_args_digest,omitempty"`
}

type sessionModelFingerprintState struct {
	Version  int                                `json:"version"`
	Sessions map[string]sessionModelFingerprint `json:"sessions"`
}

// sessionModelFingerprintStore serializes access to one JSON file under the
// daemon-owned workspaces root. GC skips top-level dot entries, so the file
// survives workspace cleanup without becoming a workspace directory.
type sessionModelFingerprintStore struct {
	mu sync.Mutex
}

func (s *sessionModelFingerprintStore) filePath(workspacesRoot string) string {
	root := strings.TrimSpace(workspacesRoot)
	if root == "" {
		return ""
	}
	return filepath.Join(root, sessionModelFingerprintFilename)
}

func sessionModelFingerprintKey(provider, sessionID string) string {
	return provider + ":" + sessionID
}

func readSessionModelFingerprintState(path string) (sessionModelFingerprintState, error) {
	state := sessionModelFingerprintState{
		Version:  sessionModelFingerprintVersion,
		Sessions: map[string]sessionModelFingerprint{},
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return sessionModelFingerprintState{Version: sessionModelFingerprintVersion, Sessions: map[string]sessionModelFingerprint{}}, fmt.Errorf("decode session model fingerprints: %w", err)
	}
	if state.Sessions == nil {
		state.Sessions = map[string]sessionModelFingerprint{}
	}
	state.Version = sessionModelFingerprintVersion
	return state, nil
}

func (s *sessionModelFingerprintStore) lookup(workspacesRoot, provider, sessionID string) (sessionModelFingerprint, bool, error) {
	path := s.filePath(workspacesRoot)
	if path == "" || sessionID == "" {
		return sessionModelFingerprint{}, false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state, err := readSessionModelFingerprintState(path)
	if err != nil {
		return sessionModelFingerprint{}, false, err
	}
	fingerprint, ok := state.Sessions[sessionModelFingerprintKey(provider, sessionID)]
	return fingerprint, ok, nil
}

func (s *sessionModelFingerprintStore) record(workspacesRoot, provider, sessionID string, fingerprint sessionModelFingerprint) error {
	path := s.filePath(workspacesRoot)
	if path == "" || sessionID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state, err := readSessionModelFingerprintState(path)
	if err != nil {
		return err
	}
	state.Sessions[sessionModelFingerprintKey(provider, sessionID)] = fingerprint
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".session-model-fingerprints-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func resolveSessionModelBinding(
	ctx context.Context,
	provider string,
	catalogCmd agent.Command,
	codexHome string,
	model string,
	openclawModelOverride string,
	prefixArgs []string,
	extraArgs []string,
	customArgs []string,
	mcpConfig json.RawMessage,
	serviceTier string,
	taskLog *slog.Logger,
) (sessionModelFingerprint, *agent.XdcodeModelBinding, error) {
	family := provider
	if resolved, ok := agent.RuntimeProtocolFamily(provider); ok {
		family = resolved
	}
	binding := sessionModelFingerprint{
		Provider:              provider,
		ResolvedModel:         model,
		OpenclawModelOverride: openclawModelOverride,
	}
	// Codex's effective default model/provider is normalized below from the
	// config file and every launch argument region, so hashing raw custom_args
	// as well would double-count values that launch precedence already
	// overrode (and would falsely retire a session when only an overridden
	// default changes).
	if family != "codex" {
		binding.CustomArgsDigest = agent.ModelCustomArgsDigest(provider, customArgs, model != "")
	}
	if family == "codex" && !(provider == "xdcode" && model != "") {
		managedModel := model != ""
		argv := agent.NormalizeCodexAppServerArgv(
			prefixArgs, extraArgs, customArgs, mcpConfig,
			strings.TrimSpace(codexHome) != "", managedModel, serviceTier, taskLog)
		defaultModel, defaultModelProvider, err := readEffectiveCodexModelBinding(
			codexHome, argv.Prefix, argv.Child, nil, managedModel)
		if err != nil {
			if taskLog != nil {
				taskLog.Warn("codex config default model binding unavailable; refusing to start or resume with an unverified model mapping",
					"provider", provider,
					"reason", err,
				)
			}
			return sessionModelFingerprint{}, nil, err
		}
		if model == "" {
			binding.DefaultModel = defaultModel
		}
		binding.DefaultModelProvider = defaultModelProvider
	}
	var xdcodeBinding *agent.XdcodeModelBinding
	if provider == "xdcode" && model != "" {
		selection, err := resolveXdcodeModelBindingWithRetry(ctx, catalogCmd, codexHome, model, taskLog)
		if err != nil {
			if taskLog != nil {
				taskLog.Warn("xdcode session model binding unavailable; refusing to start or resume with an unverified model mapping",
					"provider", provider,
					"model", model,
					"reason", err,
				)
			}
			return sessionModelFingerprint{}, nil, fmt.Errorf("resolve xdcode catalog model %q: %w", model, err)
		}
		xdcodeBinding = selection
		binding.ResolvedModel = selection.Provider + "/" + selection.Model
	}
	return binding, xdcodeBinding, nil
}

// resolveXdcodeModelBindingWithRetry retries a transient catalog probe failure
// so the binding compared by the gate, applied by execution, and persisted is
// one successful resolution. If every attempt fails the run fails closed rather
// than resuming a thread whose mapping could not be verified.
func resolveXdcodeModelBindingWithRetry(ctx context.Context, runtimeCmd agent.Command, taskHome, model string, logger *slog.Logger) (*agent.XdcodeModelBinding, error) {
	var lastErr error
	for attempt := 1; attempt <= xdcodeBindingProbeAttempts; attempt++ {
		selection, err := agent.ResolveXdcodeModelSelection(ctx, runtimeCmd, taskHome, model)
		if err == nil && selection != nil {
			return selection, nil
		}
		if err == nil {
			err = errors.New("xdcode catalog returned no model binding")
		}
		lastErr = err
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if attempt == xdcodeBindingProbeAttempts {
			break
		}
		if logger != nil {
			logger.Warn("xdcode catalog probe failed; retrying session model binding lookup",
				"model", model,
				"attempt", attempt,
				"next_attempt", attempt+1,
				"reason", err,
			)
		}
		timer := time.NewTimer(xdcodeBindingProbeRetryDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	if lastErr == nil {
		lastErr = errors.New("xdcode catalog returned no model binding")
	}
	return nil, lastErr
}

type codexConfigModelDefaults struct {
	Model         string                               `toml:"model"`
	ModelProvider string                               `toml:"model_provider"`
	Profile       string                               `toml:"profile"`
	Profiles      map[string]codexProfileModelDefaults `toml:"profiles"`
}

type codexProfileModelDefaults struct {
	Model         string `toml:"model"`
	ModelProvider string `toml:"model_provider"`
}

// readCodexConfigDefaultBinding extracts the default model and provider from
// the task-local Codex config.toml and raw custom_args without launch
// normalization. It is the compatibility wrapper for callers that only have
// custom_args; launch paths normalize the full argv and pass it to
// readEffectiveCodexModelBinding.
func readCodexConfigDefaultBinding(codexHome string, customArgs []string) (model, modelProvider string, err error) {
	return readEffectiveCodexModelBinding(codexHome, nil, nil, customArgs, false)
}

func readCodexConfigModelDefaults(codexHome string) (codexConfigModelDefaults, error) {
	var cfg codexConfigModelDefaults
	codexHome = strings.TrimSpace(codexHome)
	if codexHome == "" {
		return cfg, nil
	}
	path := filepath.Join(codexHome, "config.toml")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, fmt.Errorf("read codex config %s: %w", path, err)
	}
	if err := toml.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("parse codex config %s: %w", path, err)
	}
	return cfg, nil
}

// readEffectiveCodexModelBinding resolves the model and provider that the
// launched Codex app-server will use from already launch-normalized argv.
// Config.toml supplies the base defaults and legacy profiles; `-c` overrides
// reach app-server, with the child list replacing prefix overrides once any
// surviving `-c` follows the subcommand. Dotted
// `profiles.<name>.model[_provider]` overrides merge into the config tree
// before the selected legacy profile layers over the merged root values.
// Interactive `-m/--model` and `-p/--profile` flags are root TUI options that
// app-server ignores, so they never select the binding. Model/provider `-c`
// overrides are removed when a managed agent.model is active, so they only
// affect the effective binding when managedModel is false. Only the two binding
// fields leave this function; the rest of the config and credentials are never
// persisted.
func readEffectiveCodexModelBinding(codexHome string, prefixArgs, extraArgs, customArgs []string, managedModel bool) (model, modelProvider string, err error) {
	cfg, err := readCodexConfigModelDefaults(codexHome)
	if err != nil {
		return "", "", err
	}
	model = strings.TrimSpace(cfg.Model)
	modelProvider = strings.TrimSpace(cfg.ModelProvider)
	overrides := agent.CodexAppServerModelOverrides(prefixArgs, extraArgs, customArgs, managedModel)
	if !managedModel {
		if value := strings.TrimSpace(overrides.Model); value != "" {
			model = value
		}
		if value := strings.TrimSpace(overrides.ModelProvider); value != "" {
			modelProvider = value
		}
	}
	profile := strings.TrimSpace(overrides.Profile)
	if profile == "" {
		profile = strings.TrimSpace(cfg.Profile)
	}
	if profile != "" {
		if selected, ok := cfg.Profiles[profile]; ok {
			if value := strings.TrimSpace(selected.Model); value != "" {
				model = value
			}
			if value := strings.TrimSpace(selected.ModelProvider); value != "" {
				modelProvider = value
			}
		}
		if !managedModel {
			if selected, ok := overrides.Profiles[profile]; ok {
				if value := strings.TrimSpace(selected.Model); value != "" {
					model = value
				}
				if value := strings.TrimSpace(selected.ModelProvider); value != "" {
					modelProvider = value
				}
			}
		}
	}
	return model, modelProvider, nil
}

// gateResumeToSessionModelBinding returns the retired session pointer before
// changing either prompt carrier. Callers must persist it even if the fresh
// launch fails.
func gateResumeToSessionModelBinding(
	d *Daemon,
	task *Task,
	taskCtx *execenv.TaskContextForEnv,
	provider string,
	binding sessionModelFingerprint,
	bindingResolved bool,
	taskLog *slog.Logger,
) string {
	if task.PriorSessionID == "" || !bindingResolved {
		return ""
	}
	prior, ok, err := d.sessionModelFingerprints.lookup(d.cfg.WorkspacesRoot, provider, task.PriorSessionID)
	if err != nil {
		taskLog.Warn("session model binding lookup failed; continuing existing resume behavior",
			"provider", provider,
			"session_id", task.PriorSessionID,
			"reason", err,
		)
		return ""
	}
	if !ok {
		// Sessions created before this metadata existed have no recorded binding.
		// Keep them resumable rather than discarding every legacy conversation on
		// upgrade; the first successful resume records a binding for later checks.
		return ""
	}
	reason := prior.mismatch(binding)
	if reason == "" {
		return ""
	}
	retired := task.PriorSessionID
	task.PriorSessionID = ""
	task.PriorSessionResumeUnavailable = true
	taskCtx.PriorSessionResumed = false
	taskCtx.PriorSessionResumeUnavailable = true
	taskLog.Warn("session model binding changed; starting a fresh session",
		"provider", provider,
		"retired_session_id", retired,
		"mismatch", reason,
		"prior_resolved_model", prior.ResolvedModel,
		"resolved_model", binding.ResolvedModel,
		"prior_default_model", prior.DefaultModel,
		"default_model", binding.DefaultModel,
		"prior_default_model_provider", prior.DefaultModelProvider,
		"default_model_provider", binding.DefaultModelProvider,
		"prior_openclaw_model_override", prior.OpenclawModelOverride,
		"openclaw_model_override", binding.OpenclawModelOverride,
		"prior_custom_args_digest", prior.CustomArgsDigest,
		"custom_args_digest", binding.CustomArgsDigest,
	)
	return retired
}

func (f sessionModelFingerprint) mismatch(other sessionModelFingerprint) string {
	switch {
	case f.Provider != other.Provider:
		return "provider"
	case f.ResolvedModel != other.ResolvedModel:
		return "resolved_model"
	case f.DefaultModel != other.DefaultModel:
		return "default_model"
	case f.DefaultModelProvider != other.DefaultModelProvider:
		return "default_model_provider"
	case f.OpenclawModelOverride != other.OpenclawModelOverride:
		return "openclaw_model_override"
	case f.CustomArgsDigest != other.CustomArgsDigest:
		return "custom_args"
	default:
		return ""
	}
}

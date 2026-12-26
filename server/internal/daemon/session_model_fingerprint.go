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

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/agent"
)

const (
	sessionModelFingerprintFilename = ".session-model-fingerprints.json"
	sessionModelFingerprintVersion  = 1
)

// sessionModelFingerprint is the minimal local record of the model binding a
// provider session was created or last resumed with. It deliberately keeps a
// custom_args digest instead of raw arguments so credentials passed there never
// land in daemon state.
type sessionModelFingerprint struct {
	Provider              string `json:"provider"`
	ResolvedModel         string `json:"resolved_model"`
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
	taskHome string,
	model string,
	openclawModelOverride string,
	customArgs []string,
	taskLog *slog.Logger,
) (sessionModelFingerprint, bool) {
	binding := sessionModelFingerprint{
		Provider:              provider,
		ResolvedModel:         model,
		OpenclawModelOverride: openclawModelOverride,
		CustomArgsDigest:      agent.ModelCustomArgsDigest(provider, customArgs, model != ""),
	}
	if provider == "xdcode" && model != "" {
		underlyingProvider, underlyingModel, err := agent.ResolveXdcodeModelBinding(ctx, catalogCmd, taskHome, model)
		if err != nil {
			taskLog.Warn("xdcode session model binding check unavailable; continuing existing resume behavior",
				"provider", provider,
				"model", model,
				"reason", err,
			)
			return sessionModelFingerprint{}, false
		}
		binding.ResolvedModel = underlyingProvider + "/" + underlyingModel
	}
	return binding, true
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
	case f.OpenclawModelOverride != other.OpenclawModelOverride:
		return "openclaw_model_override"
	case f.CustomArgsDigest != other.CustomArgsDigest:
		return "custom_args"
	default:
		return ""
	}
}

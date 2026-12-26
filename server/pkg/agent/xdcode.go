package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func XdcodeUserHome(userHome string) string {
	if xdcodeHome := strings.TrimSpace(os.Getenv("XDCODE_HOME")); xdcodeHome != "" {
		return xdcodeHome
	}
	return filepath.Join(userHome, ".xdcode")
}

type xdcodeCatalogModel struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Model         string   `json:"model"`
	Provider      string   `json:"provider"`
	Compatibility string   `json:"compatibility"`
	DefaultEffort string   `json:"default_reasoning_effort"`
	Efforts       []string `json:"reasoning_efforts"`
}

func readXdcodeCatalog(ctx context.Context, runtimeCmd Command, taskHome string) ([]xdcodeCatalogModel, error) {
	if runtimeCmd.Path == "" {
		runtimeCmd.Path = "xdcode"
	}
	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := runtimeCmd.exec(probeCtx, "models", "list", "--json")
	if taskHome != "" {
		cmd.Env = append(cmd.Environ(), "XDCODE_HOME="+taskHome)
	}
	hideAgentWindow(cmd)
	stdout, err := outputOwned(cmd, runtimeCmd.logger)
	if err != nil {
		return nil, fmt.Errorf("xdcode models list: %w", err)
	}
	var catalog struct {
		Models []xdcodeCatalogModel `json:"models"`
	}
	if err := json.Unmarshal(stdout, &catalog); err != nil || catalog.Models == nil {
		return nil, fmt.Errorf("xdcode models list returned an invalid catalog")
	}
	return catalog.Models, nil
}

func (model xdcodeCatalogModel) selectable() bool {
	return model.ID != "" && model.Model != "" && model.Provider != "" && model.Compatibility != "incompatible"
}

func discoverXdcodeModels(ctx context.Context, runtimeCmd Command) ([]Model, error) {
	catalog, err := readXdcodeCatalog(ctx, runtimeCmd, "")
	if err != nil {
		return nil, err
	}
	models := make([]Model, 0, len(catalog))
	for _, entry := range catalog {
		if !entry.selectable() {
			continue
		}
		label := entry.Name
		if label == "" {
			label = entry.Model
		}
		model := Model{ID: entry.ID, Label: label, Provider: entry.Provider}
		if len(entry.Efforts) > 0 {
			levels := make([]ThinkingLevel, 0, len(entry.Efforts))
			for _, effort := range entry.Efforts {
				levels = append(levels, ThinkingLevel{Value: effort, Label: effort})
			}
			model.Thinking = &ModelThinking{SupportedLevels: levels, DefaultLevel: entry.DefaultEffort}
		}
		models = append(models, model)
	}
	return models, nil
}

func resolveXdcodeModel(ctx context.Context, runtimeCmd Command, taskHome, id string) (*xdcodeCatalogModel, error) {
	if id == "" {
		return nil, nil
	}
	catalog, err := readXdcodeCatalog(ctx, runtimeCmd, taskHome)
	if err != nil {
		return nil, err
	}
	for _, entry := range catalog {
		if entry.ID == id && entry.selectable() {
			return &entry, nil
		}
	}
	return nil, fmt.Errorf("xdcode model %q is unavailable in the configured model catalog", id)
}

// XdcodeModelBinding is the catalog selection resolved for one xdcode run.
// The daemon resolves it once before the session-model gate and hands the same
// selection to execution so comparison, thread settings, and persistence all
// use one catalog read.
type XdcodeModelBinding struct {
	CatalogID     string
	Provider      string
	Model         string
	DefaultEffort string
}

// ResolveXdcodeModelSelection resolves an xdcode catalog id to the complete
// selection the app-server thread is bound to.
func ResolveXdcodeModelSelection(ctx context.Context, runtimeCmd Command, taskHome, id string) (*XdcodeModelBinding, error) {
	entry, err := resolveXdcodeModel(ctx, runtimeCmd, taskHome, id)
	if err != nil || entry == nil {
		return nil, err
	}
	return &XdcodeModelBinding{
		CatalogID:     entry.ID,
		Provider:      entry.Provider,
		Model:         entry.Model,
		DefaultEffort: entry.DefaultEffort,
	}, nil
}

// ResolveXdcodeModelBinding resolves an xdcode catalog id to the underlying
// provider and model that the app-server thread is bound to.
func ResolveXdcodeModelBinding(ctx context.Context, runtimeCmd Command, taskHome, id string) (provider, model string, err error) {
	binding, err := ResolveXdcodeModelSelection(ctx, runtimeCmd, taskHome, id)
	if err != nil || binding == nil {
		return "", "", err
	}
	return binding.Provider, binding.Model, nil
}

// ThreadSettings builds the thread/settings/update payload that applies this
// catalog selection to a thread.
func (binding XdcodeModelBinding) ThreadSettings(threadID, effort string) map[string]any {
	if effort == "" {
		effort = binding.DefaultEffort
	}
	return map[string]any{
		"threadId": threadID,
		"catalogSelection": map[string]any{
			"catalogId": binding.CatalogID,
			"provider":  binding.Provider,
			"model":     binding.Model,
			"effort":    nilIfEmpty(effort),
			"mode":      "default",
		},
	}
}

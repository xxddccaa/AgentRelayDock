package handler

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type runtimeModelPricing struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cache_read"`
	CacheWrite float64 `json:"cache_write"`
	SourceURL  string  `json:"source_url"`
}

func (h *Handler) manageRuntimeModelPricing(w http.ResponseWriter, r *http.Request, tool string, args map[string]json.RawMessage) {
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, managementString(args, "runtime_id"))
	if !ok {
		return
	}
	if tool == "runtime_model_pricing_list" {
		writeJSON(w, http.StatusOK, json.RawMessage(runtime.ModelPricing))
		return
	}
	model := managementString(args, "model")
	if strings.TrimSpace(model) != model || strings.ContainsRune(model, 0) || len(model) > 256 {
		writeError(w, http.StatusBadRequest, "invalid model ID")
		return
	}
	var updated int64
	var err error
	var pricing *runtimeModelPricing
	if tool == "runtime_model_pricing_set" {
		pricing = new(runtimeModelPricing)
		if json.NewDecoder(r.Body).Decode(pricing) != nil {
			writeError(w, http.StatusBadRequest, "invalid model pricing")
			return
		}
		source, parseErr := url.ParseRequestURI(pricing.SourceURL)
		if parseErr != nil || source.Hostname() == "" || source.User != nil || (source.Scheme != "https" && source.Scheme != "http") || len(pricing.SourceURL) > 2048 {
			writeError(w, http.StatusBadRequest, "source_url must be an HTTP(S) URL without credentials")
			return
		}
		payload, marshalErr := json.Marshal(pricing)
		if marshalErr != nil {
			writeError(w, http.StatusBadRequest, "invalid model pricing")
			return
		}
		updated, err = h.Queries.SetRuntimeModelPricing(r.Context(), db.SetRuntimeModelPricingParams{
			RuntimeID: runtime.ID, WorkspaceID: runtime.WorkspaceID, Model: model, Pricing: payload,
		})
	} else {
		updated, err = h.Queries.RemoveRuntimeModelPricing(r.Context(), db.RemoveRuntimeModelPricingParams{
			RuntimeID: runtime.ID, WorkspaceID: runtime.WorkspaceID, Model: model,
		})
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update runtime model pricing")
		return
	}
	if updated == 0 {
		writeError(w, http.StatusNotFound, "runtime not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"runtime_id": uuidToString(runtime.ID), "model": model, "pricing": pricing})
}

func readRuntimeModelPricing(runtime db.AgentRuntime) map[string]*runtimeModelPricing {
	var pricing map[string]*runtimeModelPricing
	_ = json.Unmarshal(runtime.ModelPricing, &pricing)
	return pricing
}

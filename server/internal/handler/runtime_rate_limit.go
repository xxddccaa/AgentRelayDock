package handler

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Runtime rate limits (MUL-9427). While a task runs, the daemon forwards the
// subscription rate-limit state the agent CLI reports for its account (Claude
// Code's 5-hour / weekly windows, Codex's primary / secondary windows) and the
// server keeps the newest snapshot per runtime. Members who may read the
// runtime see it on the runtime pages.

const (
	maxRateLimitBodyBytes  = 32 << 10
	maxRateLimitWindows    = 16
	maxRateLimitString     = 64
	maxRateLimitPercent    = 1000
	maxRateLimitWindowMins = 366 * 24 * 60
	// rateLimitClockSkew bounds how far in the future a daemon's observation
	// time may sit before it is pulled back to the server clock, so a fast
	// daemon clock cannot pin a snapshot no later report can replace.
	rateLimitClockSkew = 5 * time.Minute
)

var rateLimitWindowKinds = map[string]bool{
	"session":       true,
	"weekly":        true,
	"weekly_opus":   true,
	"weekly_sonnet": true,
	"other":         true,
}

var rateLimitStatuses = map[string]bool{
	"":         true,
	"allowed":  true,
	"warning":  true,
	"rejected": true,
}

// runtimeRateLimitSnapshot is the stored shape. Decoding into it drops any
// field this server does not know, so the column only holds what readers
// are built for.
type runtimeRateLimitSnapshot struct {
	PlanType   string                   `json:"plan_type,omitempty"`
	Status     string                   `json:"status,omitempty"`
	Windows    []runtimeRateLimitWindow `json:"windows"`
	Credits    *runtimeRateLimitCredits `json:"credits,omitempty"`
	ObservedAt time.Time                `json:"observed_at"`
}

type runtimeRateLimitWindow struct {
	Kind          string     `json:"kind"`
	UsedPercent   *float64   `json:"used_percent,omitempty"`
	WindowMinutes int64      `json:"window_minutes,omitempty"`
	ResetsAt      *time.Time `json:"resets_at,omitempty"`
	Status        string     `json:"status,omitempty"`
}

type runtimeRateLimitCredits struct {
	HasCredits bool   `json:"has_credits"`
	Unlimited  bool   `json:"unlimited"`
	Balance    string `json:"balance,omitempty"`
}

// normalize validates a daemon report in place. Windows of a kind this server
// cannot label are dropped rather than rejected, so a newer daemon that learns
// a new window still reports the ones this server understands.
func (s *runtimeRateLimitSnapshot) normalize(now time.Time) bool {
	if s.ObservedAt.IsZero() || len(s.Windows) > maxRateLimitWindows {
		return false
	}
	if len(s.PlanType) > maxRateLimitString || !rateLimitStatuses[s.Status] {
		return false
	}
	if s.Credits != nil && len(s.Credits.Balance) > maxRateLimitString {
		return false
	}
	if s.ObservedAt.After(now.Add(rateLimitClockSkew)) {
		s.ObservedAt = now
	}
	s.ObservedAt = s.ObservedAt.UTC()
	windows := make([]runtimeRateLimitWindow, 0, len(s.Windows))
	for _, w := range s.Windows {
		if !rateLimitWindowKinds[w.Kind] {
			continue
		}
		if !rateLimitStatuses[w.Status] || w.WindowMinutes < 0 || w.WindowMinutes > maxRateLimitWindowMins {
			return false
		}
		if w.UsedPercent != nil {
			v := *w.UsedPercent
			if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > maxRateLimitPercent {
				return false
			}
		}
		if w.ResetsAt != nil {
			reset := w.ResetsAt.UTC()
			w.ResetsAt = &reset
		}
		windows = append(windows, w)
	}
	s.Windows = windows
	return true
}

// ReportTaskRateLimits stores the rate-limit snapshot the daemon observed
// while running a task, as the latest state of that task's runtime.
func (h *Handler) ReportTaskRateLimits(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRateLimitBodyBytes)
	task, workspaceID, ok := h.requireDaemonTaskAccessWithWorkspace(w, r, chi.URLParam(r, "taskId"))
	if !ok {
		return
	}
	if !task.RuntimeID.Valid {
		writeError(w, http.StatusConflict, "task has no runtime")
		return
	}

	var req struct {
		RateLimits *runtimeRateLimitSnapshot `json:"rate_limits"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.RateLimits == nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if !req.RateLimits.normalize(time.Now()) {
		writeError(w, http.StatusBadRequest, "invalid rate limits")
		return
	}
	stored, err := json.Marshal(req.RateLimits)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to encode rate limits")
		return
	}
	if err := h.Queries.UpsertRuntimeRateLimit(r.Context(), db.UpsertRuntimeRateLimitParams{
		RuntimeID:   task.RuntimeID,
		WorkspaceID: parseUUID(workspaceID),
		Snapshot:    stored,
		ObservedAt:  pgtype.Timestamptz{Time: req.RateLimits.ObservedAt, Valid: true},
	}); err != nil {
		slog.Warn("store runtime rate limits failed", "task_id", uuidToString(task.ID), "runtime_id", uuidToString(task.RuntimeID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to store rate limits")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// GetRuntimeRateLimits returns a runtime's latest rate-limit snapshot to a
// member who may read the runtime. A runtime that has not reported one (no
// task yet, an older daemon, an API-key account, or a CLI that reports no
// limits) answers 200 with null so the page can say so without an error.
func (h *Handler) GetRuntimeRateLimits(w http.ResponseWriter, r *http.Request) {
	rt, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	row, err := h.Queries.GetRuntimeRateLimit(r.Context(), rt.ID)
	if err != nil {
		if isNotFound(err) {
			writeJSON(w, http.StatusOK, map[string]any{"rate_limits": nil})
			return
		}
		if writeQueryCancellation(w, r, err) {
			return
		}
		slog.Warn("load runtime rate limits failed", "runtime_id", uuidToString(rt.ID), "error", err)
		writeError(w, http.StatusInternalServerError, "failed to load rate limits")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rate_limits": json.RawMessage(row.Snapshot)})
}

const (
	// runtimeRateLimitHighWatermarkPct marks an unexpired rate-limit window as
	// near-exhausted for health reporting and failover backup filtering.
	runtimeRateLimitHighWatermarkPct = 85.0

	listRuntimeRateLimitsSQL = `
SELECT runtime_id, snapshot, observed_at
FROM runtime_rate_limit
WHERE runtime_id = ANY($1::uuid[])
`
)

type runtimeRateLimitSummary struct {
	Status      string
	UsedPercent *float64
	ResetsAt    *time.Time
	RateLimited bool
	HighUsage   bool
}

func (s runtimeRateLimitSummary) resetsAtRFC3339() string {
	if s.ResetsAt == nil {
		return ""
	}
	return s.ResetsAt.UTC().Format(time.RFC3339)
}

func (s runtimeRateLimitSummary) resetsAtPtr() *string {
	if s.ResetsAt == nil {
		return nil
	}
	formatted := s.ResetsAt.UTC().Format(time.RFC3339)
	return &formatted
}

// hasExplicitRejectedWindow reports whether any window in the snapshot
// (including already-expired ones) carries an explicit status="rejected".
// When present, snapshot-level "rejected" belongs to those windows and must
// not be inherited onto sibling empty-status windows such as Claude Code's
// unifiedWindows weekly entry.
func hasExplicitRejectedWindow(windows []runtimeRateLimitWindow) bool {
	for _, w := range windows {
		if w.Status == "rejected" {
			return true
		}
	}
	return false
}

func windowInheritsRejected(snapStatus string, hasExplicitRejected bool, w runtimeRateLimitWindow) bool {
	if snapStatus != "rejected" || hasExplicitRejected || w.Status != "" {
		return false
	}
	return w.UsedPercent == nil || *w.UsedPercent >= 100
}

// summarizeRuntimeRateLimit reduces a runtime's latest snapshot at now into
// health/failover flags. Windows whose resets_at is in the past are ignored so
// recovered runtimes stop appearing rejected or near-exhausted.
func summarizeRuntimeRateLimit(snap runtimeRateLimitSnapshot, now time.Time) runtimeRateLimitSummary {
	hasExplicitRejected := hasExplicitRejectedWindow(snap.Windows)
	var (
		hasWindowWithExpiry             bool
		hasUnexpiredWindow              bool
		hasUnexpiredInheritableRejected bool
		maxUsedPct                      *float64
		latestRejectedReset             *time.Time
		highUsageReset                  *time.Time
		highUsagePct                    float64
		anyReset                        *time.Time
		windowRejected                  bool
		windowHighUsage                 bool
	)

	for _, w := range snap.Windows {
		if w.ResetsAt != nil {
			hasWindowWithExpiry = true
			if !w.ResetsAt.After(now) {
				continue
			}
		}
		hasUnexpiredWindow = true

		var resetCopy *time.Time
		if w.ResetsAt != nil {
			t := w.ResetsAt.UTC()
			resetCopy = &t
			if anyReset == nil || t.After(*anyReset) {
				anyReset = resetCopy
			}
		}

		if w.UsedPercent != nil {
			v := *w.UsedPercent
			if maxUsedPct == nil || v > *maxUsedPct {
				val := v
				maxUsedPct = &val
			}
			if v >= runtimeRateLimitHighWatermarkPct {
				windowHighUsage = true
				if highUsageReset == nil || v > highUsagePct || (v == highUsagePct && resetCopy != nil && resetCopy.After(*highUsageReset)) {
					if resetCopy != nil {
						highUsageReset = resetCopy
					}
					highUsagePct = v
				}
			}
		}

		if w.Status == "rejected" {
			windowRejected = true
			if resetCopy != nil && (latestRejectedReset == nil || resetCopy.After(*latestRejectedReset)) {
				latestRejectedReset = resetCopy
			}
		} else if windowInheritsRejected(snap.Status, hasExplicitRejected, w) {
			hasUnexpiredInheritableRejected = true
			if resetCopy != nil && (latestRejectedReset == nil || resetCopy.After(*latestRejectedReset)) {
				latestRejectedReset = resetCopy
			}
		}
	}

	rateLimited := windowRejected || (snap.Status == "rejected" && (len(snap.Windows) == 0 || hasUnexpiredInheritableRejected))

	summary := runtimeRateLimitSummary{
		UsedPercent: maxUsedPct,
		RateLimited: rateLimited,
		HighUsage:   windowHighUsage,
	}

	switch {
	case rateLimited:
		summary.Status = "rejected"
		if latestRejectedReset != nil {
			summary.ResetsAt = latestRejectedReset
		} else {
			summary.ResetsAt = anyReset
		}
	case windowHighUsage:
		summary.Status = "warning"
		if highUsageReset != nil {
			summary.ResetsAt = highUsageReset
		} else {
			summary.ResetsAt = anyReset
		}
	case snap.Status != "rejected" && (!hasWindowWithExpiry || hasUnexpiredWindow):
		summary.Status = snap.Status
		summary.ResetsAt = anyReset
	}

	return summary
}

// activeRateLimitResetAt returns the latest future reset time across windows
// that are currently rejected or exhausted (used_percent >= 100), ignoring
// healthy background windows such as a partially used weekly quota.
func activeRateLimitResetAt(snap runtimeRateLimitSnapshot, now time.Time) time.Time {
	hasExplicitRejected := hasExplicitRejectedWindow(snap.Windows)
	var latest time.Time
	for _, w := range snap.Windows {
		if w.ResetsAt == nil || !w.ResetsAt.After(now) {
			continue
		}
		exhausted := w.UsedPercent != nil && *w.UsedPercent >= 100
		rejected := w.Status == "rejected" || windowInheritsRejected(snap.Status, hasExplicitRejected, w)
		if !rejected && !exhausted {
			continue
		}
		t := w.ResetsAt.UTC()
		if t.After(latest) {
			latest = t
		}
	}
	return latest
}

func (h *Handler) queryRuntimeRateLimitSummaries(ctx context.Context, runtimeIDs []pgtype.UUID, now time.Time) (map[string]runtimeRateLimitSummary, error) {
	out := make(map[string]runtimeRateLimitSummary)
	if len(runtimeIDs) == 0 {
		return out, nil
	}
	rows, err := h.DB.Query(ctx, listRuntimeRateLimitsSQL, runtimeIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var (
			runtimeID  pgtype.UUID
			raw        []byte
			observedAt pgtype.Timestamptz
		)
		if err := rows.Scan(&runtimeID, &raw, &observedAt); err != nil {
			return nil, err
		}
		var snap runtimeRateLimitSnapshot
		if err := json.Unmarshal(raw, &snap); err != nil {
			slog.Warn("decode runtime rate limit snapshot failed", "runtime_id", uuidToString(runtimeID), "error", err)
			continue
		}
		if observedAt.Valid && snap.ObservedAt.IsZero() {
			snap.ObservedAt = observedAt.Time
		}
		out[uuidToString(runtimeID)] = summarizeRuntimeRateLimit(snap, now)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

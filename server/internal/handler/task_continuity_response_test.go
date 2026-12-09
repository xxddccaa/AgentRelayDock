package handler

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func continuityTestTask() db.AgentTaskQueue {
	return db.AgentTaskQueue{
		Status:                "completed",
		SessionID:             pgtype.Text{String: "sess-abc123", Valid: true},
		ForceFreshSession:     true,
		WorkflowStep:          pgtype.Text{String: "review", Valid: true},
		SessionRolloutMissing: true,
		RetiredSessionID:      pgtype.Text{String: "sess-old", Valid: true},
	}
}

func TestTaskToResponseExposesSessionContinuity(t *testing.T) {
	resp := taskToResponse(continuityTestTask(), "ws")
	if resp.SessionID != "sess-abc123" || resp.WorkflowStep != "review" ||
		!resp.SessionRolloutMissing || resp.RetiredSessionID != "sess-old" {
		t.Fatalf("continuity fields not mapped: %+v", resp)
	}
}

func TestTaskToResponseOmitsEmptySessionContinuity(t *testing.T) {
	raw, err := json.Marshal(taskToResponse(db.AgentTaskQueue{Status: "queued"}, "ws"))
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"session_id", "session_mode", "force_fresh_session", "workflow_step", "session_rollout_missing", "retired_session_id"} {
		if _, ok := wire[key]; ok {
			t.Errorf("%s must be omitted when unset", key)
		}
	}
}

func TestTaskContinuitySessionMode(t *testing.T) {
	someRerun := pgtype.UUID{Bytes: [16]byte{1}, Valid: true}
	someRetry := pgtype.UUID{Bytes: [16]byte{2}, Valid: true}
	text := func(v string) pgtype.Text { return pgtype.Text{String: v, Valid: v != ""} }
	for _, tc := range []struct {
		name string
		task db.AgentTaskQueue
		want string
	}{
		{"cold start is unknown", db.AgentTaskQueue{}, ""},
		{"queued resumed rerun before claim is unknown", db.AgentTaskQueue{
			RerunOfTaskID: someRerun, ForceFreshSession: true, Context: []byte(`{}`),
		}, ""},
		{"claimed resume", db.AgentTaskQueue{
			RerunOfTaskID: someRerun, ForceFreshSession: true,
			Context: []byte(`{"claimed_prior_session":true}`),
		}, "resumed"},
		{"claim found nothing resumable", db.AgentTaskQueue{
			RerunOfTaskID: someRerun, ForceFreshSession: true,
			Context: []byte(`{"claimed_prior_session":false}`),
		}, "fresh"},
		{"explicit fresh rerun before claim", db.AgentTaskQueue{
			RerunOfTaskID: someRerun, ForceFreshSession: true, Context: []byte(`{"fresh_rerun":true}`),
		}, "fresh"},
		{"forced fresh without lineage", db.AgentTaskQueue{ForceFreshSession: true}, "fresh"},
		{"forced fresh retry is not evidence", db.AgentTaskQueue{ForceFreshSession: true, RetryOfTaskID: someRetry}, ""},
		{"rollout missing alone is unknown", db.AgentTaskQueue{SessionRolloutMissing: true, Context: []byte(`{}`)}, ""},
		{"rollout missing on an explicit fresh rerun", db.AgentTaskQueue{
			SessionRolloutMissing: true, RerunOfTaskID: someRerun, ForceFreshSession: true,
			Context: []byte(`{"fresh_rerun":true}`),
		}, "fresh"},
		{"retired without a new session is unknown", db.AgentTaskQueue{
			RetiredSessionID: text("old-session"), SessionID: text("old-session"),
		}, ""},
		{"resume failed and a new session ran", db.AgentTaskQueue{
			RerunOfTaskID: someRerun, ForceFreshSession: true, Context: []byte(`{"claimed_prior_session":true}`),
			RetiredSessionID: text("old-session"), SessionID: text("new-session"),
		}, "fresh"},
		{"retired with no session recorded yet", db.AgentTaskQueue{
			RetiredSessionID: text("old-session"), Context: []byte(`{"claimed_prior_session":true}`),
		}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := taskToResponse(tc.task, "ws").SessionMode; got != tc.want {
				t.Fatalf("session_mode = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestSanitizeSessionDisplayID(t *testing.T) {
	for _, opaque := range []string{"", "0b8f2c1e-7d4a-4f3e-9a21-5c6d7e8f9a0b", "thread_01HZX", "sess-abc123"} {
		if got := sanitizeSessionDisplayID(opaque); got != opaque {
			t.Errorf("opaque id %q changed to %q", opaque, got)
		}
	}
	for _, path := range []string{
		"/Users/alice/.pi/sessions/2026-12-09_abc.jsonl",
		`C:\Users\alice\.pi\sessions\abc.jsonl`,
		`d:relative.jsonl`,
		`sessions\abc.jsonl`,
	} {
		got := sanitizeSessionDisplayID(path)
		if !strings.HasPrefix(got, "sess-") || len(got) != len("sess-")+12 || strings.ContainsAny(got, `/\:`) || strings.Contains(got, "alice") {
			t.Errorf("path %q leaked or malformed: %q", path, got)
		}
		if again := sanitizeSessionDisplayID(path); again != got {
			t.Errorf("token for %q is not deterministic", path)
		}
	}
	if sanitizeSessionDisplayID("/a/one.jsonl") == sanitizeSessionDisplayID("/a/two.jsonl") {
		t.Error("distinct paths must map to distinct tokens")
	}
}

func TestTaskToResponseNeverExposesSessionPaths(t *testing.T) {
	task := db.AgentTaskQueue{
		SessionID:        pgtype.Text{String: "/Users/alice/.pi/s/abc.jsonl", Valid: true},
		RetiredSessionID: pgtype.Text{String: `C:\Users\alice\.pi\s\old.jsonl`, Valid: true},
	}
	raw, err := json.Marshal(taskToResponse(task, "ws"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "alice") {
		t.Fatalf("response leaked a session path: %s", raw)
	}
}

func TestRestrictedTaskResponseWithholdsSessionContinuity(t *testing.T) {
	task := continuityTestTask()
	task.RerunOfTaskID = pgtype.UUID{Bytes: [16]byte{1}, Valid: true}
	task.Context = []byte(`{"fresh_rerun":true}`)
	full := taskToResponse(task, "ws")
	if full.SessionMode != "fresh" {
		t.Fatalf("precondition: full response session_mode = %q", full.SessionMode)
	}
	restricted := restrictedTaskResponse(full)
	if !restricted.Restricted {
		t.Fatal("expected restricted response")
	}
	raw, err := json.Marshal(restricted)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"session_id", "session_mode", "workflow_step", "session_rollout_missing", "retired_session_id", "branch_name", "work_dir", "relative_work_dir"} {
		if _, ok := wire[key]; ok {
			t.Errorf("restricted response leaked %s", key)
		}
	}
}

package handler

import (
	"encoding/json"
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
	if resp.SessionID != "sess-abc123" || !resp.ForceFreshSession || resp.WorkflowStep != "review" ||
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
	for _, key := range []string{"session_id", "force_fresh_session", "workflow_step", "session_rollout_missing", "retired_session_id"} {
		if _, ok := wire[key]; ok {
			t.Errorf("%s must be omitted when unset", key)
		}
	}
}

func TestRestrictedTaskResponseWithholdsSessionContinuity(t *testing.T) {
	restricted := restrictedTaskResponse(taskToResponse(continuityTestTask(), "ws"))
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
	for _, key := range []string{"session_id", "force_fresh_session", "workflow_step", "session_rollout_missing", "retired_session_id", "branch_name", "work_dir", "relative_work_dir"} {
		if _, ok := wire[key]; ok {
			t.Errorf("restricted response leaked %s", key)
		}
	}
}

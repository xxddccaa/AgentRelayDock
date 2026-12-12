package daemon

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/issuerelay"
)

// The relay identity reaches the worktree layer only if runTask passes it on,
// and the read-only rule is what keeps a review pass off the coder's branch.
// Both are asserted here rather than through a full task run, which would need
// a server to dispatch it.
func TestLocalWorktreeParamsForRelayTask(t *testing.T) {
	t.Parallel()

	const path = "/tmp/project"
	cases := []struct {
		name     string
		stage    string
		runID    string
		readOnly bool
	}{
		{name: "coding delivers", stage: issuerelay.StageCoding, runID: "run-1"},
		{name: "reviewing only reads", stage: issuerelay.StageReviewing, runID: "run-1", readOnly: true},
		{name: "b1 arbitration only reads", stage: issuerelay.StageB1Pending, runID: "run-1", readOnly: true},
		{name: "full test delivers", stage: issuerelay.StageFullTesting, runID: "run-1"},
		{name: "b2 blocked delivers", stage: issuerelay.StageB2Blocked, runID: "run-1"},
		{name: "a non-relay task is writable", stage: "", runID: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			task := Task{RelayRunID: tc.runID, RelayStage: tc.stage}
			params := localWorktreeParamsForTask(task, path)
			if params == nil {
				t.Fatal("params = nil")
			}
			if params.LocalPath != path {
				t.Errorf("LocalPath = %q, want %q", params.LocalPath, path)
			}
			if params.RelayRunID != tc.runID {
				t.Errorf("RelayRunID = %q, want %q", params.RelayRunID, tc.runID)
			}
			if params.ReadOnly != tc.readOnly {
				t.Errorf("ReadOnly = %t for stage %q, want %t", params.ReadOnly, tc.stage, tc.readOnly)
			}
		})
	}
}

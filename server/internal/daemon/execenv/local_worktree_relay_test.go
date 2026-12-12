package execenv

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const (
	relayRunOne = "aaaaaaaa-1111-2222-3333-444444444444"
	relayRunTwo = "bbbbbbbb-1111-2222-3333-444444444444"
)

// relayTurn describes one dispatched stage of a relay run: which run it
// belongs to, which role's agent runs it, and whether it may deliver.
type relayTurn struct {
	runID     string
	agentName string
	taskID    string
	readOnly  bool
}

// prepareRelayTurn prepares one relay stage against a fixed issue key.
//
// Every stage gets a different agent and task id — that is the whole situation
// the feature exists for — while the conversation (workspace, issue) stays put.
func prepareRelayTurn(t *testing.T, localPath, conversationKey string, turn relayTurn) *LocalWorktree {
	t.Helper()
	wt, err := PrepareLocalWorktree(LocalWorktreeParams{
		LocalPath:       localPath,
		EnvRoot:         t.TempDir(),
		AgentName:       turn.agentName,
		TaskID:          turn.taskID,
		ConversationKey: conversationKey,
		WorkspaceID:     testBranchOwner.WorkspaceID,
		// The agent on duty is deliberately NOT the branch owner for a relay
		// task; the run is.
		AgentID:        testBranchOwner.AgentID,
		ConversationID: testBranchOwner.ConversationID,
		RelayRunID:     turn.runID,
		ReadOnly:       turn.readOnly,
	}, worktreeTestLogger())
	if err != nil {
		t.Fatalf("PrepareLocalWorktree(%s/%s): %v", turn.agentName, turn.taskID, err)
	}
	return wt
}

// One issue, four stages, four different agents on one branch: the coder
// commits, the reviewer and the lead must both stand on that commit, and the
// coder's next round must continue from the same place.
func TestRelayStagesShareOneBranchAcrossRoles(t *testing.T) {
	t.Parallel()
	repo := newTestRepo(t)
	const key = "AGEN-38"

	coder1 := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunOne, agentName: "coder-agent", taskID: turnOneTask})
	if coder1.Branch != "relay/agen-38" {
		t.Fatalf("coder round 1 branch = %q, want relay/agen-38", coder1.Branch)
	}
	if coder1.Continued {
		t.Error("coder round 1 reports Continued = true; there was nothing to continue")
	}
	writeFile(t, filepath.Join(coder1.WorkDir, "coder-r1.txt"), "round one work\n")
	finalizeOK(t, coder1)
	coderTip := gitRun(t, repo, "rev-parse", "relay/agen-38")

	// The reviewer runs as a different agent and must land on the coder's
	// branch, not on a branch of its own forked from HEAD.
	reviewer := prepareRelayTurn(t, repo, key, relayTurn{
		runID: relayRunOne, agentName: "reviewer-agent", taskID: turnTwoTask, readOnly: true,
	})
	if reviewer.Branch != "relay/agen-38" {
		t.Fatalf("reviewer branch = %q, want the coder's branch relay/agen-38", reviewer.Branch)
	}
	if !reviewer.Continued {
		t.Fatal("reviewer reports Continued = false; it read a tree without the coder's commits")
	}
	if reviewer.BaseCommit != coderTip {
		t.Errorf("reviewer base = %s, want the coder's tip %s", reviewer.BaseCommit, coderTip)
	}
	if got := readFile(t, filepath.Join(reviewer.WorkDir, "coder-r1.txt")); got != "round one work\n" {
		t.Errorf("reviewer cannot see the coder's work: %q", got)
	}
	if outcome := finalizeOK(t, reviewer); outcome.Branch != "relay/agen-38" {
		t.Errorf("reviewer outcome branch = %q, want relay/agen-38", outcome.Branch)
	}

	// The lead's B1 arbitration is the second read-only stage.
	lead := prepareRelayTurn(t, repo, key, relayTurn{
		runID: relayRunOne, agentName: "lead-agent", taskID: turnThreeTask, readOnly: true,
	})
	if lead.Branch != "relay/agen-38" || !lead.Continued {
		t.Fatalf("lead branch = %q continued = %v, want relay/agen-38 continued", lead.Branch, lead.Continued)
	}
	if got := readFile(t, filepath.Join(lead.WorkDir, "coder-r1.txt")); got != "round one work\n" {
		t.Errorf("lead cannot see the coder's work: %q", got)
	}
	finalizeOK(t, lead)

	// The coder's second round continues the same line and its work reaches
	// the same branch.
	coder2 := prepareRelayTurn(t, repo, key, relayTurn{
		runID: relayRunOne, agentName: "coder-agent", taskID: "11112222-3333-4444-5555-dddddddddddd",
	})
	if coder2.Branch != "relay/agen-38" || !coder2.Continued {
		t.Fatalf("coder round 2 branch = %q continued = %v, want relay/agen-38 continued", coder2.Branch, coder2.Continued)
	}
	writeFile(t, filepath.Join(coder2.WorkDir, "coder-r2.txt"), "round two work\n")
	finalizeOK(t, coder2)

	for file, want := range map[string]string{"coder-r1.txt": "round one work", "coder-r2.txt": "round two work"} {
		if got := gitRun(t, repo, "show", "relay/agen-38:"+file); got != want {
			t.Errorf("%s on relay/agen-38 = %q, want %q", file, got, want)
		}
	}
	// One branch for the run, not one per role.
	if branches := gitRun(t, repo, "branch", "--list", "relay/*"); strings.Count(branches, "relay/") != 1 {
		t.Errorf("relay run produced more than one branch:\n%s", branches)
	}
}

// A read-only stage's scratch must never reach the coder's branch. Reviewers
// and the lead legitimately leave temp files and half-finished edits behind;
// committing those onto the shared branch hands the next coder turn junk as
// delivered work.
func TestRelayReadOnlyStageDoesNotAppendToTheBranch(t *testing.T) {
	t.Parallel()
	repo := newTestRepo(t)
	const key = "AGEN-38"

	coder := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunOne, agentName: "coder-agent", taskID: turnOneTask})
	writeFile(t, filepath.Join(coder.WorkDir, "coder.txt"), "coder work\n")
	finalizeOK(t, coder)
	tipBefore := gitRun(t, repo, "rev-parse", "relay/agen-38")
	countBefore := gitRun(t, repo, "rev-list", "--count", "relay/agen-38")

	reviewer := prepareRelayTurn(t, repo, key, relayTurn{
		runID: relayRunOne, agentName: "reviewer-agent", taskID: turnTwoTask, readOnly: true,
	})
	// Exactly what a review pass leaves: an untracked scratch file and a
	// modification to a tracked one.
	writeFile(t, filepath.Join(reviewer.WorkDir, "review-notes.tmp"), "scratch\n")
	writeFile(t, filepath.Join(reviewer.WorkDir, "tracked.txt"), "reviewer edited this by accident\n")

	outcome := finalizeOK(t, reviewer)

	if got := gitRun(t, repo, "rev-parse", "relay/agen-38"); got != tipBefore {
		t.Errorf("read-only stage moved the branch: tip = %s, want the coder's %s", got, tipBefore)
	}
	if got := gitRun(t, repo, "rev-list", "--count", "relay/agen-38"); got != countBefore {
		t.Errorf("read-only stage added commits: count = %s, want %s", got, countBefore)
	}
	// The branch is still there — it carries the coder's work and the next
	// round continues it.
	if outcome.Branch != "relay/agen-38" {
		t.Errorf("read-only outcome branch = %q, want relay/agen-38 kept", outcome.Branch)
	}
	if got := readFile(t, filepath.Join(repo, "tracked.txt")); got != "original\n" {
		t.Errorf("read-only stage reached the user's tree: %q", got)
	}
	// Its scratch is reclaimed with the worktree, and no leftover ref offers it
	// back as something to recover.
	if _, err := os.Stat(reviewer.Path); !os.IsNotExist(err) {
		t.Errorf("worktree directory survived finalize: %v", err)
	}
	if list := gitRun(t, repo, "worktree", "list"); strings.Contains(list, reviewer.Path) {
		t.Errorf("worktree still registered after finalize:\n%s", list)
	}
	if refs := gitRun(t, repo, "for-each-ref", "--format=%(refname)", "refs/multica/leftovers/"); strings.Contains(refs, "relay") {
		t.Errorf("read-only scratch was saved as a leftover ref:\n%s", refs)
	}
}

// Two relay runs on the same repository — two issues being worked at once —
// must not share a worktree, a branch or a lock.
func TestRelayConcurrentRunsStayIsolated(t *testing.T) {
	t.Parallel()
	repo := newTestRepo(t)

	turns := []struct {
		key  string
		run  string
		task string
		file string
	}{
		{key: "AGEN-38", run: relayRunOne, task: turnOneTask, file: "issue-one.txt"},
		{key: "AGEN-39", run: relayRunTwo, task: turnTwoTask, file: "issue-two.txt"},
	}
	type prepared struct {
		key  string
		file string
		wt   *LocalWorktree
	}
	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		done []prepared
		errs []error
	)
	for _, turn := range turns {
		wg.Add(1)
		go func() {
			defer wg.Done()
			wt, err := PrepareLocalWorktree(LocalWorktreeParams{
				LocalPath:       repo,
				EnvRoot:         t.TempDir(),
				AgentName:       "coder-agent",
				TaskID:          turn.task,
				ConversationKey: turn.key,
				WorkspaceID:     testBranchOwner.WorkspaceID,
				AgentID:         testBranchOwner.AgentID,
				ConversationID:  turn.key, // different issue, different conversation
				RelayRunID:      turn.run,
			}, worktreeTestLogger())
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs = append(errs, err)
				return
			}
			// Pair each result with ITS turn: goroutines finish in any order,
			// so indexing done[] by position would compare the wrong pair.
			done = append(done, prepared{key: turn.key, file: turn.file, wt: wt})
		}()
	}
	wg.Wait()
	for _, err := range errs {
		t.Fatalf("concurrent relay prepare failed: %v", err)
	}
	if len(done) != len(turns) {
		t.Fatalf("got %d worktrees, want %d", len(done), len(turns))
	}
	if done[0].wt.Path == done[1].wt.Path {
		t.Errorf("both relay runs were prepared into %s", done[0].wt.Path)
	}

	// Give each run its own work, then deliver both.
	branches := map[string]bool{}
	for _, d := range done {
		writeFile(t, filepath.Join(d.wt.WorkDir, d.file), d.key+"\n")
		if branches[d.wt.Branch] {
			t.Errorf("both relay runs delivered onto branch %s", d.wt.Branch)
		}
		branches[d.wt.Branch] = true
	}
	for _, d := range done {
		finalizeOK(t, d.wt)
	}
	for _, want := range []string{"relay/agen-38", "relay/agen-39"} {
		if !branches[want] {
			t.Errorf("expected branch %s among %v", want, branches)
		}
	}
	// Neither branch picked up the other issue's file.
	for _, d := range done {
		for _, other := range turns {
			if other.key == d.key {
				continue
			}
			if out, err := gitTry(t, repo, "show", d.wt.Branch+":"+other.file); err == nil {
				t.Errorf("%s leaked into %s: %q", other.file, d.wt.Branch, out)
			}
		}
	}
}

// Ownership is the guard that makes the sharing safe: a branch is only ever
// continued by the run that created it.
func TestRelayBranchIsOnlyContinuedByItsOwnRun(t *testing.T) {
	t.Parallel()
	repo := newTestRepo(t)
	const key = "AGEN-38"

	first := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunOne, agentName: "coder-agent", taskID: turnOneTask})
	writeFile(t, filepath.Join(first.WorkDir, "run-one.txt"), "run one\n")
	finalizeOK(t, first)
	tip := gitRun(t, repo, "rev-parse", "relay/agen-38")

	// A different relay run must not adopt the branch, and must never get its
	// work appended to it.
	other := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunTwo, agentName: "coder-agent", taskID: turnTwoTask})
	if other.Branch == "relay/agen-38" {
		t.Fatalf("a different relay run adopted %q", other.Branch)
	}
	if other.Continued {
		t.Error("a different relay run reports Continued = true")
	}
	if got := gitRun(t, repo, "rev-parse", "relay/agen-38"); got != tip {
		t.Errorf("first run's branch moved to %s, want %s", got, tip)
	}
	if _, err := os.Stat(filepath.Join(other.WorkDir, "run-one.txt")); err == nil {
		t.Error("a different relay run sees the first run's work")
	}
	finalizeOK(t, other)

	// A plain task — no relay behind it — keeps the old agent-keyed branch and
	// cannot reach the relay branch either.
	plain, err := PrepareLocalWorktree(LocalWorktreeParams{
		LocalPath:       repo,
		EnvRoot:         t.TempDir(),
		AgentName:       "coder-agent",
		TaskID:          turnThreeTask,
		ConversationKey: key,
		WorkspaceID:     testBranchOwner.WorkspaceID,
		AgentID:         testBranchOwner.AgentID,
		ConversationID:  testBranchOwner.ConversationID,
	}, worktreeTestLogger())
	if err != nil {
		t.Fatalf("PrepareLocalWorktree(plain): %v", err)
	}
	if plain.Branch == "relay/agen-38" {
		t.Fatalf("a non-relay task adopted the relay branch %q", plain.Branch)
	}
	if plain.Branch != "agent/coder-agent/agen-38" {
		t.Errorf("non-relay branch = %q, want the agent-keyed name unchanged", plain.Branch)
	}
	if plain.Continued {
		t.Error("non-relay task reports Continued = true")
	}
	finalizeOK(t, plain)
}

// Once the user merges the relay branch, the next stage must restart it from
// the merged HEAD instead of appending behind their own commits.
func TestRelayBranchRestartsAfterMerge(t *testing.T) {
	t.Parallel()
	repo := newTestRepo(t)
	const key = "AGEN-38"

	coder := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunOne, agentName: "coder-agent", taskID: turnOneTask})
	writeFile(t, filepath.Join(coder.WorkDir, "merged-away.txt"), "delivered\n")
	finalizeOK(t, coder)
	oldTip := gitRun(t, repo, "rev-parse", "relay/agen-38")

	merged := gitRun(t, repo, "merge", "--no-ff", "-m", "merge relay work", "relay/agen-38")
	if merged == "" {
		t.Fatal("precondition: merge produced no output")
	}
	mergedHead := gitRun(t, repo, "rev-parse", "HEAD")

	next := prepareRelayTurn(t, repo, key, relayTurn{runID: relayRunOne, agentName: "coder-agent", taskID: turnTwoTask})
	if next.Continued {
		t.Error("stage after a merge reports Continued = true; it must restart the branch")
	}
	if next.Branch != "relay/agen-38" {
		t.Errorf("branch after merge = %q, want the same relay branch restarted", next.Branch)
	}
	// Restarted at the merged HEAD: the branch now descends from the user's
	// merge commit, and the old tip is no longer its head.
	if got := gitRun(t, repo, "merge-base", "--is-ancestor", mergedHead, "relay/agen-38"); got != "" {
		t.Errorf("restarted branch does not descend from the merged HEAD: %q", got)
	}
	if tip := gitRun(t, repo, "rev-parse", "relay/agen-38"); tip == oldTip {
		t.Errorf("branch still points at the pre-merge tip %s", oldTip)
	}
	// The user's merged work is in the restarted branch's tree.
	if got := readFile(t, filepath.Join(next.WorkDir, "merged-away.txt")); got != "delivered\n" {
		t.Errorf("restarted branch is missing the merged work: %q", got)
	}
	finalizeOK(t, next)
}

// The read-only flag has to survive the helper process boundary, otherwise it
// is silently false in production while in-process tests pass.
func TestLocalWorktreeRelayJSONKeepsReadOnly(t *testing.T) {
	t.Parallel()
	for _, readOnly := range []bool{false, true} {
		t.Run(fmt.Sprintf("read_only_%t", readOnly), func(t *testing.T) {
			original := &LocalWorktree{Path: "/tmp/wt", Branch: "relay/agen-38", readOnly: readOnly, tracksState: true}
			data, err := original.MarshalJSON()
			if err != nil {
				t.Fatalf("MarshalJSON: %v", err)
			}
			var restored LocalWorktree
			if err := restored.UnmarshalJSON(data); err != nil {
				t.Fatalf("UnmarshalJSON: %v", err)
			}
			if restored.readOnly != readOnly {
				t.Errorf("readOnly = %t after a JSON round trip, want %t", restored.readOnly, readOnly)
			}
			if restored.Branch != original.Branch || !restored.tracksState {
				t.Errorf("other carried state was lost: %+v", restored)
			}
		})
	}
}

// A relay owner is keyed to the run, and only a complete identity produces one.
func TestRelayParamsOwner(t *testing.T) {
	t.Parallel()
	full := LocalWorktreeParams{
		WorkspaceID:    "ws",
		AgentID:        "agent-on-duty",
		ConversationID: "conv",
		RelayRunID:     "run-1",
	}
	if got, want := full.owner(), (branchOwner{WorkspaceID: "ws", AgentID: "relay:run-1", ConversationID: "conv"}); got != want {
		t.Errorf("relay owner = %+v, want %+v", got, want)
	}
	// Missing any of the three means no relay identity; the agent on duty owns
	// it as before rather than a half-formed "relay:" owner.
	for name, params := range map[string]LocalWorktreeParams{
		"no workspace": {AgentID: "agent-on-duty", ConversationID: "conv", RelayRunID: "run-1"},
		"no conv":      {WorkspaceID: "ws", AgentID: "agent-on-duty", RelayRunID: "run-1"},
	} {
		if got := params.owner().AgentID; got != "agent-on-duty" {
			t.Errorf("%s: owner agent = %q, want the agent on duty", name, got)
		}
	}
	// A task with no relay at all keeps the original rule exactly.
	plain := LocalWorktreeParams{WorkspaceID: "ws", AgentID: "agent-on-duty", ConversationID: "conv"}
	if got, want := plain.owner(), (branchOwner{WorkspaceID: "ws", AgentID: "agent-on-duty", ConversationID: "conv"}); got != want {
		t.Errorf("plain owner = %+v, want %+v", got, want)
	}
}

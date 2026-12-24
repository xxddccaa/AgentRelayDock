package issuerelay

import (
	"strings"
	"testing"
)

// An agent that posts its report as an issue comment tends to answer the run
// with a wrap-up, so every protocol note has to say that the reply still
// carries the protocol lines.
func TestProtocolNotesKeepTheReplyReminder(t *testing.T) {
	cases := []struct {
		name   string
		note   string
		marker string
	}{
		{"review", ReviewNote(1, 10, 8, "coder summary"), "VERDICT: APPROVE | REVISE | BLOCKED"},
		{"lead", LeadNote(1, 10, "cache the lookup?", "Option A / Option B"), "LEAD_DECISION: A | B | ESCALATE_B2"},
		{"lead on a blocked full test", LeadNote(1, 10, "Full test blocked by environment", "Current full_test_cmd: make check"),
			"LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2"},
		{"full test", FullTestNote(1, 10, "make check"), "FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !strings.Contains(tc.note, "\n"+commentReminder) {
				t.Fatalf("note does not end with the reminder on its own line:\n%s", tc.note)
			}
			if !strings.Contains(tc.note, "\n"+tc.marker+"\n") {
				t.Fatalf("note lost the protocol line %q:\n%s", tc.marker, tc.note)
			}
		})
	}
}

// The lead settles a blocked full test itself, so that note has to name the
// answers the parser reads and say when each one applies. A reviewer's B1
// offers neither answer, and the machine escalates a lead that gives one, so
// that note must not invite them.
func TestLeadNoteExplainsTestCommandAuthority(t *testing.T) {
	note := LeadNote(1, 10, "Full test blocked by environment", "Current full_test_cmd: make check\n\nprotoc is not installed")
	for _, want := range []string{
		"LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2",
		"FULL_TEST_CMD: <command>",
		"final engineering authority over the relay's test commands",
		"The reviewer already approved this work and only the full test could not run.",
		"Use UPDATE_FULL_TEST to replace a host-blocked test command and re-run full testing",
		"use APPROVE_AS_IS when the failure is purely unrelated host environment",
		"Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines",
	} {
		if !strings.Contains(note, want) {
			t.Fatalf("note lost %q:\n%s", want, note)
		}
	}

	review := LeadNote(1, 10, "cache the lookup?", "Option A: in-memory map\nOption B: no cache")
	for _, unwanted := range []string{"UPDATE_FULL_TEST", "APPROVE_AS_IS", "FULL_TEST_CMD"} {
		if strings.Contains(review, unwanted) {
			t.Fatalf("a reviewer's B1 note offers %q:\n%s", unwanted, review)
		}
	}
	if !strings.Contains(review, "Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.") {
		t.Fatalf("a reviewer's B1 note lost its escalation rule:\n%s", review)
	}
}

// A reviewer that keeps raising [B2] for anything a lead can settle sends the
// run to a person for questions the lead was configured to answer.
func TestReviewNoteReservesB2ForRedLines(t *testing.T) {
	note := ReviewNote(1, 10, 8, "coder summary")
	for _, want := range []string{
		"[A] a change the coder can just make",
		"[B1] an engineering trade-off inside one module",
		"[B2] a human red line (schema, API contract, cross-repo, ambiguity)",
		"[D] a finding you are ignoring, with the reason",
		"Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.",
		"When a Lead agent handles [B1], reserve [B2] strictly for irreversible destructive actions or public/business redlines.",
	} {
		if !strings.Contains(note, want) {
			t.Fatalf("note lost %q:\n%s", want, note)
		}
	}
}

// An agent that cannot run the suite for environmental reasons needs a status
// of its own: FAIL would send the relay into a coding round that cannot help.
func TestFullTestNoteExplainsEnvBlocked(t *testing.T) {
	note := FullTestNote(1, 10, "make check")
	for _, want := range []string{
		"FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW",
		"Use FIXED_FOR_REVIEW only if you changed code to fix a failure and the change needs another review; use FAIL if the failure still needs a coding round.",
		"Use ENV_BLOCKED when missing OS dependencies, toolchains, or unrelated baseline build failures prevent the full suite from running (not code regressions).",
	} {
		if !strings.Contains(note, want) {
			t.Fatalf("note lost %q:\n%s", want, note)
		}
	}
}

// The approved run's delivery card is only real if the coder committed before
// reporting PASS, so both notes that can lead there say so and name the
// metadata the submission must carry.
func TestRelayNotesAskForALocalCommitAndDeliveryMetadata(t *testing.T) {
	cases := map[string]string{
		"coding":    CodingNote(1, 10, "go test ./internal/issuerelay/...", "Start", "Implement this issue."),
		"full test": FullTestNote(1, 10, "make check"),
	}
	for name, note := range cases {
		t.Run(name, func(t *testing.T) {
			for _, want := range []string{"commit", "never git push", "commit_sha", "branch", "diff_stat", "dirty_files"} {
				if !strings.Contains(note, want) {
					t.Fatalf("note lost %q:\n%s", want, note)
				}
			}
			if !strings.Contains(note, "relay_submit_full_test") {
				t.Fatalf("note does not name the tool carrying the metadata:\n%s", note)
			}
		})
	}
}

func TestRelayNotesIncludeCLIFallback(t *testing.T) {
	cases := []struct {
		name string
		note string
		want []string
	}{
		{
			name: "review",
			note: ReviewNote(1, 10, 8, "coder summary"),
			want: []string{"multica relay submit-review", "--verdict", "--summary", "--items-json", "antigravity/agy"},
		},
		{
			name: "lead",
			note: LeadNote(1, 10, "cache the lookup?", "Option A / Option B"),
			want: []string{"multica relay submit-lead", "--decision <A|B|ESCALATE_B2>", "--rationale", "antigravity/agy"},
		},
		{
			name: "lead env blocked",
			note: LeadNote(1, 10, "Full test blocked by environment", "Current full_test_cmd: make check"),
			want: []string{"multica relay submit-lead", "--decision <UPDATE_FULL_TEST|APPROVE_AS_IS|ESCALATE_B2>", "--full-test-cmd", "antigravity/agy"},
		},
		{
			name: "full test",
			note: FullTestNote(1, 10, "make check"),
			want: []string{"multica relay submit-full-test", "--status", "--commit-sha", "--branch", "--diff-stat", "--dirty-files", "--test-summary", "antigravity/agy"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, w := range tc.want {
				if !strings.Contains(tc.note, w) {
					t.Fatalf("note missing %q:\n%s", w, tc.note)
				}
			}
		})
	}
}

// A headless run ends the moment the agent answers, so any note that asks for a
// test command must forbid backgrounding it: an agent that replies "still
// running" kills the command and the platform parses a truncated result.
func TestRelayNotesRequireForegroundSynchronousTests(t *testing.T) {
	cases := map[string]string{
		"coding":        CodingNote(1, 10, "go test ./internal/issuerelay/...", "Start", "Implement this issue."),
		"human":         HumanDecisionNote(2, 10, "go test ./internal/issuerelay/...", "Pick", "A", "", ""),
		"full test":     FullTestNote(1, 10, "make check"),
		"start":         StartNote(10, "go test ./internal/issuerelay/..."),
		"start blocked": StartNoteWithBlockers(10, "go test ./internal/issuerelay/...", "- AGEN-1 done"),
	}
	for name, note := range cases {
		t.Run(name, func(t *testing.T) {
			for _, want := range []string{
				"foreground",
				"Never put one in the background",
				"run_in_background",
				"Monitor",
				"still running",
			} {
				if !strings.Contains(note, want) {
					t.Fatalf("note lost %q:\n%s", want, note)
				}
			}
		})
	}
}

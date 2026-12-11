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
		{"lead", LeadNote(1, 10, "cache the lookup?", "Option A / Option B"), "LEAD_DECISION: A | B | UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2"},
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

// The lead settles test commands itself, so its note has to name the answers
// the parser reads and say when each one applies.
func TestLeadNoteExplainsTestCommandAuthority(t *testing.T) {
	note := LeadNote(1, 10, "Full test blocked by environment", "Current full_test_cmd: make check\n\nprotoc is not installed")
	for _, want := range []string{
		"LEAD_DECISION: A | B | UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2",
		"FULL_TEST_CMD: <command>",
		"final engineering authority over implementation trade-offs and test commands",
		"Use UPDATE_FULL_TEST to replace a host-blocked test command and re-run full testing",
		"use APPROVE_AS_IS when the review already approved and the failure is purely unrelated host environment",
		"Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines",
	} {
		if !strings.Contains(note, want) {
			t.Fatalf("note lost %q:\n%s", want, note)
		}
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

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

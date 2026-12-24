package issuerelay

import (
	"fmt"
	"strings"
)

// The notes below ride on the task's handoff note, which the daemon renders in
// the run's opening prompt. They carry the output protocol the parsers read,
// so an agent that follows them is machine-readable without a bespoke prompt.

// commentReminder keeps the protocol in the reply of an agent that also posts
// its full report as an issue comment. The stage parsers read both places, and
// a reply that carries the protocol alone still parses when the comment is
// missing.
const commentReminder = "If you also post an issue comment, still keep these exact protocol lines, each starting at the beginning of a line, in your final reply."

// foregroundTestReminder is the headless-run constraint every note that asks
// for a test command has to state. A run launched with --print ends the moment
// the agent answers, so an agent that backgrounds (or monitors) its test and
// replies "still running" exits mid-test and the relay reads the truncated
// answer as the result. The command therefore has to finish inside the same
// turn that reports it.
const foregroundTestReminder = "Run every test command in the foreground and wait for it to exit before you reply. Never put one in the background (`&`, run_in_background, Monitor) and report that it is still running: a headless run ends with your answer, so the command would be killed and the result lost. Exactly one final answer, with the real output, after the command has finished."

// StartNote is the first coding round's handoff.
func StartNote(maxTotalRounds int, focusedTestCmd string) string {
	return CodingNote(1, maxTotalRounds, focusedTestCmd, "Start", "Implement this issue.")
}

// StartNoteWithBlockers is the first coding round's handoff of a relay released
// from the dependency queue: the prerequisites' delivery summaries are the
// context the coder continues from.
func StartNoteWithBlockers(maxTotalRounds int, focusedTestCmd, prerequisiteContext string) string {
	body := "Implement this issue."
	if prerequisiteContext = strings.TrimSpace(prerequisiteContext); prerequisiteContext != "" {
		body += "\n\nThe prerequisites this relay waited on are complete; continue from their result:\n" + prerequisiteContext
	}
	return CodingNote(1, maxTotalRounds, focusedTestCmd, "Start", body)
}

// CodingNote is the coder's handoff for one round.
func CodingNote(round, maxTotalRounds int, focusedTestCmd, heading, body string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Relay round %d/%d — Coding\n", round, maxTotalRounds)
	if body != "" {
		fmt.Fprintf(&b, "\n%s:\n%s\n", heading, clip(body, 4000))
	}
	if focusedTestCmd != "" {
		fmt.Fprintf(&b, "\nRun only the focused tests, not the full suite: %s\n", focusedTestCmd)
	}
	b.WriteString("\n" + foregroundTestReminder + "\n")
	// The coder also runs the full test, so it has to know about the delivery
	// card early enough to keep its changes as a real local commit.
	b.WriteString("\nLeave the work as a clean local git commit on the current branch once it is ready. Commit locally only — never git push.")
	b.WriteString("\nIf you report FULL_TEST: PASS later, add the real commit_sha, branch, diff_stat, dirty_files and test summary to relay_submit_full_test.")
	b.WriteString("\nWhen done, end with a short summary of what changed and which tests ran.")
	return b.String()
}

// ReviewNote is the reviewer's handoff for one round.
func ReviewNote(round, maxTotalRounds, maxContextRounds int, coderOutput string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Relay round %d/%d — Review\n", round, maxTotalRounds)
	if FreshForReview(round, maxContextRounds) {
		b.WriteString("\nFresh diff review: earlier review context was reset. Read the complete diff for this issue from scratch.\n")
	}
	if coderOutput = clip(coderOutput, handoffOutputRunes); coderOutput != "" {
		fmt.Fprintf(&b, "\nCoder summary:\n%s\n", coderOutput)
	}
	b.WriteString(`
Submit this review by calling the multica-relay MCP tool relay_submit_review with the verdict, a short summary, and the items. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
` + "`multica relay submit-review --verdict <APPROVE|REVISE|BLOCKED> --summary \"<summary>\" --items-json '<json-array>'`" + ` (use "$MULTICA_CLI_PATH" in place of multica when set).
If neither is available, reply in exactly this format:
VERDICT: APPROVE | REVISE | BLOCKED
[A] a change the coder can just make
[B1] an engineering trade-off inside one module
  Option A: ...
  Option B: ...
  Recommended: A
[B2] a human red line (schema, API contract, cross-repo, ambiguity)
  Option A: ...
  Option B: ...
  Recommended: B
[D] a finding you are ignoring, with the reason
Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.
When a Lead agent handles [B1], reserve [B2] strictly for irreversible destructive actions or public/business redlines.
` + commentReminder)
	return b.String()
}

// DualReviewNote is the handoff for a standalone, read-only secondary review
// task that is intentionally not bound to the relay's active_task_id. It keeps
// the review protocol lines while forbidding active-task submission tools that
// would reject an unbound task.
func DualReviewNote(round, maxTotalRounds int, focusNote string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Relay round %d/%d — Review\n", round, maxTotalRounds)
	b.WriteString("\nIndependent secondary dual-review (read-only: inspect the diff for bugs, security risks, edge cases, and regressions; do not edit files).\n")
	if focusNote = strings.TrimSpace(focusNote); focusNote != "" {
		fmt.Fprintf(&b, "\nFocus note:\n%s\n", focusNote)
	}
	b.WriteString(`
Do not call relay_submit_review or multica relay submit-review; this secondary review task is not bound as the relay's active task.
Submit your independent findings via an issue comment and in your final reply, using exactly this format:
VERDICT: APPROVE | REVISE | BLOCKED
[A] a change the coder can just make
[B1] an engineering trade-off inside one module
  Option A: ...
  Option B: ...
  Recommended: A
[B2] a human red line (schema, API contract, cross-repo, ambiguity)
  Option A: ...
  Option B: ...
  Recommended: B
[D] a finding you are ignoring, with the reason
Use VERDICT: APPROVE only when there is no [A], [B1] or [B2] item.
` + commentReminder)
	return b.String()
}

// LeadNote is the lead agent's handoff for a B1. The answers it asks for
// depend on the question: a reviewer's trade-off is settled with A or B, a
// full test the host could not run with the two test-command decisions.
// nextAfterLead accepts each only on its own question.
func LeadNote(round, maxTotalRounds int, title, context string) string {
	if title == envBlockedTitle {
		return envBlockedLeadNote(round, maxTotalRounds, context)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Relay round %d/%d — B1 decision\n", round, maxTotalRounds)
	fmt.Fprintf(&b, "\nDecide this trade-off using the project specs: %s\n", title)
	if context != "" {
		fmt.Fprintf(&b, "\n%s\n", clip(context, 3000))
	}
	b.WriteString(`
Submit this decision by calling the multica-relay MCP tool relay_submit_lead_decision with the decision and rationale. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
` + "`multica relay submit-lead --decision <A|B|ESCALATE_B2> --rationale \"<rationale>\"`" + ` (use "$MULTICA_CLI_PATH" in place of multica when set).
If neither is available, reply in exactly this format:
LEAD_DECISION: A | B | ESCALATE_B2
RATIONALE: why, citing the spec you relied on
Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.
` + commentReminder)
	return b.String()
}

// envBlockedLeadNote asks the lead to settle a full test the host could not
// run. context carries the blocked command and the coder's report.
func envBlockedLeadNote(round, maxTotalRounds int, context string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Relay round %d/%d — B1 decision\n", round, maxTotalRounds)
	fmt.Fprintf(&b, "\nDecide this trade-off using the project specs: %s\n", envBlockedTitle)
	if context != "" {
		fmt.Fprintf(&b, "\n%s\n", clip(context, 3000))
	}
	b.WriteString(`
Submit this decision by calling the multica-relay MCP tool relay_submit_lead_decision with the decision, rationale and, for UPDATE_FULL_TEST, full_test_cmd. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
` + "`multica relay submit-lead --decision <UPDATE_FULL_TEST|APPROVE_AS_IS|ESCALATE_B2> --rationale \"<rationale>\" [--full-test-cmd \"<command>\"]`" + ` (use "$MULTICA_CLI_PATH" in place of multica when set).
If neither is available, reply in exactly this format:
LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2
RATIONALE: why, citing the spec you relied on
With UPDATE_FULL_TEST, add a line FULL_TEST_CMD: <command> naming the replacement full test command.
As Technical Lead, you have final engineering authority over the relay's test commands, including overriding an overly broad initial full_test_cmd. The reviewer already approved this work and only the full test could not run. Use UPDATE_FULL_TEST to replace a host-blocked test command and re-run full testing; use APPROVE_AS_IS when the failure is purely unrelated host environment. Reserve ESCALATE_B2 strictly for irreversible external or destructive actions, or unresolved business redlines.
` + commentReminder)
	return b.String()
}

// FullTestNote is the handoff for the full acceptance run after approval.
func FullTestNote(round, maxTotalRounds int, fullTestCmd string) string {
	return fmt.Sprintf(`Relay round %d/%d — Full test
The reviewer approved. Run the full acceptance command: %s

%s

Before reporting FULL_TEST: PASS, commit this round's changes locally on the current branch — never git push. Keep dirty_files as the files still uncommitted after that commit.
Submit the result by calling the multica-relay MCP tool relay_submit_full_test with the status, a short summary, and for PASS the real commit_sha, branch, diff_stat, dirty_files and test_summary. If that MCP tool is not mounted (for example, on providers without per-run --mcp-config such as antigravity/agy), run:
`+"`multica relay submit-full-test --status <PASS|FAIL|ENV_BLOCKED|FIXED_FOR_REVIEW> --summary \"<summary>\" [--commit-sha \"<sha>\" --branch \"<branch>\" --diff-stat \"<stat>\" --dirty-files \"<f1,f2>\" --test-summary \"<tests>\"]`"+` (use "$MULTICA_CLI_PATH" in place of multica when set).
If neither is available, reply in exactly this format:
FULL_TEST: PASS | FAIL | ENV_BLOCKED | FIXED_FOR_REVIEW
Then a short summary. Use FIXED_FOR_REVIEW only if you changed code to fix a failure and the change needs another review; use FAIL if the failure still needs a coding round. Use ENV_BLOCKED when missing OS dependencies, toolchains, or unrelated baseline build failures prevent the full suite from running (not code regressions).
`+commentReminder, round, maxTotalRounds, fullTestCmd, foregroundTestReminder)
}

// HumanDecisionNote is the coder's handoff after a person settles a decision.
func HumanDecisionNote(round, maxTotalRounds int, focusedTestCmd, title, chosen, optionLabel, note string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Decision: %s\nChosen: %s", title, chosen)
	if optionLabel != "" {
		fmt.Fprintf(&b, " — %s", optionLabel)
	}
	if note != "" {
		fmt.Fprintf(&b, "\nInstructions from the person: %s", note)
	}
	return CodingNote(round, maxTotalRounds, focusedTestCmd, "Human decision", b.String())
}

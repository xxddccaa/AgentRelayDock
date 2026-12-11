package issuerelay

import (
	"fmt"
	"strings"
)

// MergeStageOutput returns the text a stage's parser reads when a successful
// task posted issue comments besides its final reply. Agents are told to put
// their full report in a comment and answer the run with a short wrap-up, so
// the protocol lines can be in either place.
//
// The stages differ because the parsers differ. The lead and full-test parsers
// absorb each line after their marker into a rationale or summary, so each
// source is parsed alone and exactly one text is handed on; sources that
// disagree resolve the way conflicting lines inside one reply already do. The
// review stage has no merged text: ParseReviewOutputs reads each of its
// sources on its own, so the caller passes them separately.
func MergeStageOutput(stage string, comments []string, rawOutput string) string {
	switch stage {
	case StageB1Pending:
		return leadSource(comments, rawOutput)
	case StageFullTesting:
		return fullTestSource(comments, rawOutput)
	case StageCoding:
		// The reply is the coder's own summary; a comment only stands in for an
		// empty one.
		if strings.TrimSpace(rawOutput) == "" {
			return joinSources(comments)
		}
	}
	return rawOutput
}

// ReviewSources lists the separate texts a reviewing task's answer may sit
// in: its comments oldest first, then its final reply. Sources without text
// are left out.
func ReviewSources(comments []string, rawOutput string) []string {
	sources := make([]string, 0, len(comments)+1)
	for _, source := range comments {
		if strings.TrimSpace(source) != "" {
			sources = append(sources, source)
		}
	}
	if strings.TrimSpace(rawOutput) != "" {
		sources = append(sources, rawOutput)
	}
	return sources
}

// leadSource picks the lead's answer without letting one source's trailing
// prose run into another's RATIONALE. Sources naming different decisions or
// different replacement commands escalate, so a person settles the ambiguity.
func leadSource(comments []string, rawOutput string) string {
	var first LeadResult
	var source string
	for _, text := range replyFirst(comments, rawOutput) {
		lead := ParseLeadOutput(text)
		if !lead.Valid() {
			continue
		}
		switch {
		case source == "":
			first, source = lead, text
		case lead.Decision != first.Decision || (first.Decision == LeadUpdateFullTest && lead.FullTestCmd != first.FullTestCmd):
			return fmt.Sprintf("LEAD_DECISION: %s\nRATIONALE: Conflicting decisions across the task's reply and its issue comments (%s, %s); a person must choose.",
				LeadEscalateB2, describeLeadAnswer(first), describeLeadAnswer(lead))
		}
	}
	if source == "" {
		return rawOutput
	}
	return source
}

// describeLeadAnswer names a lead answer in a conflict notice, with the
// command when the decision is about replacing the full test command.
func describeLeadAnswer(lead LeadResult) string {
	if lead.Decision == LeadUpdateFullTest {
		return fmt.Sprintf("%s %s", lead.Decision, lead.FullTestCmd)
	}
	return lead.Decision
}

// fullTestSource picks the most restrictive report, so a PASS in one place
// cannot hide a FAIL or an ENV_BLOCKED in another.
func fullTestSource(comments []string, rawOutput string) string {
	status, source := FullTestUnknown, ""
	for _, text := range replyFirst(comments, rawOutput) {
		if result := ParseFullTestOutput(text); fullTestRank(result.Status) > fullTestRank(status) {
			status, source = result.Status, text
		}
	}
	if source == "" {
		return rawOutput
	}
	return source
}

// replyFirst lists the task's own reply first, then its comments newest first:
// the reply is what the stage asked for, and a later comment supersedes an
// earlier one. Sources without text are left out.
func replyFirst(comments []string, rawOutput string) []string {
	sources := make([]string, 0, len(comments)+1)
	if strings.TrimSpace(rawOutput) != "" {
		sources = append(sources, rawOutput)
	}
	for i := len(comments) - 1; i >= 0; i-- {
		if strings.TrimSpace(comments[i]) != "" {
			sources = append(sources, comments[i])
		}
	}
	return sources
}

// joinSources concatenates the sources that carry text, so a blank one cannot
// leave a bare separator behind.
func joinSources(comments []string, others ...string) string {
	kept := make([]string, 0, len(comments)+len(others))
	for _, group := range [][]string{comments, others} {
		for _, source := range group {
			if strings.TrimSpace(source) != "" {
				kept = append(kept, source)
			}
		}
	}
	return strings.Join(kept, "\n\n")
}

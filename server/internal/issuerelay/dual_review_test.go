package issuerelay

import (
	"strings"
	"testing"
)

func TestDualReviewConsensusMatrix(t *testing.T) {
	itemA1 := ReviewItem{Category: CategoryA, Text: "handle nil pointer"}
	itemA2 := ReviewItem{Category: CategoryA, Text: "check error return"}
	itemB1 := ReviewItem{
		Category:    CategoryB1,
		Text:        "split service package vs keep helper local",
		OptionA:     "Keep helper local",
		OptionB:     "Split package",
		Recommended: "A",
	}
	itemB2 := ReviewItem{
		Category:    CategoryB2,
		Text:        "public API contract change",
		OptionA:     "Keep backward compatible",
		OptionB:     "Approve breaking change",
		Recommended: "A",
	}

	tests := []struct {
		name         string
		primary      ReviewOutcome
		secondary    ReviewOutcome
		wantDecision string
		wantConflict bool
		wantItems    int
		wantSubstr   []string
	}{
		// All 9 core verdict combinations.
		{
			name:         "APPROVE + APPROVE -> approved",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictApprove}},
			wantDecision: ConsensusApproved,
			wantConflict: false,
			wantSubstr:   []string{"approved", "rev-a: APPROVE", "rev-b: APPROVE"},
		},
		{
			name:         "APPROVE + REVISE([A]) -> revise with conflict note",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA1}}},
			wantDecision: ConsensusRevise,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"rev-a reported APPROVE", "rev-b requested [A]", "handle nil pointer"},
		},
		{
			name:         "APPROVE + REVISE([B1]) -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemB1}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"structural [B1]", "rev-a reported APPROVE", "rev-b reported REVISE"},
		},
		{
			name:         "APPROVE + REVISE(empty items) -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictRevise}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantSubstr:   []string{"no actionable [A] items"},
		},
		{
			name:         "REVISE([B1]) + APPROVE -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemB1}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictApprove}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"rev-b reported APPROVE", "rev-a reported REVISE", "structural [B1]"},
		},
		{
			name:         "REVISE([A]) + APPROVE -> revise with conflict note",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA2}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictApprove}},
			wantDecision: ConsensusRevise,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"rev-b reported APPROVE", "rev-a requested [A]"},
		},
		{
			name:         "APPROVE + BLOCKED -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"rev-a reported APPROVE while rev-b reported BLOCKED", "[B2]"},
		},
		{
			name:         "BLOCKED + APPROVE -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictApprove}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"rev-a reported BLOCKED while rev-b reported APPROVE", "[B2]"},
		},
		{
			name:         "REVISE + REVISE -> revise merged and deduplicated",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA1, itemB1}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA1, itemA2}}},
			wantDecision: ConsensusRevise,
			wantConflict: false,
			wantItems:    3,
			wantSubstr:   []string{"handle nil pointer", "check error return", "split service package"},
		},
		{
			name:         "REVISE + BLOCKED -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA1}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    2,
			wantSubstr:   []string{"rev-a reported REVISE while rev-b reported BLOCKED", "[B2]"},
		},
		{
			name:         "BLOCKED + REVISE -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictRevise, Items: []ReviewItem{itemA2}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    2,
			wantSubstr:   []string{"rev-a reported BLOCKED while rev-b reported REVISE", "[B2]"},
		},
		{
			name:         "BLOCKED + BLOCKED -> escalate_b2 without verdict conflict",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictBlocked, Items: []ReviewItem{itemB2}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: false,
			wantItems:    1,
			wantSubstr:   []string{"[B2]"},
		},
		// Fail-safe reconciliation and UNKNOWN verdicts.
		{
			name:         "APPROVE carrying [B2] item reconciles to escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: VerdictApprove, Items: []ReviewItem{itemB2}}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantItems:    1,
			wantSubstr:   []string{"[B2]", "rev-b reported BLOCKED"},
		},
		{
			name:         "APPROVE + UNKNOWN -> escalate_b2",
			primary:      ReviewOutcome{ReviewerID: "rev-a", Result: ReviewResult{Verdict: VerdictApprove}},
			secondary:    ReviewOutcome{ReviewerID: "rev-b", Result: ReviewResult{Verdict: ""}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: true,
			wantSubstr:   []string{"rev-b verdict is unparseable"},
		},
		{
			name:         "UNKNOWN + UNKNOWN -> escalate_b2",
			primary:      ReviewOutcome{Result: ReviewResult{Verdict: VerdictUnknown}},
			secondary:    ReviewOutcome{Result: ReviewResult{Verdict: VerdictUnknown}},
			wantDecision: ConsensusEscalateB2,
			wantConflict: false,
			wantSubstr:   []string{"primary verdict is unparseable", "secondary verdict is unparseable"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := EvaluateDualReviewConsensus(tc.primary, tc.secondary)
			if got.Decision != tc.wantDecision {
				t.Fatalf("Decision = %q, want %q (summary=%q)", got.Decision, tc.wantDecision, got.Summary)
			}
			if got.HasConflict != tc.wantConflict {
				t.Fatalf("HasConflict = %v, want %v (notes=%v)", got.HasConflict, tc.wantConflict, got.ConflictNotes)
			}
			if len(got.MergedItems) != tc.wantItems {
				t.Fatalf("len(MergedItems) = %d, want %d (%+v)", len(got.MergedItems), tc.wantItems, got.MergedItems)
			}
			for _, sub := range tc.wantSubstr {
				if !strings.Contains(got.Summary, sub) {
					t.Errorf("Summary %q missing %q", got.Summary, sub)
				}
			}
		})
	}
}

func TestDualReviewConsensusMergesOptionsAndDoesNotMutateInput(t *testing.T) {
	pItems := []ReviewItem{{Category: " b1 ", Text: "  schema choice  ", OptionA: "Keep column"}}
	sItems := []ReviewItem{{Category: "B1", Text: "schema choice", OptionB: "Drop column", Recommended: "A"}}

	got := EvaluateDualReviewConsensus(
		ReviewOutcome{ReviewerID: "r1", Result: ReviewResult{Verdict: "revise", Items: pItems}},
		ReviewOutcome{ReviewerID: "r2", Result: ReviewResult{Verdict: "REVISE", Items: sItems}},
	)
	if got.Decision != ConsensusRevise {
		t.Fatalf("Decision = %q, want %q", got.Decision, ConsensusRevise)
	}
	if len(got.MergedItems) != 1 {
		t.Fatalf("MergedItems = %+v, want 1 deduplicated item", got.MergedItems)
	}
	item := got.MergedItems[0]
	if item.Category != CategoryB1 || item.Text != "schema choice" || item.OptionA != "Keep column" || item.OptionB != "Drop column" || item.Recommended != "A" {
		t.Fatalf("unexpected merged item: %+v", item)
	}
	if pItems[0].Category != " b1 " || pItems[0].Text != "  schema choice  " {
		t.Fatalf("input slice mutated: %+v", pItems)
	}
}

func TestDualReviewNoteProtocolAndIsolation(t *testing.T) {
	longFocus := strings.Repeat("x", handoffOutputRunes+100)
	note := DualReviewNote(2, 10, longFocus)
	for _, want := range []string{
		"Relay round 2/10 — Review",
		"read-only",
		"Focus note:\n" + longFocus,
		"Do not call relay_submit_review or multica relay submit-review",
		"issue comment",
		"VERDICT: APPROVE | REVISE | BLOCKED",
		"[A]",
		"[B1]",
		"[B2]",
		"[D]",
		commentReminder,
	} {
		if !strings.Contains(note, want) {
			t.Errorf("DualReviewNote missing %q", want)
		}
	}
	for _, forbid := range []string{
		"Coder summary:",
		"calling the multica-relay MCP tool",
	} {
		if strings.Contains(note, forbid) {
			t.Errorf("DualReviewNote must not contain %q", forbid)
		}
	}

	emptyFocus := DualReviewNote(1, 10, "   ")
	if strings.Contains(emptyFocus, "Focus note:") {
		t.Errorf("DualReviewNote with blank focus should omit Focus note heading: %q", emptyFocus)
	}
}

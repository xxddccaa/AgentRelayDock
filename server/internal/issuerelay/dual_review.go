package issuerelay

import (
	"fmt"
	"strings"
)

// Consensus outcomes returned by EvaluateDualReviewConsensus.
const (
	ConsensusApproved   = "approved"
	ConsensusRevise     = "revise"
	ConsensusEscalateB2 = "escalate_b2"
)

// ReviewOutcome pairs a reviewer identifier with its review result.
type ReviewOutcome struct {
	ReviewerID string
	Result     ReviewResult
}

// DualReviewVerdict is the deterministic consensus of two independent reviews.
type DualReviewVerdict struct {
	Decision      string
	HasConflict   bool
	ConflictNotes []string
	MergedItems   []ReviewItem
	Summary       string
}

// EvaluateDualReviewConsensus reconciles an independent primary and secondary
// review of the same change:
//   - Both APPROVE (with no blocking findings after reconciliation) -> ConsensusApproved.
//   - Any [B2] item, any BLOCKED verdict, any UNKNOWN verdict, or an APPROVE vs
//     REVISE disagreement involving structural ([B1]) or unexplained findings
//     -> ConsensusEscalateB2.
//   - Remaining revise outcomes without [B2] (both REVISE, or APPROVE vs REVISE
//     carrying only concrete [A] fixes) -> ConsensusRevise with deduplicated items.
func EvaluateDualReviewConsensus(primary, secondary ReviewOutcome) DualReviewVerdict {
	pLabel := reviewerLabel(primary.ReviewerID, "primary")
	sLabel := reviewerLabel(secondary.ReviewerID, "secondary")
	p := normalizeReviewResult(primary.Result)
	s := normalizeReviewResult(secondary.Result)

	merged := mergeReviewResults(p, s)
	out := DualReviewVerdict{
		MergedItems: merged.Items,
		HasConflict: p.Verdict != s.Verdict,
	}

	hasB2 := len(merged.ItemsOf(CategoryB2)) > 0
	switch {
	case p.Verdict == VerdictApprove && s.Verdict == VerdictApprove:
		out.Decision = ConsensusApproved
		out.HasConflict = false
	case hasB2 || p.Verdict == VerdictBlocked || s.Verdict == VerdictBlocked:
		out.Decision = ConsensusEscalateB2
		if out.HasConflict {
			out.ConflictNotes = append(out.ConflictNotes,
				fmt.Sprintf("%s reported %s while %s reported %s", pLabel, p.Verdict, sLabel, s.Verdict))
		}
		if hasB2 {
			out.ConflictNotes = append(out.ConflictNotes,
				fmt.Sprintf("blocking [B2] finding raised (%d item(s))", len(merged.ItemsOf(CategoryB2))))
		}
	case p.Verdict == VerdictUnknown || s.Verdict == VerdictUnknown:
		out.Decision = ConsensusEscalateB2
		if p.Verdict == VerdictUnknown {
			out.ConflictNotes = append(out.ConflictNotes, fmt.Sprintf("%s verdict is unparseable (UNKNOWN)", pLabel))
		}
		if s.Verdict == VerdictUnknown {
			out.ConflictNotes = append(out.ConflictNotes, fmt.Sprintf("%s verdict is unparseable (UNKNOWN)", sLabel))
		}
	case p.Verdict == VerdictRevise && s.Verdict == VerdictRevise:
		out.Decision = ConsensusRevise
		out.HasConflict = false
	default:
		// One reviewer approved while the other asked to revise (no [B2]).
		revLabel, revResult := sLabel, s
		appLabel := pLabel
		if p.Verdict == VerdictRevise {
			revLabel, revResult = pLabel, p
			appLabel = sLabel
		}
		hasB1 := len(revResult.ItemsOf(CategoryB1)) > 0
		hasA := len(revResult.ItemsOf(CategoryA)) > 0
		if hasB1 || !hasA {
			out.Decision = ConsensusEscalateB2
			reason := "no actionable [A] items explaining the disagreement"
			if hasB1 {
				reason = "structural [B1] disagreement requires escalation"
			}
			out.ConflictNotes = append(out.ConflictNotes,
				fmt.Sprintf("%s reported APPROVE while %s reported REVISE (%s)", appLabel, revLabel, reason))
		} else {
			out.Decision = ConsensusRevise
			out.ConflictNotes = append(out.ConflictNotes,
				fmt.Sprintf("%s reported APPROVE while %s requested [A] revision(s)", appLabel, revLabel))
		}
	}

	out.Summary = formatDualReviewSummary(out, pLabel, p.Verdict, sLabel, s.Verdict)
	return out
}

func normalizeReviewResult(r ReviewResult) ReviewResult {
	verdict := strings.ToUpper(strings.TrimSpace(r.Verdict))
	switch verdict {
	case VerdictApprove, VerdictRevise, VerdictBlocked:
	default:
		verdict = VerdictUnknown
	}
	items := make([]ReviewItem, 0, len(r.Items))
	for _, it := range r.Items {
		items = append(items, ReviewItem{
			Category:    strings.ToUpper(strings.TrimSpace(it.Category)),
			Text:        strings.TrimSpace(it.Text),
			OptionA:     strings.TrimSpace(it.OptionA),
			OptionB:     strings.TrimSpace(it.OptionB),
			Recommended: strings.ToUpper(strings.TrimSpace(it.Recommended)),
		})
	}
	return reconcileReview(ReviewResult{
		Verdict:    verdict,
		Downgraded: r.Downgraded,
		Items:      items,
	})
}

func reviewerLabel(id, fallback string) string {
	if trimmed := strings.TrimSpace(id); trimmed != "" {
		return trimmed
	}
	return fallback
}

func formatDualReviewSummary(v DualReviewVerdict, pLabel, pVerdict, sLabel, sVerdict string) string {
	var parts []string
	parts = append(parts, fmt.Sprintf("Dual review consensus: %s (%s: %s, %s: %s)", v.Decision, pLabel, pVerdict, sLabel, sVerdict))
	for _, note := range v.ConflictNotes {
		parts = append(parts, "Conflict: "+note)
	}
	if ctx := reviewContext(ReviewResult{Items: v.MergedItems}); ctx != "" {
		parts = append(parts, ctx)
	}
	return clip(strings.Join(parts, "\n"), handoffOutputRunes)
}

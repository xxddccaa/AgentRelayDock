package issuerelay

import (
	"fmt"
	"strings"
)

// Tool names the task-level MCP server exposes. The agent calls the one that
// matches its stage instead of writing protocol lines the daemon has to parse.
const (
	ToolSubmitReview       = "relay_submit_review"
	ToolSubmitLeadDecision = "relay_submit_lead_decision"
	ToolSubmitFullTest     = "relay_submit_full_test"
)

// SubmissionStageForTool maps a submission tool onto the relay stage that
// accepts it. A task whose stage does not match must be refused, so a reviewer
// cannot settle a B1 and a lead cannot approve a review.
func SubmissionStageForTool(tool string) (string, bool) {
	switch tool {
	case ToolSubmitReview:
		return StageReviewing, true
	case ToolSubmitLeadDecision:
		return StageB1Pending, true
	case ToolSubmitFullTest:
		return StageFullTesting, true
	}
	return "", false
}

// StageAcceptsSubmission reports whether the stage has a structured submission
// tool at all. Coding rounds fall back to their free-text summary.
func StageAcceptsSubmission(stage string) bool {
	switch stage {
	case StageReviewing, StageB1Pending, StageFullTesting:
		return true
	}
	return false
}

// ReviewSubmissionOptions is the A/B trade-off a finding offers.
type ReviewSubmissionOptions struct {
	A string `json:"a,omitempty"`
	B string `json:"b,omitempty"`
}

// ReviewSubmissionItem is one categorized finding submitted by a reviewer.
// Text falls back to Title when the caller sends only a heading.
type ReviewSubmissionItem struct {
	Category    string                   `json:"category"`
	Title       string                   `json:"title,omitempty"`
	Text        string                   `json:"text,omitempty"`
	Options     *ReviewSubmissionOptions `json:"options,omitempty"`
	Recommended string                   `json:"recommended,omitempty"`
}

// ReviewSubmission is the validated payload of relay_submit_review.
type ReviewSubmission struct {
	Verdict string                 `json:"verdict"`
	Summary string                 `json:"summary,omitempty"`
	Items   []ReviewSubmissionItem `json:"items,omitempty"`
}

// Normalize validates the submission against the parser's fail-safe rules and
// returns the canonical form the server persists. The rules match
// reconcileReview, but reject an inconsistent answer instead of silently
// downgrading it, so the reviewer can correct it in the same run.
func (s ReviewSubmission) Normalize() (ReviewSubmission, error) {
	out := ReviewSubmission{
		Verdict: strings.ToUpper(strings.TrimSpace(s.Verdict)),
		Summary: strings.TrimSpace(s.Summary),
	}
	switch out.Verdict {
	case VerdictApprove, VerdictRevise, VerdictBlocked:
	default:
		return ReviewSubmission{}, fmt.Errorf("verdict must be APPROVE, REVISE or BLOCKED")
	}
	hasBlocker := false
	for i, item := range s.Items {
		category := strings.ToUpper(strings.TrimSpace(item.Category))
		switch category {
		case CategoryA, CategoryB1, CategoryB2, CategoryD:
		default:
			return ReviewSubmission{}, fmt.Errorf("items[%d].category must be A, B1, B2 or D", i)
		}
		text := strings.TrimSpace(item.Text)
		if text == "" {
			text = strings.TrimSpace(item.Title)
		}
		if text == "" {
			return ReviewSubmission{}, fmt.Errorf("items[%d] needs text or title", i)
		}
		recommended := strings.ToUpper(strings.TrimSpace(item.Recommended))
		switch recommended {
		case "", "A", "B":
		default:
			return ReviewSubmission{}, fmt.Errorf("items[%d].recommended must be A or B", i)
		}
		var options *ReviewSubmissionOptions
		if item.Options != nil {
			if a, b := strings.TrimSpace(item.Options.A), strings.TrimSpace(item.Options.B); a != "" || b != "" {
				options = &ReviewSubmissionOptions{A: a, B: b}
			}
		}
		if category != CategoryD {
			hasBlocker = true
		}
		out.Items = append(out.Items, ReviewSubmissionItem{
			Category:    category,
			Title:       strings.TrimSpace(item.Title),
			Text:        text,
			Options:     options,
			Recommended: recommended,
		})
	}
	if out.hasCategory(CategoryB2) && out.Verdict != VerdictBlocked {
		return ReviewSubmission{}, fmt.Errorf("a B2 item requires verdict BLOCKED")
	}
	if out.Verdict == VerdictApprove && hasBlocker {
		return ReviewSubmission{}, fmt.Errorf("verdict APPROVE cannot carry an A, B1 or B2 item")
	}
	return out, nil
}

func (s ReviewSubmission) hasCategory(category string) bool {
	for _, item := range s.Items {
		if item.Category == category {
			return true
		}
	}
	return false
}

// Result converts the validated submission into the state machine's review
// result. The text parsers' reconciliation is still applied as a backstop.
func (s ReviewSubmission) Result() ReviewResult {
	result := ReviewResult{Verdict: s.Verdict}
	for _, item := range s.Items {
		reviewItem := ReviewItem{
			Category:    item.Category,
			Text:        item.Text,
			Recommended: item.Recommended,
		}
		if item.Options != nil {
			reviewItem.OptionA = item.Options.A
			reviewItem.OptionB = item.Options.B
		}
		result.Items = append(result.Items, reviewItem)
	}
	return reconcileReview(result)
}

// LeadDecisionSubmission is the validated payload of
// relay_submit_lead_decision.
type LeadDecisionSubmission struct {
	Decision    string `json:"decision"`
	Rationale   string `json:"rationale,omitempty"`
	FullTestCmd string `json:"full_test_cmd,omitempty"`
}

// Normalize validates a lead decision and returns its canonical form.
func (s LeadDecisionSubmission) Normalize() (LeadDecisionSubmission, error) {
	out := LeadDecisionSubmission{
		Decision:    strings.ToUpper(strings.TrimSpace(s.Decision)),
		Rationale:   strings.TrimSpace(s.Rationale),
		FullTestCmd: strings.TrimSpace(s.FullTestCmd),
	}
	switch out.Decision {
	case LeadOptionA, LeadOptionB, LeadEscalateB2, LeadUpdateFullTest, LeadApproveAsIs:
	default:
		return LeadDecisionSubmission{}, fmt.Errorf("decision must be A, B, ESCALATE_B2, UPDATE_FULL_TEST or APPROVE_AS_IS")
	}
	if out.Decision == LeadUpdateFullTest && out.FullTestCmd == "" {
		return LeadDecisionSubmission{}, fmt.Errorf("UPDATE_FULL_TEST requires full_test_cmd")
	}
	return out, nil
}

// Result converts the validated submission into the state machine's lead
// result.
func (s LeadDecisionSubmission) Result() LeadResult {
	return LeadResult{Decision: s.Decision, Rationale: s.Rationale, FullTestCmd: s.FullTestCmd}
}

// FullTestSubmission is the validated payload of relay_submit_full_test. The
// delivery fields are optional so an older caller that only sends a status
// keeps working; when present they become the approved run's delivery card.
type FullTestSubmission struct {
	Status      string   `json:"status"`
	Summary     string   `json:"summary,omitempty"`
	CommitSHA   string   `json:"commit_sha,omitempty"`
	Branch      string   `json:"branch,omitempty"`
	DiffStat    string   `json:"diff_stat,omitempty"`
	DiffPreview string   `json:"diff_preview,omitempty"`
	DirtyFiles  []string `json:"dirty_files,omitempty"`
	TestSummary string   `json:"test_summary,omitempty"`
}

// Normalize validates a full-test report and returns its canonical form.
func (s FullTestSubmission) Normalize() (FullTestSubmission, error) {
	out := FullTestSubmission{
		Status:      strings.ToUpper(strings.TrimSpace(s.Status)),
		Summary:     strings.TrimSpace(s.Summary),
		CommitSHA:   strings.TrimSpace(s.CommitSHA),
		Branch:      strings.TrimSpace(s.Branch),
		DiffStat:    strings.TrimSpace(s.DiffStat),
		DiffPreview: clipDiffPreview(s.DiffPreview, MaxDiffPreviewBytes),
		TestSummary: strings.TrimSpace(s.TestSummary),
	}
	for _, file := range s.DirtyFiles {
		if file = strings.TrimSpace(file); file != "" {
			out.DirtyFiles = append(out.DirtyFiles, file)
		}
	}
	switch out.Status {
	case FullTestPass, FullTestFail, FullTestEnvBlocked, FullTestFixedForReview:
	default:
		return FullTestSubmission{}, fmt.Errorf("status must be PASS, FAIL, ENV_BLOCKED or FIXED_FOR_REVIEW")
	}
	return out, nil
}

// Delivery returns the structured Git handoff the report carried. A report
// with no metadata yields a zero value that callers store as an empty card.
func (s FullTestSubmission) Delivery() Delivery {
	return normalizeDelivery(Delivery{
		CommitSHA:   s.CommitSHA,
		Branch:      s.Branch,
		DiffStat:    s.DiffStat,
		DiffPreview: s.DiffPreview,
		DirtyFiles:  s.DirtyFiles,
		TestSummary: s.TestSummary,
	})
}

// Result converts the validated submission into the state machine's full-test
// result.
func (s FullTestSubmission) Result() FullTestResult {
	return FullTestResult{Status: s.Status, Summary: s.Summary}
}

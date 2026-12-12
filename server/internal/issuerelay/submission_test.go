package issuerelay

import (
	"strings"
	"testing"
)

func TestReviewSubmissionNormalizeEnforcesFailSafeVerdicts(t *testing.T) {
	item := func(category string) ReviewSubmissionItem {
		return ReviewSubmissionItem{Category: category, Text: "finding"}
	}
	cases := []struct {
		name    string
		input   ReviewSubmission
		wantErr string
	}{
		{"plain approval", ReviewSubmission{Verdict: "approve"}, ""},
		{"approve with an ignored finding", ReviewSubmission{Verdict: "APPROVE", Items: []ReviewSubmissionItem{item("D")}}, ""},
		{"revision with a code change", ReviewSubmission{Verdict: "revise", Items: []ReviewSubmissionItem{item("A")}}, ""},
		{"revision with a trade-off", ReviewSubmission{Verdict: "REVISE", Items: []ReviewSubmissionItem{item("B1")}}, ""},
		{"blocked with a red line", ReviewSubmission{Verdict: "BLOCKED", Items: []ReviewSubmissionItem{item("B2")}}, ""},
		{"blocked without a red line", ReviewSubmission{Verdict: "BLOCKED"}, ""},
		{"approve carrying an A", ReviewSubmission{Verdict: "APPROVE", Items: []ReviewSubmissionItem{item("A")}}, "cannot carry"},
		{"approve carrying a B1", ReviewSubmission{Verdict: "APPROVE", Items: []ReviewSubmissionItem{item("B1")}}, "cannot carry"},
		{"revise carrying a B2", ReviewSubmission{Verdict: "REVISE", Items: []ReviewSubmissionItem{item("B2")}}, "requires verdict BLOCKED"},
		{"approve carrying a B2", ReviewSubmission{Verdict: "APPROVE", Items: []ReviewSubmissionItem{item("B2")}}, "requires verdict BLOCKED"},
		{"unknown verdict", ReviewSubmission{Verdict: "LGTM"}, "verdict must be"},
		{"unknown category", ReviewSubmission{Verdict: "REVISE", Items: []ReviewSubmissionItem{{Category: "C", Text: "x"}}}, "category must be"},
		{"missing text", ReviewSubmission{Verdict: "REVISE", Items: []ReviewSubmissionItem{{Category: "A"}}}, "needs text or title"},
		{"bad recommendation", ReviewSubmission{Verdict: "REVISE", Items: []ReviewSubmissionItem{{Category: "B1", Text: "x", Recommended: "C"}}}, "recommended must be"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := tc.input.Normalize()
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %v, want it to contain %q", err, tc.wantErr)
			}
		})
	}
}

func TestReviewSubmissionResultKeepsOptionsAndRecommendation(t *testing.T) {
	normalized, err := (ReviewSubmission{
		Verdict: "REVISE",
		Items: []ReviewSubmissionItem{{
			Category:    "B1",
			Title:       "where to cache",
			Options:     &ReviewSubmissionOptions{A: "in memory", B: "redis"},
			Recommended: "a",
		}},
	}).Normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if normalized.Items[0].Text != "where to cache" {
		t.Fatalf("title did not fall back to text: %+v", normalized.Items[0])
	}
	if normalized.Items[0].Recommended != "A" {
		t.Fatalf("recommendation not normalized: %+v", normalized.Items[0])
	}
	result := normalized.Result()
	if result.Verdict != VerdictRevise {
		t.Fatalf("verdict = %q", result.Verdict)
	}
	if result.Items[0].OptionA != "in memory" || result.Items[0].OptionB != "redis" {
		t.Fatalf("options lost: %+v", result.Items[0])
	}
}

func TestLeadDecisionSubmissionRequiresACommandForUpdateFullTest(t *testing.T) {
	if _, err := (LeadDecisionSubmission{Decision: "UPDATE_FULL_TEST"}).Normalize(); err == nil {
		t.Fatal("expected UPDATE_FULL_TEST without full_test_cmd to be rejected")
	}
	normalized, err := (LeadDecisionSubmission{Decision: "update_full_test", FullTestCmd: "make check", Rationale: "host blocked"}).Normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if normalized.Decision != LeadUpdateFullTest || normalized.FullTestCmd != "make check" {
		t.Fatalf("normalized = %+v", normalized)
	}
	if _, err := (LeadDecisionSubmission{Decision: "MAYBE"}).Normalize(); err == nil {
		t.Fatal("expected an unknown decision to be rejected")
	}
}

func TestFullTestSubmissionRejectsUnknownStatus(t *testing.T) {
	if _, err := (FullTestSubmission{Status: "OK"}).Normalize(); err == nil {
		t.Fatal("expected an unknown status to be rejected")
	}
	normalized, err := (FullTestSubmission{Status: "pass", Summary: "green"}).Normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if normalized.Status != FullTestPass || normalized.Summary != "green" {
		t.Fatalf("normalized = %+v", normalized)
	}
}

// A structured submission replaces the text parse for its stage. The text here
// carries no protocol line, so the fallback would block instead of approving.
func TestStructuredReviewOverridesUnparseableText(t *testing.T) {
	review := ReviewResult{Verdict: VerdictApprove}
	plan := Next(Input{
		Stage:      StageReviewing,
		Round:      1,
		Succeeded:  true,
		Output:     "looks good to me",
		Structured: &Submission{Review: &review},
	})
	if plan.Stage != StageApproved {
		t.Fatalf("stage = %q, want %q", plan.Stage, StageApproved)
	}
}

func TestStructuredLeadAndFullTestDriveTheirStages(t *testing.T) {
	lead := LeadResult{Decision: LeadOptionA, Rationale: "inspect the spec"}
	plan := Next(Input{
		Stage:          StageB1Pending,
		Round:          1,
		MaxTotalRounds: DefaultMaxTotalRounds,
		HasLead:        true,
		Succeeded:      true,
		Output:         "no protocol here",
		Structured:     &Submission{Lead: &lead},
	})
	if plan.Stage != StageCoding || plan.Dispatch != RoleCoder {
		t.Fatalf("lead plan = %+v", plan)
	}
	if plan.ResolveB1 == nil || plan.ResolveB1.Chosen != LeadOptionA {
		t.Fatalf("lead decision not recorded: %+v", plan.ResolveB1)
	}

	fullTest := FullTestResult{Status: FullTestPass, Summary: "green"}
	plan = Next(Input{
		Stage:      StageFullTesting,
		Round:      1,
		Succeeded:  true,
		Output:     "no protocol here",
		Structured: &Submission{FullTest: &fullTest},
	})
	if plan.Stage != StageApproved {
		t.Fatalf("full-test plan stage = %q", plan.Stage)
	}
}

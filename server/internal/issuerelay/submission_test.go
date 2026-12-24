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

// A status-only report stays valid and yields an empty card, which is the
// backward compatible shape for callers that predate the delivery metadata.
func TestFullTestSubmissionKeepsOptionalDeliveryMetadata(t *testing.T) {
	legacy, err := (FullTestSubmission{Status: "pass", Summary: "green"}).Normalize()
	if err != nil {
		t.Fatalf("normalize a status-only report: %v", err)
	}
	if !legacy.Delivery().IsZero() {
		t.Fatalf("a status-only report produced a card: %+v", legacy.Delivery())
	}

	normalized, err := (FullTestSubmission{
		Status:      "pass",
		CommitSHA:   "  abc1234  ",
		Branch:      " selfdev/relay-delivery-card ",
		DiffStat:    " 3 files changed ",
		DirtyFiles:  []string{" M a.go ", "", "?? b.go"},
		TestSummary: " make check green ",
	}).Normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	delivery := normalized.Delivery()
	if delivery.CommitSHA != "abc1234" || delivery.Branch != "selfdev/relay-delivery-card" ||
		delivery.DiffStat != "3 files changed" || delivery.TestSummary != "make check green" {
		t.Fatalf("delivery fields = %+v", delivery)
	}
	if len(delivery.DirtyFiles) != 2 || delivery.DirtyFiles[0] != "M a.go" || delivery.DirtyFiles[1] != "?? b.go" {
		t.Fatalf("dirty files = %+v", delivery.DirtyFiles)
	}
}

func TestClipDiffPreviewBoundsAndPreservesNewlineBoundary(t *testing.T) {
	// Empty or whitespace-only diff becomes empty string.
	if got := clipDiffPreview("  \n\r\n  ", MaxDiffPreviewBytes); got != "" {
		t.Fatalf("whitespace diff = %q, want empty", got)
	}

	// Leading spaces on context lines are preserved.
	sample := " context line\n+added\n-removed\n"
	if got := clipDiffPreview(sample, MaxDiffPreviewBytes); got != " context line\n+added\n-removed" {
		t.Fatalf("sample diff = %q", got)
	}

	// Exact boundary ending at newline keeps the full line before the newline.
	exact := "aaa\nbbb\nccc"
	if got := clipDiffPreview(exact, 7); got != "aaa\nbbb" {
		t.Fatalf("exact newline boundary = %q, want %q", got, "aaa\\nbbb")
	}

	// Overlong diff cuts cleanly at the previous newline boundary and stays <= MaxDiffPreviewBytes.
	line := "+" + strings.Repeat("a", 99) + "\n" // 101 bytes per line
	oversized := strings.Repeat(line, 200)
	got := clipDiffPreview(oversized, MaxDiffPreviewBytes)
	if len(got) == 0 || len(got) > MaxDiffPreviewBytes {
		t.Fatalf("len(clipped) = %d, want (0, %d]", len(got), MaxDiffPreviewBytes)
	}
	if !strings.HasSuffix(got, strings.Repeat("a", 99)) {
		t.Fatalf("clipped diff split mid-line; tail = %q", got[len(got)-10:])
	}

	// Single line exceeding limit stays valid UTF-8 and within maxBytes.
	utf8Line := "你好世界你好世界" // 24 bytes
	gotUTF8 := clipDiffPreview(utf8Line, 10)
	if len(gotUTF8) > 10 || gotUTF8 != "你好世" {
		t.Fatalf("utf8 clip = %q (len=%d), want %q", gotUTF8, len(gotUTF8), "你好世")
	}

	// FullTestSubmission normalizes DiffPreview and preserves IsZero behavior.
	sub, err := (FullTestSubmission{Status: "pass", DiffPreview: oversized}).Normalize()
	if err != nil {
		t.Fatalf("normalize diff preview: %v", err)
	}
	if len(sub.DiffPreview) != len(got) || sub.Delivery().DiffPreview != got {
		t.Fatalf("submission/delivery diff_preview mismatch: len(sub)=%d len(del)=%d want=%d",
			len(sub.DiffPreview), len(sub.Delivery().DiffPreview), len(got))
	}
	if (Delivery{DiffPreview: "+line"}).IsZero() {
		t.Fatal("delivery with only diff_preview reported IsZero() == true")
	}
}

// Only a PASS approval carries the reported card; an empty one is dropped so
// the handler can tell "no metadata" from a real handoff.
func TestFullTestPassCarriesDeliveryIntoTheApprovalPlan(t *testing.T) {
	delivery := Delivery{CommitSHA: "abc1234", Branch: "main"}
	plan := Next(Input{
		Stage:      StageFullTesting,
		Round:      1,
		Succeeded:  true,
		Output:     "no protocol here",
		Structured: &Submission{FullTest: &FullTestResult{Status: FullTestPass}, Delivery: &delivery},
	})
	if plan.Stage != StageApproved {
		t.Fatalf("stage = %q, want %q", plan.Stage, StageApproved)
	}
	if plan.Delivery == nil || plan.Delivery.CommitSHA != "abc1234" {
		t.Fatalf("plan delivery = %+v", plan.Delivery)
	}

	empty := Delivery{}
	plan = Next(Input{
		Stage:      StageFullTesting,
		Round:      1,
		Succeeded:  true,
		Output:     "no protocol here",
		Structured: &Submission{FullTest: &FullTestResult{Status: FullTestPass}, Delivery: &empty},
	})
	if plan.Delivery != nil {
		t.Fatalf("an empty card reached the plan: %+v", plan.Delivery)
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

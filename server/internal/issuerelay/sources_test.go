package issuerelay

import (
	"reflect"
	"strings"
	"testing"
)

func TestReviewSources(t *testing.T) {
	cases := []struct {
		name     string
		comments []string
		raw      string
		want     []string
	}{
		{"reply alone", nil, "VERDICT: APPROVE", []string{"VERDICT: APPROVE"}},
		{"comments oldest first, then the reply", []string{"first", "second"}, "reply", []string{"first", "second", "reply"}},
		{"comment alone", []string{"VERDICT: REVISE"}, "", []string{"VERDICT: REVISE"}},
		{"blank sources carry nothing", []string{"", "  "}, "\n", []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ReviewSources(tc.comments, tc.raw); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("sources = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestReviewSourcesParseAsOneReview(t *testing.T) {
	cases := []struct {
		name     string
		comments []string
		raw      string
		want     string
		items    int
	}{
		{"reply alone", nil, "VERDICT: APPROVE", VerdictApprove, 0},
		{"comment carries the protocol", []string{"VERDICT: REVISE\n[A] fix the nil check"}, "评审已作为新顶层评论发布，结论 `VERDICT: REVISE`", VerdictRevise, 1},
		{"comment alone", []string{"VERDICT: BLOCKED\n[B2] change the contract"}, "", VerdictBlocked, 1},
		{"blocking item in a comment outranks approval in the reply", []string{"[B2] change the contract"}, "VERDICT: APPROVE", VerdictBlocked, 1},
		{"verdict and findings split across both", []string{"VERDICT: REVISE"}, "VERDICT: APPROVE\n[A] fix it", VerdictRevise, 1},
		{"blocking item in a comment outranks a bare json approval", []string{"[A] fix it"}, `{"verdict":"APPROVE"}`, VerdictRevise, 1},
		{"blank comments carry nothing", []string{"", "  "}, "VERDICT: APPROVE", VerdictApprove, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutputs(ReviewSources(tc.comments, tc.raw)...)
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %q, want %q", got.Verdict, tc.want)
			}
			if len(got.Items) != tc.items {
				t.Fatalf("items = %+v, want %d", got.Items, tc.items)
			}
		})
	}
}

// A lead reply that only wraps up the comment must not reach the rationale:
// the parser absorbs every line after RATIONALE:, so the sources are never
// read as one text.
func TestMergeStageOutputLead(t *testing.T) {
	cases := []struct {
		name          string
		comments      []string
		raw           string
		decision      string
		cmd           string
		rationale     string
		wantRationale []string
	}{
		{name: "reply alone", raw: "LEAD_DECISION: A\nRATIONALE: from the reply", decision: "A", rationale: "from the reply"},
		{name: "comment carries the decision", comments: []string{"LEAD_DECISION: B\nRATIONALE: spec §2"}, raw: "Posted B1 decision comment", decision: "B", rationale: "spec §2"},
		{name: "reply carries the decision", comments: []string{"LEAD_DECISION: B\nRATIONALE: from the comment"}, raw: "LEAD_DECISION: B\nRATIONALE: from the reply", decision: "B", rationale: "from the reply"},
		{name: "newest comment wins", comments: []string{"LEAD_DECISION: B\nRATIONALE: draft", "LEAD_DECISION: B\nRATIONALE: final"}, raw: "posted", decision: "B", rationale: "final"},
		{name: "nothing parseable", comments: []string{"I would pick A."}, raw: "Posted B1 decision comment"},
		{name: "reply and comment conflict", comments: []string{"LEAD_DECISION: B\nRATIONALE: from the comment"}, raw: "LEAD_DECISION: A\nRATIONALE: from the reply", decision: LeadEscalateB2, wantRationale: []string{"A", "B"}},
		{name: "comments conflict", comments: []string{"LEAD_DECISION: A", "LEAD_DECISION: B"}, raw: "posted", decision: LeadEscalateB2, wantRationale: []string{"A", "B"}},
		{name: "escalation in one source only", comments: []string{"LEAD_DECISION: ESCALATE_B2\nRATIONALE: touches schema"}, raw: "LEAD_DECISION: A", decision: LeadEscalateB2, wantRationale: []string{"ESCALATE_B2", "A"}},
		{name: "reply names the command", raw: "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nRATIONALE: from the reply",
			decision: LeadUpdateFullTest, cmd: "go test ./a", rationale: "from the reply"},
		{name: "comment names the command", comments: []string{"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nRATIONALE: from the comment"},
			raw: "Posted the decision comment", decision: LeadUpdateFullTest, cmd: "go test ./a", rationale: "from the comment"},
		{name: "same command in both sources agrees", comments: []string{"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nRATIONALE: from the comment"},
			raw:      "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nRATIONALE: from the reply",
			decision: LeadUpdateFullTest, cmd: "go test ./a", rationale: "from the reply"},
		{name: "conflicting commands escalate", comments: []string{"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./b"},
			raw: "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a", decision: LeadEscalateB2, wantRationale: []string{"go test ./a", "go test ./b"}},
		{name: "command in one source only escalates", comments: []string{"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./b"},
			raw: "LEAD_DECISION: UPDATE_FULL_TEST", decision: LeadEscalateB2, wantRationale: []string{"go test ./b"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			merged := MergeStageOutput(StageB1Pending, tc.comments, tc.raw)
			got := ParseLeadOutput(merged)
			if got.Decision != tc.decision {
				t.Fatalf("decision = %q, want %q (text %q)", got.Decision, tc.decision, merged)
			}
			if tc.decision == LeadUpdateFullTest && got.FullTestCmd != tc.cmd {
				t.Fatalf("full test command = %q, want %q (text %q)", got.FullTestCmd, tc.cmd, merged)
			}
			if tc.rationale != "" && got.Rationale != tc.rationale {
				t.Fatalf("rationale = %q, want %q", got.Rationale, tc.rationale)
			}
			for _, want := range tc.wantRationale {
				if !strings.Contains(got.Rationale, want) {
					t.Fatalf("rationale = %q, want it to name %q", got.Rationale, want)
				}
			}
		})
	}
}

func TestMergeStageOutputFullTest(t *testing.T) {
	cases := []struct {
		name     string
		comments []string
		raw      string
		status   string
		summary  string
	}{
		{"reply alone", nil, "FULL_TEST: PASS\nfrom the reply", FullTestPass, "from the reply"},
		{"comment carries the report", []string{"FULL_TEST: PASS\nall green"}, "Posted the full test report", FullTestPass, "all green"},
		{"reply carries the report", []string{"FULL_TEST: PASS\nfrom the comment"}, "FULL_TEST: PASS\nfrom the reply", FullTestPass, "from the reply"},
		{"comment failure outranks reply pass", []string{"FULL_TEST: FAIL\nTestX failed"}, "FULL_TEST: PASS", FullTestFail, "TestX failed"},
		{"reply fix outranks comment pass", []string{"FULL_TEST: PASS"}, "FULL_TEST: FIXED_FOR_REVIEW\npatched", FullTestFixedForReview, "patched"},
		{"comment env block outranks reply pass", []string{"FULL_TEST: ENV_BLOCKED\nprotoc is missing"}, "FULL_TEST: PASS", FullTestEnvBlocked, "protoc is missing"},
		{"reply env block outranks comment fix", []string{"FULL_TEST: FIXED_FOR_REVIEW\npatched"}, "FULL_TEST: ENV_BLOCKED\nno toolchain", FullTestEnvBlocked, "no toolchain"},
		{"comment failure outranks reply env block", []string{"FULL_TEST: FAIL\nTestX failed"}, "FULL_TEST: ENV_BLOCKED\nprotoc is missing", FullTestFail, "TestX failed"},
		{"nothing parseable", []string{"tests passed I think"}, "Posted the full test report", FullTestUnknown, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			merged := MergeStageOutput(StageFullTesting, tc.comments, tc.raw)
			got := ParseFullTestOutput(merged)
			if got.Status != tc.status {
				t.Fatalf("status = %q, want %q (text %q)", got.Status, tc.status, merged)
			}
			if tc.summary != "" && got.Summary != tc.summary {
				t.Fatalf("summary = %q, want %q", got.Summary, tc.summary)
			}
		})
	}
}

func TestMergeStageOutputCoding(t *testing.T) {
	cases := []struct {
		name     string
		comments []string
		raw      string
		want     string
	}{
		{"reply is the summary", []string{"comment summary"}, "reply summary", "reply summary"},
		{"empty reply falls back to the comments", []string{"first comment", "second comment"}, "", "first comment\n\nsecond comment"},
		{"blank reply falls back to the comments", []string{"comment summary"}, " \n", "comment summary"},
		{"nothing anywhere", []string{"", "  "}, "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := MergeStageOutput(StageCoding, tc.comments, tc.raw); got != tc.want {
				t.Fatalf("output = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMergeStageOutputLeavesStagesWithoutAMergedTextAlone(t *testing.T) {
	for _, stage := range []string{StagePaused, StageReviewing} {
		if got := MergeStageOutput(stage, []string{"comment"}, "reply"); got != "reply" {
			t.Fatalf("%s output = %q, want the reply", stage, got)
		}
	}
}

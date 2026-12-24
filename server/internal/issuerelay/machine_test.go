package issuerelay

import (
	"strings"
	"testing"
)

func base(stage string, round int) Input {
	return Input{Stage: stage, Round: round, MaxContextRounds: 8, MaxTotalRounds: 10, HasLead: true, Succeeded: true}
}

func TestNextCodingGoesToReviewWithFreshOnlyAtRound9(t *testing.T) {
	for round := 1; round <= 10; round++ {
		in := base(StageCoding, round)
		in.Output = "done"
		p := Next(in)
		if p.Stage != StageReviewing || p.Dispatch != RoleReviewer || p.Round != round {
			t.Fatalf("round %d: %+v", round, p)
		}
		if want := round == 9; p.ForceFresh != want {
			t.Fatalf("round %d: ForceFresh = %v, want %v", round, p.ForceFresh, want)
		}
	}
}

func TestNextReviewRevisesIntoNextCodingRound(t *testing.T) {
	in := base(StageReviewing, 3)
	in.Output = "VERDICT: REVISE\n[A] fix it"
	p := Next(in)
	if p.Stage != StageCoding || p.Round != 4 || p.Dispatch != RoleCoder || p.ForceFresh {
		t.Fatalf("%+v", p)
	}
}

func TestNextReviewExhaustsAtRound10(t *testing.T) {
	in := base(StageReviewing, 10)
	in.Output = "VERDICT: REVISE\n[A] still broken"
	p := Next(in)
	if p.Stage != StageB2Blocked || p.NewDecision == nil || p.NewDecision.Category != DecisionB2 || !p.Notify {
		t.Fatalf("%+v", p)
	}
	if p.NewDecision.Title != "Limit reached: 10 rounds completed" {
		t.Fatalf("title = %q", p.NewDecision.Title)
	}
}

func TestNextReviewB2Blocks(t *testing.T) {
	in := base(StageReviewing, 2)
	in.Output = "VERDICT: BLOCKED\n[B2] add column\nOption A: migrate\nOption B: reuse\nRecommended: A"
	p := Next(in)
	if p.Stage != StageB2Blocked || !p.Notify || len(p.NewDecision.Options) != 2 || !p.NewDecision.Options[0].Recommended {
		t.Fatalf("%+v", p)
	}
}

func TestNextReviewB1GoesToLeadOrEscalatesWithoutOne(t *testing.T) {
	in := base(StageReviewing, 2)
	in.Output = "VERDICT: REVISE\n[B1] cache?\nOption A: yes\nOption B: no"
	p := Next(in)
	if p.Stage != StageB1Pending || p.Dispatch != RoleLead || p.NewDecision.Category != DecisionB1 || p.Notify {
		t.Fatalf("%+v", p)
	}
	in.HasLead = false
	p = Next(in)
	if p.Stage != StageB2Blocked || p.NewDecision.Category != DecisionB2 || !p.Notify {
		t.Fatalf("no lead: %+v", p)
	}
}

func TestNextReviewApproveGoesToFullTestOrApproved(t *testing.T) {
	in := base(StageReviewing, 4)
	in.Output = "VERDICT: APPROVE"
	if p := Next(in); p.Stage != StageApproved || p.Dispatch != RoleNone {
		t.Fatalf("no full cmd: %+v", p)
	}
	in.FullTestCmd = "make check"
	if p := Next(in); p.Stage != StageFullTesting || p.Dispatch != RoleCoder || p.Round != 4 {
		t.Fatalf("full cmd: %+v", p)
	}
}

func TestNextReviewApproveWithBlockingItemDoesNotApprove(t *testing.T) {
	in := base(StageReviewing, 4)
	in.FullTestCmd = "make check"
	in.Output = "VERDICT: APPROVE\n[A] one more thing"
	if p := Next(in); p.Stage != StageCoding {
		t.Fatalf("%+v", p)
	}
}

func TestNextReviewUnparseableBlocks(t *testing.T) {
	in := base(StageReviewing, 4)
	in.Output = "looks great to me"
	if p := Next(in); p.Stage != StageB2Blocked || !p.Notify {
		t.Fatalf("%+v", p)
	}
}

// The block for an unparseable review shows a person every text the reviewer
// left, not only the reply.
func TestNextReviewUnparseableShowsEverySource(t *testing.T) {
	in := base(StageReviewing, 4)
	in.Output = "posted my review as a comment"
	in.ReviewSources = []string{"looks great to me", in.Output}
	p := Next(in)
	if p.Stage != StageB2Blocked || p.NewDecision == nil {
		t.Fatalf("%+v", p)
	}
	for _, source := range in.ReviewSources {
		if !strings.Contains(p.NewDecision.Context, source) {
			t.Fatalf("context = %q, want it to carry %q", p.NewDecision.Context, source)
		}
	}
}

func TestNextLeadDecision(t *testing.T) {
	in := base(StageB1Pending, 3)
	in.B1Title = "cache?"
	in.B1Options = []Option{{ID: "A", Label: "yes"}, {ID: "B", Label: "no"}}
	in.Output = "LEAD_DECISION: B\nRATIONALE: simpler"
	p := Next(in)
	if p.Stage != StageCoding || p.Round != 4 || p.ResolveB1 == nil || p.ResolveB1.Chosen != "B" || p.ResolveB1.Escalated {
		t.Fatalf("%+v", p)
	}

	in.Output = "LEAD_DECISION: ESCALATE_B2\nRATIONALE: schema"
	p = Next(in)
	if p.Stage != StageB2Blocked || p.ResolveB1 == nil || !p.ResolveB1.Escalated || p.NewDecision.Category != DecisionB2 || len(p.NewDecision.Options) != 2 {
		t.Fatalf("escalate: %+v", p)
	}

	in.Output = "no idea"
	if p = Next(in); p.Stage != StageB2Blocked {
		t.Fatalf("garbage must escalate: %+v", p)
	}
}

// The lead owns the test command and the verdict on an environment block, so
// neither answer sends the coder back for a coding round; the re-test spends a
// round of the budget instead.
func TestNextLeadDecisionOnTestCommand(t *testing.T) {
	in := base(StageB1Pending, 3)
	in.B1Title = "Full test blocked by environment"
	in.B1Context = "protoc is not installed"

	in.Output = "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg"
	p := Next(in)
	if p.Stage != StageFullTesting || p.Round != 4 || p.Dispatch != RoleCoder || p.ForceFresh {
		t.Fatalf("update: %+v", p)
	}
	if p.FullTestCmd != "go test ./internal/issuerelay" {
		t.Fatalf("update: full test command = %q", p.FullTestCmd)
	}
	if !strings.Contains(p.Handoff, "go test ./internal/issuerelay") || !strings.Contains(p.Handoff, "Relay round 4/10 — Full test") {
		t.Fatalf("update: handoff = %q", p.Handoff)
	}
	if p.Summary != "narrow to affected pkg" || p.ResolveB1 == nil || p.ResolveB1.Chosen != LeadUpdateFullTest ||
		p.ResolveB1.Rationale != "narrow to affected pkg" || p.ResolveB1.Escalated {
		t.Fatalf("update: %+v", p)
	}

	in.Output = "LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: unrelated host environment"
	p = Next(in)
	if p.Stage != StageApproved || p.Round != 3 || p.Dispatch != RoleNone || p.Handoff != "" || p.Notify {
		t.Fatalf("approve as is: %+v", p)
	}
	if p.FullTestCmd != "" || p.Summary != "unrelated host environment" || p.ResolveB1 == nil ||
		p.ResolveB1.Chosen != LeadApproveAsIs || p.ResolveB1.Escalated {
		t.Fatalf("approve as is: %+v", p)
	}
}

// The two test-command answers settle a full test the host could not run. On a
// reviewer's B1 they would approve or re-test code the reviewer asked to
// revise, so a person settles it instead.
func TestNextLeadDecisionOnReviewerB1RejectsTestCommandAnswers(t *testing.T) {
	for _, output := range []string{
		"LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: the trade-off is not worth a round",
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: the trade-off is not worth a round",
	} {
		in := base(StageB1Pending, 3)
		in.B1Title = "cache the lookup?"
		in.B1Context = "[B1] cache the lookup?\n  Option A: in-memory map\n  Option B: no cache"
		in.B1Options = []Option{{ID: "A", Label: "in-memory map"}, {ID: "B", Label: "no cache"}}
		in.Output = output
		lead := ParseLeadOutput(output)
		p := Next(in)
		if p.Stage != StageB2Blocked || p.Dispatch != RoleNone || !p.Notify || p.FullTestCmd != "" || p.Round != 3 {
			t.Fatalf("%s: %+v", lead.Decision, p)
		}
		if !strings.Contains(p.BlockedReason, lead.Decision) || !strings.Contains(p.BlockedReason, "reviewer's B1") {
			t.Fatalf("%s: blocked reason = %q", lead.Decision, p.BlockedReason)
		}
		if p.NewDecision == nil || p.NewDecision.Category != DecisionB2 || p.NewDecision.Title != in.B1Title ||
			len(p.NewDecision.Options) != 2 {
			t.Fatalf("%s: decision = %+v", lead.Decision, p.NewDecision)
		}
		if p.ResolveB1 == nil || p.ResolveB1.Chosen != lead.Decision || !p.ResolveB1.Escalated ||
			p.ResolveB1.Rationale != "the trade-off is not worth a round" || p.Summary != "the trade-off is not worth a round" {
			t.Fatalf("%s: %+v", lead.Decision, p)
		}
	}
}

// A reviewer's finding whose first line happens to read like a blocked full
// test is still a trade-off: it carries options, and the test-command answers
// would approve or re-test code the reviewer asked to revise.
func TestNextLeadDecisionOnReviewerB1TitledLikeABlockedFullTest(t *testing.T) {
	for _, output := range []string{
		"LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: the host lacks protoc",
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: the host lacks protoc",
	} {
		in := base(StageB1Pending, 3)
		in.B1Title = "Full test blocked by environment"
		in.B1Options = []Option{{ID: "A", Label: "in-memory map"}, {ID: "B", Label: "no cache"}}
		in.Output = output
		lead := ParseLeadOutput(output)
		p := Next(in)
		if p.Stage != StageB2Blocked || p.Dispatch != RoleNone || !p.Notify || p.FullTestCmd != "" {
			t.Fatalf("%s: %+v", lead.Decision, p)
		}
		if p.NewDecision == nil || p.NewDecision.Category != DecisionB2 || len(p.NewDecision.Options) != 2 {
			t.Fatalf("%s: decision = %+v", lead.Decision, p.NewDecision)
		}
		if p.ResolveB1 == nil || p.ResolveB1.Chosen != lead.Decision || !p.ResolveB1.Escalated {
			t.Fatalf("%s: %+v", lead.Decision, p)
		}
	}
}

// A blocked host and a lead that keeps proposing commands must reach the
// budget: every re-test costs a round, so the loop ends on a person.
func TestNextFullTestEnvBlockedLeadCyclesEndAtTheBudget(t *testing.T) {
	in := base(StageFullTesting, 1)
	in.FullTestCmd = "make check"
	in.Output = "FULL_TEST: ENV_BLOCKED\nprotoc is not installed"
	cycles := 0
	for {
		p := Next(in)
		if p.Stage == StageB1Pending {
			if p.Round != in.Round || p.Dispatch != RoleLead {
				t.Fatalf("cycle %d: %+v", cycles, p)
			}
			in.Stage, in.Round, in.B1Title = StageB1Pending, p.Round, p.NewDecision.Title
			in.Output = "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg"
			continue
		}
		if p.Stage == StageFullTesting {
			cycles++
			if p.Round != in.Round+1 || cycles > in.MaxTotalRounds {
				t.Fatalf("cycle %d: %+v", cycles, p)
			}
			in.Stage, in.Round, in.FullTestCmd = StageFullTesting, p.Round, p.FullTestCmd
			in.Output = "FULL_TEST: ENV_BLOCKED\nprotoc is not installed"
			continue
		}
		if p.Stage != StageB2Blocked || !p.Notify || cycles != in.MaxTotalRounds-1 || in.Round != in.MaxTotalRounds {
			t.Fatalf("cycle %d at round %d: %+v", cycles, in.Round, p)
		}
		if p.BlockedReason != "Limit reached: 10 rounds completed" || p.NewDecision == nil || p.NewDecision.Category != DecisionB2 {
			t.Fatalf("cycle %d: %+v", cycles, p)
		}
		if p.ResolveB1 == nil || p.ResolveB1.Chosen != LeadUpdateFullTest || p.ResolveB1.Escalated || p.FullTestCmd != "" {
			t.Fatalf("cycle %d: %+v", cycles, p)
		}
		return
	}
}

// A lead that replaces the command without naming one leaves the run with
// nothing to run, so a person settles it.
func TestNextLeadDecisionWithoutACommandEscalates(t *testing.T) {
	in := base(StageB1Pending, 3)
	in.B1Title = "Full test blocked by environment"
	in.Output = "LEAD_DECISION: UPDATE_FULL_TEST\nRATIONALE: narrow to affected pkg"
	p := Next(in)
	if p.Stage != StageB2Blocked || !p.Notify || p.FullTestCmd != "" || p.Dispatch != RoleNone || p.Handoff != "" {
		t.Fatalf("%+v", p)
	}
	if p.NewDecision == nil || p.NewDecision.Category != DecisionB2 || p.ResolveB1 == nil ||
		!p.ResolveB1.Escalated || p.ResolveB1.Chosen != LeadEscalateB2 || p.Summary != "narrow to affected pkg" {
		t.Fatalf("%+v", p)
	}
}

func TestNextLeadDecisionAtRoundLimitBlocks(t *testing.T) {
	in := base(StageB1Pending, 10)
	in.Output = "LEAD_DECISION: A"
	if p := Next(in); p.Stage != StageB2Blocked {
		t.Fatalf("%+v", p)
	}

	// The re-test spends the round that is left, so the last round has none to
	// give: the lead's command is recorded and a person takes over.
	in.B1Title = "Full test blocked by environment"
	in.Output = "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg"
	p := Next(in)
	if p.Stage != StageB2Blocked || p.Dispatch != RoleNone || !p.Notify || p.FullTestCmd != "" {
		t.Fatalf("%+v", p)
	}
	if p.BlockedReason != "Limit reached: 10 rounds completed" || p.NewDecision == nil || p.NewDecision.Category != DecisionB2 {
		t.Fatalf("%+v", p)
	}
	if p.ResolveB1 == nil || p.ResolveB1.Chosen != LeadUpdateFullTest || p.ResolveB1.Escalated {
		t.Fatalf("%+v", p)
	}
}

func TestNextFullTest(t *testing.T) {
	in := base(StageFullTesting, 5)
	in.FullTestCmd = "make check"

	in.Output = "FULL_TEST: PASS"
	if p := Next(in); p.Stage != StageApproved {
		t.Fatalf("pass: %+v", p)
	}
	in.Output = "FULL_TEST: FAIL\nTestX"
	if p := Next(in); p.Stage != StageCoding || p.Round != 6 || p.Dispatch != RoleCoder {
		t.Fatalf("fail: %+v", p)
	}
	in.Output = "FULL_TEST: FIXED_FOR_REVIEW\npatched"
	if p := Next(in); p.Stage != StageReviewing || p.Round != 6 || p.Dispatch != RoleReviewer || p.ForceFresh {
		t.Fatalf("fixed: %+v", p)
	}
	in.Round = 8
	if p := Next(in); p.Round != 9 || !p.ForceFresh {
		t.Fatalf("fixed into round 9 must be fresh: %+v", p)
	}
	in.Round = 10
	if p := Next(in); p.Stage != StageB2Blocked {
		t.Fatalf("fixed at limit: %+v", p)
	}
	in.Output = "FULL_TEST: FAIL"
	if p := Next(in); p.Stage != StageB2Blocked {
		t.Fatalf("fail at limit: %+v", p)
	}
	in.Round = 5
	in.Output = "who knows"
	if p := Next(in); p.Stage != StageB2Blocked {
		t.Fatalf("unknown must block, never pass: %+v", p)
	}
}

// An environment block is a question for a person when no lead is configured,
// not a coding round: the coder cannot install the missing toolchain by
// editing the issue's code.
func TestNextFullTestEnvBlockedSurfacesB2(t *testing.T) {
	for _, round := range []int{1, 10} {
		in := base(StageFullTesting, round)
		in.HasLead = false
		in.FullTestCmd = "make check"
		in.Output = "FULL_TEST: ENV_BLOCKED\nprotoc is not installed; baseline build fails without it"
		p := Next(in)
		if p.Stage != StageB2Blocked || p.Round != round || p.Dispatch != RoleNone || !p.Notify {
			t.Fatalf("round %d: %+v", round, p)
		}
		if p.BlockedReason != "Full test blocked by environment" {
			t.Fatalf("round %d: blocked reason = %q", round, p.BlockedReason)
		}
		if p.NewDecision == nil || p.NewDecision.Category != DecisionB2 || p.NewDecision.Title != "Full test blocked by environment" {
			t.Fatalf("round %d: decision = %+v", round, p.NewDecision)
		}
		if !strings.Contains(p.NewDecision.Context, "protoc is not installed") {
			t.Fatalf("round %d: decision context = %q", round, p.NewDecision.Context)
		}
		if p.Summary != "protoc is not installed; baseline build fails without it" {
			t.Fatalf("round %d: summary = %q", round, p.Summary)
		}
	}
}

// With a lead the same block is the lead's call: the review already approved,
// so what is left is the test command and the host it runs on.
func TestNextFullTestEnvBlockedGoesToLead(t *testing.T) {
	for _, round := range []int{1, 10} {
		in := base(StageFullTesting, round)
		in.FullTestCmd = "make check"
		in.Output = "FULL_TEST: ENV_BLOCKED\nprotoc is not installed; baseline build fails without it"
		p := Next(in)
		if p.Stage != StageB1Pending || p.Round != round || p.Dispatch != RoleLead || p.Notify || p.BlockedReason != "" {
			t.Fatalf("round %d: %+v", round, p)
		}
		if p.NewDecision == nil || p.NewDecision.Category != DecisionB1 || p.NewDecision.Title != "Full test blocked by environment" {
			t.Fatalf("round %d: decision = %+v", round, p.NewDecision)
		}
		if p.NewDecision.Context != "protoc is not installed; baseline build fails without it" || len(p.NewDecision.Options) != 0 {
			t.Fatalf("round %d: decision context = %q options = %+v", round, p.NewDecision.Context, p.NewDecision.Options)
		}
		for _, want := range []string{
			"Current full_test_cmd: make check",
			"protoc is not installed",
			"LEAD_DECISION: UPDATE_FULL_TEST | APPROVE_AS_IS | ESCALATE_B2",
		} {
			if !strings.Contains(p.Handoff, want) {
				t.Fatalf("round %d: handoff = %q, want it to carry %q", round, p.Handoff, want)
			}
		}
		if p.Summary != "protoc is not installed; baseline build fails without it" {
			t.Fatalf("round %d: summary = %q", round, p.Summary)
		}
	}
}

func TestNextFullTestEnvBlockedClipsSummary(t *testing.T) {
	for _, hasLead := range []bool{true, false} {
		in := base(StageFullTesting, 3)
		in.HasLead = hasLead
		in.Output = "FULL_TEST: ENV_BLOCKED\n" + strings.Repeat("é", summaryMaxRunes*2)
		p := Next(in)
		if n := len([]rune(p.Summary)); n != summaryMaxRunes+1 {
			t.Fatalf("has lead %v: summary has %d runes, want %d plus the ellipsis", hasLead, n, summaryMaxRunes)
		}
	}
}

func TestNextFailureBlocks(t *testing.T) {
	for _, stage := range []string{StageCoding, StageReviewing, StageB1Pending, StageFullTesting} {
		in := base(stage, 2)
		in.Succeeded = false
		in.Output = "daemon crashed\nstack"
		p := Next(in)
		if p.Stage != StageB2Blocked || !p.Notify || p.BlockedReason == "" || p.NewDecision == nil {
			t.Fatalf("%s: %+v", stage, p)
		}
	}
}

func TestResolveNextRoundGrowsBudgetOnlyWhenExhausted(t *testing.T) {
	if next, budget := ResolveNextRound(4, 10); next != 5 || budget != 10 {
		t.Fatalf("mid-run: %d/%d", next, budget)
	}
	if next, budget := ResolveNextRound(10, 10); next != 11 || budget != 11 {
		t.Fatalf("exhausted: %d/%d", next, budget)
	}
}

func TestResumeStage(t *testing.T) {
	cases := []struct {
		stage string
		round int
		role  string
		fresh bool
	}{
		{StageCoding, 3, RoleCoder, false},
		{StageReviewing, 3, RoleReviewer, false},
		{StageReviewing, 9, RoleReviewer, true},
		{StageB1Pending, 3, RoleLead, false},
		{StageFullTesting, 3, RoleCoder, false},
		{StageApproved, 3, RoleNone, false},
	}
	for _, tc := range cases {
		role, fresh := ResumeStage(tc.stage, tc.round, 8)
		if role != tc.role || fresh != tc.fresh {
			t.Fatalf("%s/%d => %q,%v", tc.stage, tc.round, role, fresh)
		}
	}
}

func TestDeliveryNormalizationCapsDirtyFiles(t *testing.T) {
	files := make([]string, 0, 210)
	files = append(files, "   ", "\t")
	files = append(files, "  M "+strings.Repeat("a", 600)+"  ")
	for i := range 205 {
		files = append(files, "?? file-"+string(rune('a'+(i%26))))
	}
	sub, err := (FullTestSubmission{
		Status:     FullTestPass,
		DirtyFiles: files,
	}).Normalize()
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	delivery := sub.Delivery()
	if len(delivery.DirtyFiles) != 200 {
		t.Fatalf("dirty_files count = %d, want 200", len(delivery.DirtyFiles))
	}
	if n := len([]rune(delivery.DirtyFiles[0])); n != 513 {
		t.Fatalf("clipped dirty_file rune len = %d, want 513 (512 + ellipsis)", n)
	}
}

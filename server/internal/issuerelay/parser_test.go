package issuerelay

import (
	"strings"
	"testing"
)

func TestParseReviewOutputVerdicts(t *testing.T) {
	cases := []struct {
		name       string
		raw        string
		want       string
		downgraded bool
	}{
		{"explicit approve", "Looks good.\nVERDICT: APPROVE\n[D] style nit, ignoring", VerdictApprove, false},
		{"markdown wrapped", "- **VERDICT: APPROVE**", VerdictApprove, false},
		{"lowercase", "verdict: revise\n[A] rename x", VerdictRevise, false},
		{"fullwidth colon", "VERDICT：REVISE\n[A] fix", VerdictRevise, false},
		{"blocked", "VERDICT: BLOCKED", VerdictBlocked, false},
		{"empty", "", VerdictUnknown, false},
		{"prose only", "I think this is fine, approve it.", VerdictUnknown, false},
		{"approve prefix word is not a verdict", "VERDICT: APPROVED-ISH", VerdictUnknown, false},
		{"approve with A item is revise", "VERDICT: APPROVE\n[A] missing nil check", VerdictRevise, true},
		{"approve with B1 item is revise", "VERDICT: APPROVE\n[B1] cache or not", VerdictRevise, true},
		{"approve with B2 item is blocked", "VERDICT: APPROVE\n[B2] drop a column", VerdictBlocked, true},
		{"approve with only D stays approve", "VERDICT: APPROVE\n[D] ignoring", VerdictApprove, false},
		{"most restrictive verdict wins", "e.g. VERDICT: APPROVE\nVERDICT: REVISE\n[A] x", VerdictRevise, false},
		{"missing verdict with B2", "[B2] change the API contract", VerdictBlocked, false},
		{"missing verdict with A", "[A] do it", VerdictRevise, false},
		{"quoted example cannot approve a block", "VERDICT: APPROVE\nVERDICT: BLOCKED", VerdictBlocked, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutput(tc.raw)
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %q, want %q", got.Verdict, tc.want)
			}
			if got.Downgraded != tc.downgraded {
				t.Fatalf("downgraded = %v, want %v", got.Downgraded, tc.downgraded)
			}
		})
	}
}

func TestParseReviewOutputItems(t *testing.T) {
	raw := `VERDICT: REVISE
[A] add a nil check in loader
[B1] Cache the lookup?
  Option A: in-memory map
  Option B: no cache
  Recommended: B
[B2]: Add a column to issue
- Option A: new migration
- Option B: reuse metadata
- Recommended: Option A (spec says so)
[D] naming nit - matches existing code`
	got := ParseReviewOutput(raw)
	// A [B2] item is a human red line, so even a REVISE verdict blocks.
	if got.Verdict != VerdictBlocked || len(got.Items) != 4 {
		t.Fatalf("got %+v", got)
	}
	b1 := got.ItemsOf(CategoryB1)[0]
	if b1.Text != "Cache the lookup?" || b1.OptionA != "in-memory map" || b1.OptionB != "no cache" || b1.Recommended != "B" {
		t.Fatalf("b1 = %+v", b1)
	}
	b2 := got.ItemsOf(CategoryB2)[0]
	if b2.Text != "Add a column to issue" || b2.OptionA != "new migration" || b2.Recommended != "A" {
		t.Fatalf("b2 = %+v", b2)
	}
	if len(got.ItemsOf(CategoryD)) != 1 || len(got.ItemsOf(CategoryA)) != 1 {
		t.Fatalf("items = %+v", got.Items)
	}
}

func TestParseReviewOutputOptionsBindToTheirItem(t *testing.T) {
	got := ParseReviewOutput("VERDICT: REVISE\n[A] first\nOption A: stray\n[B1] second\nOption A: real")
	if got.ItemsOf(CategoryA)[0].OptionA != "stray" {
		t.Fatalf("A item lost its own option: %+v", got.Items)
	}
	if got.ItemsOf(CategoryB1)[0].OptionA != "real" {
		t.Fatalf("B1 item = %+v", got.ItemsOf(CategoryB1)[0])
	}
}

func TestParseReviewOutputJSONFallback(t *testing.T) {
	fenced := "Result:\n```json\n" + `{"verdict":"revise","items":[{"category":"b1","text":"pick one","option_a":"x","option_b":"y","recommended":"a"},{"category":"zzz","text":"dropped"}]}` + "\n```"
	got := ParseReviewOutput(fenced)
	if got.Verdict != VerdictRevise || len(got.Items) != 1 {
		t.Fatalf("got %+v", got)
	}
	if it := got.Items[0]; it.Category != CategoryB1 || it.OptionA != "x" || it.Recommended != "A" {
		t.Fatalf("item = %+v", it)
	}

	bare := ParseReviewOutput(`{"verdict":"APPROVE","items":[]}`)
	if bare.Verdict != VerdictApprove {
		t.Fatalf("bare json verdict = %q", bare.Verdict)
	}

	blocking := ParseReviewOutput(`{"verdict":"APPROVE","items":[{"category":"B2","text":"contract"}]}`)
	if blocking.Verdict != VerdictBlocked || !blocking.Downgraded {
		t.Fatalf("json approve with B2 must block: %+v", blocking)
	}
}

func TestParseReviewOutputTextWinsOverJSON(t *testing.T) {
	raw := "VERDICT: REVISE\n[A] x\n```json\n{\"verdict\":\"APPROVE\"}\n```"
	if got := ParseReviewOutput(raw); got.Verdict != VerdictRevise {
		t.Fatalf("verdict = %q", got.Verdict)
	}
}

// A text verdict and a JSON item block are two halves of one review. Reading
// only one of them let "VERDICT: APPROVE" approve a review whose blocking
// items arrived in the fenced JSON.
func TestParseReviewOutputMergesTextVerdictWithJSONItems(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			"approve text with A item in json",
			"VERDICT: APPROVE\n```json\n{\"items\":[{\"category\":\"A\",\"text\":\"fix the nil check\"}]}\n```",
			VerdictRevise,
		},
		{
			"approve text with B1 item in json",
			"VERDICT: APPROVE\n```json\n{\"items\":[{\"category\":\"B1\",\"text\":\"pick a cache\"}]}\n```",
			VerdictRevise,
		},
		{
			"approve text with B2 item in json",
			"VERDICT: APPROVE\n```json\n{\"items\":[{\"category\":\"B2\",\"text\":\"change the contract\"}]}\n```",
			VerdictBlocked,
		},
		{
			"approve text and approve json with B2 item",
			"VERDICT: APPROVE\n```json\n{\"verdict\":\"APPROVE\",\"items\":[{\"category\":\"B2\",\"text\":\"change the contract\"}]}\n```",
			VerdictBlocked,
		},
		{
			"json revise outranks approve text",
			"VERDICT: APPROVE\n```json\n{\"verdict\":\"REVISE\",\"items\":[]}\n```",
			VerdictRevise,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutput(tc.raw)
			if got.Verdict == VerdictApprove {
				t.Fatalf("merged verdict = %q; blocking items in one half must not approve", got.Verdict)
			}
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %q, want %q", got.Verdict, tc.want)
			}
		})
	}
}

func TestParseReviewOutputMergesItemsFromTextAndJSON(t *testing.T) {
	raw := "VERDICT: REVISE\n[A] from text\n```json\n" +
		"{\"items\":[{\"category\":\"A\",\"text\":\"from text\",\"option_a\":\"x\"},{\"category\":\"B1\",\"text\":\"from json\"}]}" +
		"\n```"
	got := ParseReviewOutput(raw)
	if len(got.Items) != 2 {
		t.Fatalf("items = %+v, want the shared A item deduplicated and both distinct findings kept", got.Items)
	}
	if len(got.ItemsOf(CategoryA)) != 1 || len(got.ItemsOf(CategoryB1)) != 1 {
		t.Fatalf("items = %+v", got.Items)
	}
	if got.ItemsOf(CategoryA)[0].OptionA != "x" {
		t.Fatalf("deduplicated A item lost its option: %+v", got.ItemsOf(CategoryA)[0])
	}
}

func TestParseReviewOutputMergesEveryFencedJSONBlock(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			"approve block then B2 block",
			"```json\n{\"verdict\":\"APPROVE\"}\n```\n\n```json\n{\"items\":[{\"category\":\"B2\",\"text\":\"contract\"}]}\n```",
			VerdictBlocked,
		},
		{
			"approve block then B1 block",
			"```json\n{\"verdict\":\"APPROVE\"}\n```\n```json\n{\"items\":[{\"category\":\"B1\",\"text\":\"pick a cache\"}]}\n```",
			VerdictRevise,
		},
		{
			"approve block then A block",
			"```json\n{\"verdict\":\"APPROVE\"}\n```\n```json\n{\"items\":[{\"category\":\"A\",\"text\":\"add the nil check\"}]}\n```",
			VerdictRevise,
		},
		{
			"revise text with B2 item",
			"VERDICT: REVISE\n[B2] change the API contract",
			VerdictBlocked,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutput(tc.raw)
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %q, want %q; every half of the review must be read", got.Verdict, tc.want)
			}
		})
	}
}

func TestParseReviewOutputMalformedJSONIsUnknown(t *testing.T) {
	for _, raw := range []string{"{not json", "```json\n{\"verdict\": \n```", `{"verdict":"MAYBE"}`, `{"items":"x"}`} {
		if got := ParseReviewOutput(raw); got.Verdict != VerdictUnknown {
			t.Fatalf("%q => %q, want UNKNOWN", raw, got.Verdict)
		}
	}
}

func TestParseReviewOutputsReadsMirroredBareJSON(t *testing.T) {
	answer := `{"verdict":"APPROVE","items":[]}`
	if got := ParseReviewOutputs(answer, answer); got.Verdict != VerdictApprove || len(got.Items) != 0 {
		t.Fatalf("got %+v, want the approval both copies state", got)
	}
}

func TestParseReviewOutputsCountsAMirroredFindingOnce(t *testing.T) {
	answer := "VERDICT: REVISE\n[A] fix the nil check\n[B1] cache the lookup?\nOption A: in-memory map\nOption B: no cache\nRecommended: B"
	got := ParseReviewOutputs(answer, answer)
	if got.Verdict != VerdictRevise || len(got.Items) != 2 {
		t.Fatalf("got %+v, want each finding once", got)
	}
	if b1 := got.ItemsOf(CategoryB1)[0]; b1.OptionA != "in-memory map" || b1.OptionB != "no cache" || b1.Recommended != "B" {
		t.Fatalf("b1 = %+v, want the options the mirrored copy carried", b1)
	}
}

func TestParseReviewOutputsKeepsOptionsOutOfAnotherSource(t *testing.T) {
	got := ParseReviewOutputs("[B2] add a column to issue", "Option A: new migration\nOption B: reuse metadata\nRecommended: B")
	if got.Verdict != VerdictBlocked || len(got.Items) != 1 {
		t.Fatalf("got %+v", got)
	}
	if b2 := got.Items[0]; b2.OptionA != "" || b2.OptionB != "" || b2.Recommended != "" {
		t.Fatalf("b2 = %+v, want no options from a source that states no finding", b2)
	}
}

func TestParseReviewOutputsKeepsTheStrictestVerdict(t *testing.T) {
	cases := []struct {
		name       string
		sources    []string
		want       string
		downgraded bool
	}{
		{"revise outranks approve", []string{"VERDICT: REVISE\n[A] fix it", "VERDICT: APPROVE"}, VerdictRevise, false},
		{"blocking item outranks approve", []string{"[A] fix it", "VERDICT: APPROVE"}, VerdictRevise, true},
		{"red line outranks approve", []string{"[B2] change the contract", "VERDICT: APPROVE"}, VerdictBlocked, true},
		{"nothing parseable", []string{"looks fine", "", "  "}, VerdictUnknown, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutputs(tc.sources...)
			if got.Verdict != tc.want || got.Downgraded != tc.downgraded {
				t.Fatalf("got %+v, want %s downgraded=%v", got, tc.want, tc.downgraded)
			}
		})
	}
}

func TestParseLeadOutput(t *testing.T) {
	cases := []struct {
		name      string
		raw       string
		decision  string
		cmd       string
		rationale string
	}{
		{"A", "LEAD_DECISION: A\nRATIONALE: spec says so", "A", "", "spec says so"},
		{"B lowercase", "lead_decision: b\nrationale: cheaper", "B", "", "cheaper"},
		{"escalate", "LEAD_DECISION: ESCALATE_B2\nRATIONALE: touches schema", LeadEscalateB2, "", "touches schema"},
		{"escalate loose", "LEAD_DECISION: escalate b2", LeadEscalateB2, "", ""},
		{"markdown", "**LEAD_DECISION: A**\n**RATIONALE:** because", "A", "", "because"},
		{"multiline rationale", "LEAD_DECISION: B\nRATIONALE: first\nsecond line", "B", "", "first\nsecond line"},
		{"conflict escalates", "LEAD_DECISION: A\nLEAD_DECISION: B", LeadEscalateB2, "", ""},
		{"repeat same", "LEAD_DECISION: A\nLEAD_DECISION: A", "A", "", ""},
		{"none", "I would pick A.", "", "", ""},
		{"not a letter", "LEAD_DECISION: ALPHA", "", "", ""},
		{"empty", "", "", "", ""},
		{"approve as is", "LEAD_DECISION: APPROVE_AS_IS\nRATIONALE: unrelated host environment", LeadApproveAsIs, "", "unrelated host environment"},
		{"approve as is loose", "lead_decision: approve as-is", LeadApproveAsIs, "", ""},
		{"approve alone is not a lead decision", "LEAD_DECISION: APPROVE", "", "", ""},
		{"update full test", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./internal/issuerelay\nRATIONALE: narrow to affected pkg",
			LeadUpdateFullTest, "go test ./internal/issuerelay", "narrow to affected pkg"},
		{"update full test loose", "lead_decision: update full-test\nfull_test_cmd：make check", LeadUpdateFullTest, "make check", ""},
		{"command after the rationale", "LEAD_DECISION: UPDATE_FULL_TEST\nRATIONALE: narrow\nFULL_TEST_CMD: go test ./a\nto the affected package",
			LeadUpdateFullTest, "go test ./a", "narrow"},
		{"backtick wrapped command", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: `go test -run \"TestFoo\" ./pkg`",
			LeadUpdateFullTest, `go test -run "TestFoo" ./pkg`, ""},
		{"bold label", "LEAD_DECISION: UPDATE_FULL_TEST\n**FULL_TEST_CMD:** `make check`", LeadUpdateFullTest, "make check", ""},
		{"bulleted bold label", "LEAD_DECISION: UPDATE_FULL_TEST\n- **FULL_TEST_CMD**: `make check`", LeadUpdateFullTest, "make check", ""},
		{"bold code value", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: **`make check`**", LeadUpdateFullTest, "make check", ""},
		{"italic label", "LEAD_DECISION: UPDATE_FULL_TEST\n*FULL_TEST_CMD:* make check", LeadUpdateFullTest, "make check", ""},
		{"whole line code span", "LEAD_DECISION: UPDATE_FULL_TEST\n`FULL_TEST_CMD: make check`", LeadUpdateFullTest, "make check", ""},
		{"bulleted code span", "LEAD_DECISION: UPDATE_FULL_TEST\n- `FULL_TEST_CMD: make check`", LeadUpdateFullTest, "make check", ""},
		{"code label", "LEAD_DECISION: UPDATE_FULL_TEST\n`FULL_TEST_CMD`: `make check`", LeadUpdateFullTest, "make check", ""},
		{"markdown keeps inner quotes flags and &&", "LEAD_DECISION: UPDATE_FULL_TEST\n**FULL_TEST_CMD:** `go test -run \"TestFoo\" ./a && ./b`",
			LeadUpdateFullTest, `go test -run "TestFoo" ./a && ./b`, ""},
		{"bold keeps two quoted commands", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: **`go test ./a` && `go test ./b`**",
			LeadUpdateFullTest, "`go test ./a` && `go test ./b`", ""},
		{"two quoted commands stay as written", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: `go test ./a` && `go test ./b`",
			LeadUpdateFullTest, "`go test ./a` && `go test ./b`", ""},
		{"markdown command conflicts escalate", "LEAD_DECISION: UPDATE_FULL_TEST\n**FULL_TEST_CMD:** `go test ./a`\nFULL_TEST_CMD: go test ./b",
			LeadEscalateB2, "go test ./a", ""},
		{"update without a command escalates", "LEAD_DECISION: UPDATE_FULL_TEST\nRATIONALE: narrow", LeadEscalateB2, "", "narrow"},
		{"blank command escalates", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD:   \nRATIONALE: narrow", LeadEscalateB2, "", "narrow"},
		{"conflicting commands escalate", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nFULL_TEST_CMD: go test ./b",
			LeadEscalateB2, "go test ./a", ""},
		{"repeated command is one command", "LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: go test ./a\nFULL_TEST_CMD: go test ./a",
			LeadUpdateFullTest, "go test ./a", ""},
		{"command without a decision", "FULL_TEST_CMD: go test ./a", "", "go test ./a", ""},
		{"command beside an A decision", "LEAD_DECISION: A\nFULL_TEST_CMD: go test ./a\nRATIONALE: spec", "A", "go test ./a", "spec"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseLeadOutput(tc.raw)
			if got.Decision != tc.decision {
				t.Fatalf("decision = %q, want %q", got.Decision, tc.decision)
			}
			if got.FullTestCmd != tc.cmd {
				t.Fatalf("full test command = %q, want %q", got.FullTestCmd, tc.cmd)
			}
			if got.Rationale != tc.rationale {
				t.Fatalf("rationale = %q, want %q", got.Rationale, tc.rationale)
			}
			if got.Valid() != (tc.decision != "") {
				t.Fatalf("Valid() = %v", got.Valid())
			}
		})
	}
}

// An UPDATE_FULL_TEST that names no command must never reach the dispatcher:
// the run would re-run the very command the lead meant to replace.
func TestParseLeadOutputNeverApprovesAnEmptyCommand(t *testing.T) {
	for _, raw := range []string{
		"LEAD_DECISION: UPDATE_FULL_TEST",
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD:",
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD: ` `",
		"LEAD_DECISION: UPDATE_FULL_TEST\nFULL_TEST_CMD:\nRATIONALE: the suite needs protoc",
	} {
		got := ParseLeadOutput(raw)
		if got.Decision != LeadEscalateB2 || got.FullTestCmd != "" {
			t.Fatalf("%q parsed as %+v, want an escalation with no command", raw, got)
		}
	}
}

func TestParseFullTestOutput(t *testing.T) {
	cases := []struct {
		name    string
		raw     string
		status  string
		summary string
	}{
		{"pass", "FULL_TEST: PASS\nall 120 tests green", FullTestPass, "all 120 tests green"},
		{"pass inline", "FULL_TEST: PASS - ok", FullTestPass, "ok"},
		{"fail", "FULL_TEST: FAIL\nTestX failed", FullTestFail, "TestX failed"},
		{"fixed", "full_test: fixed_for_review\npatched nil deref", FullTestFixedForReview, "patched nil deref"},
		{"env blocked", "FULL_TEST: ENV_BLOCKED\nprotoc is not installed", FullTestEnvBlocked, "protoc is not installed"},
		{"env blocked inline", "full_test: env_blocked - missing toolchain", FullTestEnvBlocked, "missing toolchain"},
		{"markdown", "**FULL_TEST: PASS**", FullTestPass, ""},
		{"fail beats pass", "FULL_TEST: PASS\nFULL_TEST: FAIL", FullTestFail, ""},
		{"fail beats env blocked", "FULL_TEST: ENV_BLOCKED\nFULL_TEST: FAIL", FullTestFail, ""},
		{"env blocked beats fixed", "FULL_TEST: FIXED_FOR_REVIEW\nFULL_TEST: ENV_BLOCKED", FullTestEnvBlocked, ""},
		{"env blocked beats pass", "FULL_TEST: PASS\nFULL_TEST: ENV_BLOCKED", FullTestEnvBlocked, ""},
		{"fixed beats pass", "FULL_TEST: PASS\nFULL_TEST: FIXED_FOR_REVIEW", FullTestFixedForReview, ""},
		{"none", "tests passed I think", FullTestUnknown, ""},
		{"empty", "", FullTestUnknown, ""},
		{"passed word is not PASS", "FULL_TEST: PASSED", FullTestUnknown, ""},
		{"env blocked word is not ENV_BLOCKED", "FULL_TEST: ENV_BLOCKEDX", FullTestUnknown, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseFullTestOutput(tc.raw)
			if got.Status != tc.status {
				t.Fatalf("status = %q, want %q", got.Status, tc.status)
			}
			if tc.summary != "" && !strings.Contains(got.Summary, tc.summary) {
				t.Fatalf("summary = %q, want it to contain %q", got.Summary, tc.summary)
			}
		})
	}
}

// The rank decides which of several statements wins, and fullTestSource picks
// a source with it: a real failure must never be hidden by an environment
// excuse, and an environment block must never be hidden by a pass.
func TestFullTestRank(t *testing.T) {
	ranks := map[string]int{
		FullTestFail:           4,
		FullTestEnvBlocked:     3,
		FullTestFixedForReview: 2,
		FullTestPass:           1,
		FullTestUnknown:        0,
	}
	for status, want := range ranks {
		if got := fullTestRank(status); got != want {
			t.Fatalf("fullTestRank(%q) = %d, want %d", status, got, want)
		}
	}
	for stricter, looser := range map[string]string{
		FullTestFail:           FullTestEnvBlocked,
		FullTestEnvBlocked:     FullTestFixedForReview,
		FullTestFixedForReview: FullTestPass,
		FullTestPass:           FullTestUnknown,
	} {
		if fullTestRank(stricter) <= fullTestRank(looser) {
			t.Fatalf("%s must outrank %s", stricter, looser)
		}
	}
}

func TestParseFullTestOutputTruncatesSummary(t *testing.T) {
	got := ParseFullTestOutput("FULL_TEST: FAIL\n" + strings.Repeat("é", fullTestSummaryMaxRunes*2))
	if n := len([]rune(got.Summary)); n > fullTestSummaryMaxRunes+1 {
		t.Fatalf("summary has %d runes", n)
	}
}

func TestParseReviewOutputNoiseAndTruncation(t *testing.T) {
	noise := strings.Repeat("[INFO] compiler output; VERDICT: REVISE; [B2] not a marker\n", 500)
	cases := []struct {
		name       string
		raw        string
		want       string
		downgraded bool
	}{
		{"noise before approve", noise + "\nVERDICT: APPROVE", VerdictApprove, false},
		{"noise with trailing A marker", noise + "\nVERDICT: APPROVE\n[A] truncated", VerdictRevise, true},
		{"noise with empty B2 marker", noise + "\nVERDICT: APPROVE\n[B2] ", VerdictBlocked, true},
		{"truncated verdict", "VERDICT: APP", VerdictUnknown, false},
		{"unclosed json fence", "```json\n{\"verdict\":\"APPROVE\",\"items\":[{\"cat", VerdictUnknown, false},
		{"truncated json inside closed fence", "```json\n{\"verdict\":\"REVISE\",\"items\":[{\"category\":\"A\",\"text\":\"cut\n```", VerdictUnknown, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ParseReviewOutput(tc.raw)
			if got.Verdict != tc.want || got.Downgraded != tc.downgraded {
				t.Fatalf("got %+v, want verdict=%s downgraded=%v", got, tc.want, tc.downgraded)
			}
		})
	}
}

func TestParseFullTestOutputNoiseAndDirtyFiles(t *testing.T) {
	noise := strings.Repeat("[INFO] test log; FULL_TEST: FAIL\n", 500)
	got := ParseFullTestOutput(noise + "\nFULL_TEST: PASS\ndirty_files: [\"M a.go\"]\n" + strings.Repeat("z", fullTestSummaryMaxRunes*2))
	if got.Status != FullTestPass {
		t.Fatalf("status = %q, want PASS", got.Status)
	}
	if !strings.Contains(got.Summary, "dirty_files") {
		t.Fatalf("summary lost dirty_files text: %q", got.Summary)
	}
	if n := len([]rune(got.Summary)); n > fullTestSummaryMaxRunes+1 {
		t.Fatalf("summary has %d runes, want <= %d", n, fullTestSummaryMaxRunes+1)
	}

	if trunc := ParseFullTestOutput("FULL_TEST: PA"); trunc.Status != FullTestUnknown {
		t.Fatalf("truncated status = %q, want UNKNOWN", trunc.Status)
	}
}

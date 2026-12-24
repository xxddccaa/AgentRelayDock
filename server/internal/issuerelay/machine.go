package issuerelay

import (
	"fmt"
	"strings"
)

// Stages of a relay run.
const (
	StageCoding      = "coding"
	StageReviewing   = "reviewing"
	StageB1Pending   = "b1_pending"
	StageB2Blocked   = "b2_blocked"
	StageFullTesting = "full_testing"
	StageApproved    = "approved"
	StagePaused      = "paused"
	StageFailed      = "failed"
	// StageQueuedDependency is a resting stage: the relay was started with
	// wait_for_blockers and waits for every direct prerequisite to finish
	// before the server releases it into coding.
	StageQueuedDependency = "queued_dependency"
)

// Roles that can receive the next dispatched task.
const (
	RoleNone     = ""
	RoleCoder    = "coder"
	RoleReviewer = "reviewer"
	RoleLead     = "lead"
)

const (
	DefaultMaxContextRounds = 8
	DefaultMaxTotalRounds   = 10
)

// Decision categories and sources stored on issue_relay_decision.
const (
	DecisionB1         = "b1"
	DecisionB2         = "b2"
	SourceLeadAgent    = "lead_agent"
	SourceHuman        = "human"
	StatusPending      = "pending"
	StatusResolved     = "resolved"
	StatusOverridden   = "overridden"
	ExhaustedTitleFmt  = "Limit reached: %d rounds completed"
	EnvBlockedTitle    = "Full test blocked by environment"
	summaryMaxRunes    = 600
	handoffOutputRunes = 1500
)

// Option is one choice offered on a decision.
type Option struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Recommended bool   `json:"recommended"`
}

// DecisionPlan describes a decision row the caller must create.
type DecisionPlan struct {
	Category string
	Title    string
	Context  string
	Options  []Option
}

// Input is everything Next needs about a run and the terminal task.
type Input struct {
	Stage            string
	Round            int
	MaxContextRounds int
	MaxTotalRounds   int
	HasLead          bool
	FocusedTestCmd   string
	FullTestCmd      string
	// B1Context and B1Title come from the pending B1 decision while the run
	// waits on the lead; the lead's answer is applied to them.
	B1Title   string
	B1Context string
	B1Options []Option

	Succeeded bool
	// Output is the agent's final text on success, or the error text on
	// failure.
	Output string
	// ReviewSources are the separate texts a reviewing task's answer can sit
	// in: the issue comments it posted and its final reply. Empty means Output
	// alone.
	ReviewSources []string
	// Structured is the validated submission the active task wrote through the
	// task-level MCP server. When set it replaces the matching stage's text
	// parse; an absent submission keeps the text fallback.
	Structured *Submission
}

// Submission carries at most one stage's validated structured answer.
type Submission struct {
	Review   *ReviewResult
	Lead     *LeadResult
	FullTest *FullTestResult
	// Summary is the reviewer's own wrap-up, used for the plan summary when
	// present. The lead and full-test results carry their own summary text.
	Summary string
	// Delivery is the structured Git handoff the full-test report carried.
	// Only a PASS approval turns it into the run's delivery card.
	Delivery *Delivery
}

// Plan is the outcome of one terminal task.
type Plan struct {
	Stage string
	Round int
	// Dispatch names who runs next; RoleNone for a resting stage.
	Dispatch   string
	ForceFresh bool
	Handoff    string
	Summary    string
	// BlockedReason is set for b2_blocked and failed stages.
	BlockedReason string
	// NewDecision is a decision row to create (pending B2, or pending B1 while
	// the lead decides).
	NewDecision *DecisionPlan
	// ResolveB1 settles the pending B1 decision with the lead's call.
	ResolveB1 *B1Resolution
	// FullTestCmd replaces the run's stored full test command; empty keeps it.
	FullTestCmd string
	// Delivery is the structured Git card to record with the approval. Nil
	// means the approval carried no metadata; the caller still records an empty
	// card so a person gets a confirmation entry point.
	Delivery *Delivery
	// Notify asks the caller to tell the humans the run is blocked.
	Notify bool
}

// B1Resolution is the lead agent's recorded decision.
type B1Resolution struct {
	Chosen    string
	Rationale string
	// Escalated marks a lead answer that did not settle the matter, so the
	// B1 row closes without a pick and a B2 row takes over.
	Escalated bool
}

// FreshForReview reports whether the reviewer must start from a clean session
// at this round: past the context window, with the diff re-read from scratch.
func FreshForReview(round, maxContextRounds int) bool {
	return maxContextRounds > 0 && round == maxContextRounds+1
}

// Next computes the transition for a terminal task of the run's active stage.
func Next(in Input) Plan {
	if !in.Succeeded {
		return blocked(in, "Run failed: "+firstLine(in.Output, 300), "Run failed", in.Output)
	}
	switch in.Stage {
	case StageCoding:
		return Plan{
			Stage:    StageReviewing,
			Round:    in.Round,
			Dispatch: RoleReviewer,
			// Round 9 of 10 is the clean-slate re-review.
			ForceFresh: FreshForReview(in.Round, in.MaxContextRounds),
			Handoff:    ReviewNote(in.Round, in.MaxTotalRounds, in.MaxContextRounds, in.Output),
			Summary:    clip(in.Output, summaryMaxRunes),
		}
	case StageReviewing:
		return nextAfterReview(in)
	case StageB1Pending:
		return nextAfterLead(in)
	case StageFullTesting:
		return nextAfterFullTest(in)
	}
	return Plan{Stage: in.Stage, Round: in.Round}
}

func nextAfterReview(in Input) Plan {
	var sources []string
	var review ReviewResult
	if in.Structured != nil && in.Structured.Review != nil {
		review = *in.Structured.Review
	} else {
		sources = in.reviewSources()
		review = ParseReviewOutputs(sources...)
	}
	summary := clip(reviewSummary(review), summaryMaxRunes)
	if in.Structured != nil && strings.TrimSpace(in.Structured.Summary) != "" {
		summary = clip(in.Structured.Summary, summaryMaxRunes)
	}
	switch review.Verdict {
	case VerdictBlocked:
		b2 := review.ItemsOf(CategoryB2)
		if len(b2) == 0 {
			p := blocked(in, "Reviewer reported BLOCKED", "Reviewer blocked the relay", reviewContext(review))
			p.Summary = summary
			return p
		}
		p := blocked(in, "B2 human decision required", titleOf(b2[0], "B2 human decision required"), joinItems(b2))
		p.NewDecision.Options = optionsOf(b2)
		p.Summary = summary
		return p
	case VerdictApprove:
		if in.FullTestCmd == "" {
			return Plan{Stage: StageApproved, Round: in.Round, Summary: summary}
		}
		return Plan{
			Stage:    StageFullTesting,
			Round:    in.Round,
			Dispatch: RoleCoder,
			Handoff:  FullTestNote(in.Round, in.MaxTotalRounds, in.FullTestCmd),
			Summary:  summary,
		}
	case VerdictRevise:
		if b1 := review.ItemsOf(CategoryB1); len(b1) > 0 {
			return nextForB1(in, review, b1, summary)
		}
		return nextCoding(in, CodingNote(in.Round+1, in.MaxTotalRounds, in.FocusedTestCmd, "Reviewer findings", reviewContext(review)), summary)
	}
	p := blocked(in, "Reviewer output had no parseable VERDICT", "Reviewer output could not be parsed", clip(strings.Join(sources, "\n\n"), handoffOutputRunes))
	p.Summary = summary
	return p
}

// reviewSources lists the texts the reviewer's answer may sit in. Callers that
// pass a single Output keep working unchanged.
func (in Input) reviewSources() []string {
	if len(in.ReviewSources) > 0 {
		return in.ReviewSources
	}
	return []string{in.Output}
}

func nextForB1(in Input, review ReviewResult, b1 []ReviewItem, summary string) Plan {
	decision := &DecisionPlan{
		Category: DecisionB1,
		Title:    titleOf(b1[0], "B1 engineering trade-off"),
		Context:  reviewContext(review),
		Options:  optionsOf(b1),
	}
	if !in.HasLead {
		p := blocked(in, "B1 trade-off needs a decision and the relay has no lead agent", decision.Title, decision.Context)
		p.NewDecision.Options = decision.Options
		p.Summary = summary
		return p
	}
	return Plan{
		Stage:       StageB1Pending,
		Round:       in.Round,
		Dispatch:    RoleLead,
		Handoff:     LeadNote(in.Round, in.MaxTotalRounds, decision.Title, decision.Context),
		Summary:     summary,
		NewDecision: decision,
	}
}

func nextAfterLead(in Input) Plan {
	var lead LeadResult
	if in.Structured != nil && in.Structured.Lead != nil {
		lead = *in.Structured.Lead
	} else {
		lead = ParseLeadOutput(in.Output)
	}
	// ParseLeadOutput already escalates an UPDATE_FULL_TEST that names no
	// command; the same check here keeps a full test from ever being dispatched
	// without the command it was meant to run.
	if !lead.Valid() || lead.Decision == LeadEscalateB2 || (lead.Decision == LeadUpdateFullTest && lead.FullTestCmd == "") {
		reason := "Lead agent escalated the B1 trade-off to a human"
		if !lead.Valid() {
			reason = "Lead agent output had no parseable LEAD_DECISION"
		}
		p := blocked(in, reason, in.B1Title, in.B1Context)
		p.NewDecision.Options = in.B1Options
		p.ResolveB1 = &B1Resolution{Chosen: LeadEscalateB2, Rationale: lead.Rationale, Escalated: true}
		p.Summary = clip(lead.Rationale, summaryMaxRunes)
		return p
	}
	if lead.Decision == LeadApproveAsIs || lead.Decision == LeadUpdateFullTest {
		// Both answers settle a full test the host could not run: its B1 names
		// that block and offers no options. A reviewer's B1 carries the options
		// of the trade-off it asks about, even one whose first line happens to
		// read like a blocked test, and there these answers would approve or
		// re-test code the reviewer asked to revise. They end on a person like
		// any answer the question does not offer.
		if in.B1Title != EnvBlockedTitle || len(in.B1Options) != 0 {
			p := blocked(in, fmt.Sprintf("Lead agent answered %s to a reviewer's B1; only A, B or ESCALATE_B2 settle it", lead.Decision), in.B1Title, in.B1Context)
			p.NewDecision.Options = in.B1Options
			p.ResolveB1 = &B1Resolution{Chosen: lead.Decision, Rationale: lead.Rationale, Escalated: true}
			p.Summary = clip(lead.Rationale, summaryMaxRunes)
			return p
		}
		if lead.Decision == LeadApproveAsIs {
			return Plan{
				Stage:     StageApproved,
				Round:     in.Round,
				Summary:   clip(lead.Rationale, summaryMaxRunes),
				ResolveB1: &B1Resolution{Chosen: LeadApproveAsIs, Rationale: lead.Rationale},
			}
		}
		// The re-test costs a round, so a blocked host and a lead that keeps
		// proposing commands reach the budget instead of looping at one round.
		next := in.Round + 1
		if next > in.MaxTotalRounds {
			p := exhausted(in, lead.Rationale)
			p.ResolveB1 = &B1Resolution{Chosen: LeadUpdateFullTest, Rationale: lead.Rationale}
			return p
		}
		return Plan{
			Stage:       StageFullTesting,
			Round:       next,
			Dispatch:    RoleCoder,
			FullTestCmd: lead.FullTestCmd,
			Handoff:     FullTestNote(next, in.MaxTotalRounds, lead.FullTestCmd),
			Summary:     clip(lead.Rationale, summaryMaxRunes),
			ResolveB1:   &B1Resolution{Chosen: LeadUpdateFullTest, Rationale: lead.Rationale},
		}
	}
	chosen := optionLabel(in.B1Options, lead.Decision)
	body := fmt.Sprintf("Lead decision on %q: option %s", in.B1Title, lead.Decision)
	if chosen != "" {
		body += " — " + chosen
	}
	if lead.Rationale != "" {
		body += "\nRationale: " + lead.Rationale
	}
	if in.B1Context != "" {
		body += "\n\nReview context:\n" + in.B1Context
	}
	p := nextCoding(in, CodingNote(in.Round+1, in.MaxTotalRounds, in.FocusedTestCmd, "Lead agent decision", body), clip(lead.Rationale, summaryMaxRunes))
	p.ResolveB1 = &B1Resolution{Chosen: lead.Decision, Rationale: lead.Rationale}
	return p
}

func nextAfterFullTest(in Input) Plan {
	var result FullTestResult
	delivery := (*Delivery)(nil)
	if in.Structured != nil && in.Structured.FullTest != nil {
		result = *in.Structured.FullTest
		if in.Structured.Delivery != nil && !in.Structured.Delivery.IsZero() {
			delivery = in.Structured.Delivery
		}
	} else {
		result = ParseFullTestOutput(in.Output)
	}
	switch result.Status {
	case FullTestPass:
		return Plan{Stage: StageApproved, Round: in.Round, Summary: clip(result.Summary, summaryMaxRunes), Delivery: delivery}
	case FullTestFixedForReview:
		next := in.Round + 1
		if next > in.MaxTotalRounds {
			return exhausted(in, result.Summary)
		}
		return Plan{
			Stage:      StageReviewing,
			Round:      next,
			Dispatch:   RoleReviewer,
			ForceFresh: FreshForReview(next, in.MaxContextRounds),
			Handoff:    ReviewNote(next, in.MaxTotalRounds, in.MaxContextRounds, "Full test run fixed issues; review the fixes.\n"+result.Summary),
			Summary:    clip(result.Summary, summaryMaxRunes),
		}
	case FullTestEnvBlocked:
		summary := clip(result.Summary, summaryMaxRunes)
		if !in.HasLead {
			// The coder cannot install the missing toolchain by editing the
			// issue's code, so a person decides instead of the run looping back
			// to coding.
			p := blocked(in, EnvBlockedTitle, EnvBlockedTitle, result.Summary)
			p.Summary = summary
			return p
		}
		// A lead can settle it: the review already approved, so the only open
		// question is the test command and the host it runs on. The decision
		// offers no A/B options because the lead's answers are the named ones.
		return Plan{
			Stage:    StageB1Pending,
			Round:    in.Round,
			Dispatch: RoleLead,
			Handoff: LeadNote(in.Round, in.MaxTotalRounds, EnvBlockedTitle,
				fmt.Sprintf("Current full_test_cmd: %s\n\n%s", in.FullTestCmd, result.Summary)),
			Summary: summary,
			NewDecision: &DecisionPlan{
				Category: DecisionB1,
				Title:    EnvBlockedTitle,
				Context:  result.Summary,
			},
		}
	case FullTestFail:
		return nextCoding(in, CodingNote(in.Round+1, in.MaxTotalRounds, in.FocusedTestCmd, "Full test failed", result.Summary), clip(result.Summary, summaryMaxRunes))
	}
	p := blocked(in, "Full test output had no parseable FULL_TEST", "Full test result could not be parsed", clip(in.Output, handoffOutputRunes))
	return p
}

// nextCoding moves to the coder at round+1, or blocks when the budget is spent.
func nextCoding(in Input, note, summary string) Plan {
	next := in.Round + 1
	if next > in.MaxTotalRounds {
		return exhausted(in, summary)
	}
	return Plan{Stage: StageCoding, Round: next, Dispatch: RoleCoder, Handoff: note, Summary: summary}
}

func exhausted(in Input, summary string) Plan {
	title := fmt.Sprintf(ExhaustedTitleFmt, in.MaxTotalRounds)
	p := blocked(in, title, title, summary)
	p.Summary = clip(summary, summaryMaxRunes)
	return p
}

// blocked builds a b2_blocked plan with the decision a human must settle.
func blocked(in Input, reason, title, context string) Plan {
	return Plan{
		Stage:         StageB2Blocked,
		Round:         in.Round,
		BlockedReason: clip(reason, 500),
		Summary:       clip(reason, summaryMaxRunes),
		NewDecision: &DecisionPlan{
			Category: DecisionB2,
			Title:    clip(title, 200),
			Context:  clip(context, 4000),
		},
		Notify: true,
	}
}

// ResumeStage reports which role a stage dispatches to and whether the
// reviewer starts fresh; used when a paused or empty run needs its task again.
func ResumeStage(stage string, round, maxContextRounds int) (role string, fresh bool) {
	switch stage {
	case StageCoding, StageFullTesting:
		return RoleCoder, false
	case StageReviewing:
		return RoleReviewer, FreshForReview(round, maxContextRounds)
	case StageB1Pending:
		return RoleLead, false
	}
	return RoleNone, false
}

// ResolveNextRound returns the round and total budget after a human settles a
// blocked or overridden decision. The coder always works a fresh round; when
// that would pass the budget, the budget grows by exactly one so the human's
// decision can actually be acted on instead of re-blocking immediately.
func ResolveNextRound(round, maxTotalRounds int) (next, budget int) {
	next = round + 1
	budget = maxTotalRounds
	if next > budget {
		budget = next
	}
	return next, budget
}

func reviewSummary(r ReviewResult) string {
	var parts []string
	parts = append(parts, "VERDICT: "+r.Verdict)
	if r.Downgraded {
		parts = append(parts, "(approval overridden by blocking findings)")
	}
	for _, it := range r.Items {
		parts = append(parts, fmt.Sprintf("[%s] %s", it.Category, it.Text))
	}
	return strings.Join(parts, "\n")
}

// reviewContext lists the findings a coder or decider needs, without [D]
// items, which the reviewer already chose to ignore.
func reviewContext(r ReviewResult) string {
	var lines []string
	for _, it := range r.Items {
		if it.Category == CategoryD {
			continue
		}
		line := fmt.Sprintf("[%s] %s", it.Category, it.Text)
		if it.OptionA != "" {
			line += "\n  Option A: " + it.OptionA
		}
		if it.OptionB != "" {
			line += "\n  Option B: " + it.OptionB
		}
		if it.Recommended != "" {
			line += "\n  Recommended: " + it.Recommended
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}

func joinItems(items []ReviewItem) string {
	return reviewContext(ReviewResult{Items: items})
}

func titleOf(it ReviewItem, fallback string) string {
	if t := firstLine(it.Text, 200); t != "" {
		return t
	}
	return fallback
}

// optionsOf builds the A/B choices from the first item that names options.
func optionsOf(items []ReviewItem) []Option {
	for _, it := range items {
		if it.OptionA == "" && it.OptionB == "" {
			continue
		}
		var opts []Option
		if it.OptionA != "" {
			opts = append(opts, Option{ID: "A", Label: it.OptionA, Recommended: it.Recommended == "A"})
		}
		if it.OptionB != "" {
			opts = append(opts, Option{ID: "B", Label: it.OptionB, Recommended: it.Recommended == "B"})
		}
		return opts
	}
	return nil
}

func optionLabel(opts []Option, id string) string {
	for _, o := range opts {
		if o.ID == id {
			return o.Label
		}
	}
	return ""
}

func firstLine(s string, max int) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return clip(strings.TrimSpace(s), max)
}

func clip(s string, max int) string {
	s = strings.TrimSpace(s)
	return truncateRunes(s, max)
}

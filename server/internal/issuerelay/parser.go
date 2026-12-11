// Package issuerelay holds the deterministic protocol of the 8+2 relay: the
// parsers for reviewer, lead and full-test output, and the pure state
// transitions built on them. Nothing here touches the database, so every rule
// is testable without fixtures.
package issuerelay

import (
	"encoding/json"
	"regexp"
	"strings"
)

// Verdicts a reviewer can reach. VerdictUnknown means the output carried no
// explicit, parseable verdict; callers must never treat it as approval.
const (
	VerdictApprove = "APPROVE"
	VerdictRevise  = "REVISE"
	VerdictBlocked = "BLOCKED"
	VerdictUnknown = "UNKNOWN"
)

// Item categories in a review.
const (
	CategoryA  = "A"
	CategoryB1 = "B1"
	CategoryB2 = "B2"
	CategoryD  = "D"
)

// ReviewItem is one categorized finding.
type ReviewItem struct {
	Category    string
	Text        string
	OptionA     string
	OptionB     string
	Recommended string
}

// ReviewResult is the parsed reviewer output.
type ReviewResult struct {
	// Verdict is already reconciled with the items: an APPROVE that carries a
	// blocking marker is reported as REVISE (or BLOCKED for B2) and Downgraded
	// is set.
	Verdict    string
	Downgraded bool
	Items      []ReviewItem
}

// ItemsOf returns the items of one category in output order.
func (r ReviewResult) ItemsOf(category string) []ReviewItem {
	var out []ReviewItem
	for _, it := range r.Items {
		if it.Category == category {
			out = append(out, it)
		}
	}
	return out
}

var (
	// Leading markdown decoration an agent may wrap a protocol line in.
	linePrefixPattern = regexp.MustCompile("^[\\s>*_`#\\-•]+")
	verdictPattern    = regexp.MustCompile(`(?i)^VERDICT\s*[:：]\s*[*_` + "`" + `]*\s*(APPROVE|REVISE|BLOCKED)\b`)
	itemPattern       = regexp.MustCompile(`(?i)^\[(A|B1|B2|D)\]\s*[:：\-–—]?\s*(.*)$`)
	optionAPattern    = regexp.MustCompile(`(?i)^OPTION\s*A\s*[:：]\s*(.*)$`)
	optionBPattern    = regexp.MustCompile(`(?i)^OPTION\s*B\s*[:：]\s*(.*)$`)
	recommendPattern  = regexp.MustCompile(`(?i)^RECOMMENDED?\s*[:：]\s*[*_` + "`" + `]*\s*(?:OPTION\s*)?([AB])\b(.*)$`)
	jsonFencePattern  = regexp.MustCompile("(?s)```(?:json)?\\s*(\\{.*?\\})\\s*```")
)

// cleanLine strips markdown decoration and surrounding space so a protocol
// marker is recognized in "- **VERDICT: APPROVE**" as well as the bare form.
func cleanLine(line string) string {
	line = linePrefixPattern.ReplaceAllString(line, "")
	return strings.TrimSpace(strings.TrimRight(line, "*_` \t\r"))
}

// verdictRank orders verdicts by how restrictive they are. When an output
// states several verdicts the most restrictive wins, so a quoted example of
// "VERDICT: APPROVE" cannot approve a review that also says REVISE.
func verdictRank(v string) int {
	switch v {
	case VerdictBlocked:
		return 3
	case VerdictRevise:
		return 2
	case VerdictApprove:
		return 1
	}
	return 0
}

// ParseReviewOutput reads the reviewer's structured output. It fails safe: the
// only path to VerdictApprove is an explicit "VERDICT: APPROVE" with no [A],
// [B1] or [B2] marker anywhere in the output.
func ParseReviewOutput(raw string) ReviewResult {
	return reconcileReview(parseReviewSource(raw))
}

// ParseReviewOutputs reads a review whose answer sits in several texts, such
// as a task's issue comments and its final reply. Each source is read on its
// own, so an option line in one cannot attach to a finding in another and two
// bare JSON answers stay two valid documents; the results then merge the way
// the text and JSON halves of one answer do.
func ParseReviewOutputs(sources ...string) ReviewResult {
	merged := ReviewResult{Verdict: VerdictUnknown}
	for _, source := range sources {
		if strings.TrimSpace(source) == "" {
			continue
		}
		merged = mergeReviewResults(merged, parseReviewSource(source))
	}
	// Reconciling once, on the merged result, keeps an approval in one source
	// reported as overridden when another source carries the blocking marker.
	return reconcileReview(merged)
}

func parseReviewSource(raw string) ReviewResult {
	result := parseReviewText(raw)
	if fromJSON, ok := parseReviewJSON(raw); ok {
		result = mergeReviewResults(result, fromJSON)
	}
	return result
}

// mergeReviewResults combines the text and JSON passes. An output may state its
// verdict as a marker and its items as a JSON block, so ignoring either half
// could approve a review that carries a blocking item; the stricter verdict
// wins. Exact repeated (category, text) pairs collapse into one item, while
// distinct findings are kept.
func mergeReviewResults(text, fromJSON ReviewResult) ReviewResult {
	merged := ReviewResult{Verdict: text.Verdict}
	if verdictRank(fromJSON.Verdict) > verdictRank(merged.Verdict) {
		merged.Verdict = fromJSON.Verdict
	}
	seen := make(map[[2]string]int, len(text.Items)+len(fromJSON.Items))
	add := func(items []ReviewItem) {
		for _, it := range items {
			key := [2]string{it.Category, it.Text}
			if idx, ok := seen[key]; ok {
				merged.Items[idx] = mergeReviewItem(merged.Items[idx], it)
				continue
			}
			seen[key] = len(merged.Items)
			merged.Items = append(merged.Items, it)
		}
	}
	add(text.Items)
	add(fromJSON.Items)
	return merged
}

func mergeReviewItem(base, extra ReviewItem) ReviewItem {
	if base.OptionA == "" {
		base.OptionA = extra.OptionA
	}
	if base.OptionB == "" {
		base.OptionB = extra.OptionB
	}
	if base.Recommended == "" {
		base.Recommended = extra.Recommended
	}
	return base
}

func parseReviewText(raw string) ReviewResult {
	result := ReviewResult{Verdict: VerdictUnknown}
	var current *ReviewItem
	flush := func() {
		if current != nil {
			result.Items = append(result.Items, *current)
			current = nil
		}
	}
	for _, line := range strings.Split(raw, "\n") {
		line = cleanLine(line)
		if line == "" {
			continue
		}
		if m := verdictPattern.FindStringSubmatch(line); m != nil {
			flush()
			v := strings.ToUpper(m[1])
			if verdictRank(v) > verdictRank(result.Verdict) {
				result.Verdict = v
			}
			continue
		}
		if m := itemPattern.FindStringSubmatch(line); m != nil {
			flush()
			current = &ReviewItem{Category: strings.ToUpper(m[1]), Text: strings.TrimSpace(m[2])}
			continue
		}
		if current == nil {
			continue
		}
		switch {
		case optionAPattern.MatchString(line):
			current.OptionA = strings.TrimSpace(optionAPattern.FindStringSubmatch(line)[1])
		case optionBPattern.MatchString(line):
			current.OptionB = strings.TrimSpace(optionBPattern.FindStringSubmatch(line)[1])
		case recommendPattern.MatchString(line):
			current.Recommended = strings.ToUpper(recommendPattern.FindStringSubmatch(line)[1])
		}
	}
	flush()
	return result
}

type reviewJSON struct {
	Verdict string `json:"verdict"`
	Items   []struct {
		Category    string `json:"category"`
		Text        string `json:"text"`
		Title       string `json:"title"`
		OptionA     string `json:"option_a"`
		OptionB     string `json:"option_b"`
		Recommended string `json:"recommended"`
	} `json:"items"`
}

func parseReviewJSON(raw string) (ReviewResult, bool) {
	var candidates []string
	for _, m := range jsonFencePattern.FindAllStringSubmatch(raw, -1) {
		candidates = append(candidates, m[1])
	}
	if trimmed := strings.TrimSpace(raw); strings.HasPrefix(trimmed, "{") {
		candidates = append(candidates, trimmed)
	}
	// Every fenced block is one half of the reviewer's answer: a verdict in one
	// block and the blocking items in another must not let the first block
	// approve the run, so merge all valid candidates rather than returning the
	// first one.
	merged := ReviewResult{Verdict: VerdictUnknown}
	found := false
	for _, candidate := range candidates {
		var payload reviewJSON
		if err := json.Unmarshal([]byte(candidate), &payload); err != nil {
			continue
		}
		verdict := strings.ToUpper(strings.TrimSpace(payload.Verdict))
		if verdictRank(verdict) == 0 && len(payload.Items) == 0 {
			continue
		}
		if verdictRank(verdict) == 0 {
			verdict = VerdictUnknown
		}
		result := ReviewResult{Verdict: verdict}
		for _, it := range payload.Items {
			category := strings.ToUpper(strings.TrimSpace(it.Category))
			switch category {
			case CategoryA, CategoryB1, CategoryB2, CategoryD:
			default:
				continue
			}
			text := strings.TrimSpace(it.Text)
			if text == "" {
				text = strings.TrimSpace(it.Title)
			}
			result.Items = append(result.Items, ReviewItem{
				Category:    category,
				Text:        text,
				OptionA:     strings.TrimSpace(it.OptionA),
				OptionB:     strings.TrimSpace(it.OptionB),
				Recommended: strings.ToUpper(strings.TrimSpace(it.Recommended)),
			})
		}
		merged = mergeReviewResults(merged, result)
		found = true
	}
	return merged, found
}

// reconcileReview applies the fail-safe rules: a [B2] item is a human red line
// and always blocks, whatever verdict the text stated; other blocking markers
// override an APPROVE; and a missing verdict with blocking items still stops
// the run.
func reconcileReview(r ReviewResult) ReviewResult {
	hasB2 := len(r.ItemsOf(CategoryB2)) > 0
	if hasB2 {
		if r.Verdict == VerdictApprove {
			r.Downgraded = true
		}
		r.Verdict = VerdictBlocked
		return r
	}
	hasBlocking := len(r.ItemsOf(CategoryB1)) > 0 || len(r.ItemsOf(CategoryA)) > 0
	switch {
	case r.Verdict == VerdictApprove && hasBlocking:
		r.Verdict, r.Downgraded = VerdictRevise, true
	case r.Verdict == VerdictUnknown && hasBlocking:
		r.Verdict = VerdictRevise
	}
	return r
}

// Lead decisions.
const (
	LeadOptionA        = "A"
	LeadOptionB        = "B"
	LeadUpdateFullTest = "UPDATE_FULL_TEST"
	LeadApproveAsIs    = "APPROVE_AS_IS"
	LeadEscalateB2     = "ESCALATE_B2"
	leadDecisionNil    = ""
)

// LeadResult is the parsed Lead Agent B1 decision.
type LeadResult struct {
	// Decision is A, B, UPDATE_FULL_TEST, APPROVE_AS_IS or ESCALATE_B2; empty
	// when the output had no usable decision. Callers must escalate on empty.
	Decision string
	// FullTestCmd is what a FULL_TEST_CMD line names, whatever decision sits
	// beside it. Only UPDATE_FULL_TEST acts on it, and that decision escalates
	// when the line names nothing.
	FullTestCmd string
	Rationale   string
}

// Valid reports whether the output named a decision.
func (l LeadResult) Valid() bool { return l.Decision != leadDecisionNil }

var (
	leadDecisionPattern = regexp.MustCompile(`(?i)^LEAD_DECISION\s*[:：]\s*[*_` + "`" + `]*\s*(UPDATE[_\s-]?FULL[_\s-]?TEST|APPROVE[_\s-]?AS[_\s-]?IS|ESCALATE[_\s-]?B2|ESCALATE|A|B)\b`)
	// The decoration before the label, the label up to its colon, and the value
	// are kept apart so the markdown around the label can be told from the
	// markdown around the value.
	fullTestCmdPattern = regexp.MustCompile(`(?i)^([\s>*_` + "`" + `#\-•]*)(FULL_TEST_CMD[*_` + "`" + `\s]*[:：])\s*(.*)$`)
	rationalePattern   = regexp.MustCompile(`(?i)^RATIONALE\s*[:：]\s*[*_` + "`" + `]*\s*(.*)$`)
)

// leadDecisionName maps a matched keyword onto its constant. The pattern
// already fixes the shape, so the prefixes only fold the separator variants
// ("update full-test") onto one name.
func leadDecisionName(match string) string {
	upper := strings.ToUpper(match)
	switch {
	case strings.HasPrefix(upper, "UPDATE"):
		return LeadUpdateFullTest
	case strings.HasPrefix(upper, "APPROVE"):
		return LeadApproveAsIs
	case strings.HasPrefix(upper, "ESCALATE"):
		return LeadEscalateB2
	}
	return upper
}

// ParseLeadOutput reads the Lead Agent's B1 decision. Conflicting decisions in
// one output collapse to ESCALATE_B2 so a human settles the ambiguity, and so
// does an UPDATE_FULL_TEST that names no command or two different ones.
func ParseLeadOutput(raw string) LeadResult {
	var result LeadResult
	var rationale []string
	inRationale := false
	ambiguous := false
	for _, line := range strings.Split(raw, "\n") {
		cleaned := cleanLine(line)
		if m := leadDecisionPattern.FindStringSubmatch(cleaned); m != nil {
			decision := leadDecisionName(m[1])
			switch {
			case result.Decision == leadDecisionNil:
				result.Decision = decision
			case result.Decision != decision:
				result.Decision = LeadEscalateB2
			}
			inRationale = false
			continue
		}
		// The trimmed line, not the cleaned one: cleanLine trims a trailing
		// backtick, which would leave a backtick-wrapped command half unwrapped.
		if m := fullTestCmdPattern.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
			cmd := unwrapCommand(closeLabelMarks(m[1]+m[2], m[3]))
			switch {
			case result.FullTestCmd == "":
				result.FullTestCmd = cmd
			case result.FullTestCmd != cmd:
				ambiguous = true
			}
			inRationale = false
			continue
		}
		if m := rationalePattern.FindStringSubmatch(cleaned); m != nil {
			inRationale = true
			rationale = append(rationale, strings.TrimSpace(m[1]))
			continue
		}
		if inRationale {
			rationale = append(rationale, strings.TrimSpace(line))
		}
	}
	result.Rationale = strings.TrimSpace(strings.Join(rationale, "\n"))
	if ambiguous || (result.Decision == LeadUpdateFullTest && result.FullTestCmd == "") {
		result.Decision = LeadEscalateB2
	}
	return result
}

// closeLabelMarks removes a wrapper the label opened and did not close before
// its colon. "**FULL_TEST_CMD:** `make check`" closes right after the colon
// and "`FULL_TEST_CMD: make check`" at the end of the line. Only a mark the
// label leaves unbalanced is removed, so the bold that wraps a value
// ("FULL_TEST_CMD: **`make check`**") stays for unwrapCommand.
func closeLabelMarks(label, value string) string {
	for _, mark := range []string{"**", "__", "`", "*", "_"} {
		if strings.Count(label, mark)%2 == 0 {
			continue
		}
		switch {
		case strings.HasPrefix(value, mark):
			value = strings.TrimPrefix(value, mark)
		case strings.HasSuffix(value, mark):
			value = strings.TrimSuffix(value, mark)
		}
	}
	return value
}

// unwrapCommand takes the command off a FULL_TEST_CMD line. A bold or code
// wrapper comes off only when it wraps the whole value and occurs as exactly
// one pair, so two bold or quoted commands joined by && stay as the lead wrote
// them; inner quotes and flags are never touched.
func unwrapCommand(raw string) string {
	cmd := strings.TrimSpace(raw)
	for {
		inner, wrapped := "", false
		for _, mark := range []string{"**", "__", "`"} {
			if len(cmd) >= 2*len(mark) && strings.Count(cmd, mark) == 2 &&
				strings.HasPrefix(cmd, mark) && strings.HasSuffix(cmd, mark) {
				inner, wrapped = cmd[len(mark):len(cmd)-len(mark)], true
				break
			}
		}
		if !wrapped {
			return cmd
		}
		cmd = strings.TrimSpace(inner)
	}
}

// Full-test outcomes.
const (
	FullTestPass            = "PASS"
	FullTestFail            = "FAIL"
	FullTestEnvBlocked      = "ENV_BLOCKED"
	FullTestFixedForReview  = "FIXED_FOR_REVIEW"
	FullTestUnknown         = "UNKNOWN"
	fullTestSummaryMaxRunes = 2000
)

// FullTestResult is the parsed full-test report.
type FullTestResult struct {
	Status  string
	Summary string
}

var fullTestPattern = regexp.MustCompile(`(?i)^FULL_TEST\s*[:：]\s*[*_` + "`" + `]*\s*(PASS|FAIL|ENV_BLOCKED|FIXED_FOR_REVIEW)\b\s*[*_` + "`" + `]*\s*[-:–—]?\s*(.*)$`)

func fullTestRank(s string) int {
	switch s {
	case FullTestFail:
		return 4
	case FullTestEnvBlocked:
		return 3
	case FullTestFixedForReview:
		return 2
	case FullTestPass:
		return 1
	}
	return 0
}

// ParseFullTestOutput reads the full-test report. Several statements resolve
// to the most restrictive one (FAIL over ENV_BLOCKED over FIXED_FOR_REVIEW
// over PASS); no
// statement yields FullTestUnknown, which callers must not treat as a pass.
func ParseFullTestOutput(raw string) FullTestResult {
	result := FullTestResult{Status: FullTestUnknown}
	var summary []string
	seenStatus := false
	for _, line := range strings.Split(raw, "\n") {
		cleaned := cleanLine(line)
		if m := fullTestPattern.FindStringSubmatch(cleaned); m != nil {
			seenStatus = true
			status := strings.ToUpper(m[1])
			if fullTestRank(status) > fullTestRank(result.Status) {
				result.Status = status
			}
			if rest := strings.TrimSpace(m[2]); rest != "" {
				summary = append(summary, rest)
			}
			continue
		}
		if seenStatus && strings.TrimSpace(line) != "" {
			summary = append(summary, strings.TrimSpace(line))
		}
	}
	result.Summary = truncateRunes(strings.Join(summary, "\n"), fullTestSummaryMaxRunes)
	return result
}

func truncateRunes(s string, max int) string {
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

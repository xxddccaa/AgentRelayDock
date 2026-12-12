package issuerelay

import "strings"

// Delivery states of the structured Git delivery card recorded when a relay
// run reaches approval.
const (
	DeliveryPendingReview = "pending_review"
	DeliveryDelivered     = "delivered"
	DeliveryDismissed     = "dismissed"
)

// Delivery is the structured Git handoff a full-test run reports and a person
// confirms on the approved run. Every field is optional so an agent that does
// not use Git still produces a card.
type Delivery struct {
	CommitSHA   string   `json:"commit_sha,omitempty"`
	Branch      string   `json:"branch,omitempty"`
	DiffStat    string   `json:"diff_stat,omitempty"`
	DirtyFiles  []string `json:"dirty_files,omitempty"`
	TestSummary string   `json:"test_summary,omitempty"`
}

// IsZero reports whether the report carried no delivery metadata. Callers that
// only sent a status keep producing an empty card, which is the backward
// compatible shape.
func (d Delivery) IsZero() bool {
	return d.CommitSHA == "" && d.Branch == "" && d.DiffStat == "" &&
		len(d.DirtyFiles) == 0 && d.TestSummary == ""
}

// normalizeDelivery trims every field and caps the free-text ones, so a report
// cannot grow a delivery card past what the UI renders in one block.
func normalizeDelivery(d Delivery) Delivery {
	out := Delivery{
		CommitSHA:   clip(d.CommitSHA, 128),
		Branch:      clip(d.Branch, 200),
		DiffStat:    clip(d.DiffStat, 8000),
		TestSummary: clip(d.TestSummary, 2000),
	}
	for _, file := range d.DirtyFiles {
		if file = strings.TrimSpace(file); file != "" {
			out.DirtyFiles = append(out.DirtyFiles, clip(file, 512))
		}
	}
	if len(out.DirtyFiles) > 200 {
		out.DirtyFiles = out.DirtyFiles[:200]
	}
	return out
}

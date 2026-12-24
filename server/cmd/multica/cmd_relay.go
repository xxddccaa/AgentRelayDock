package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/issuerelay"
)

var relayCmd = newRelayCmd()

func newRelayCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "relay",
		Short: "Submit structured relay stage results",
		Long:  "Submit structured relay review, lead decision, and full-test results via the task-scoped relay MCP endpoint.",
	}
	cmd.AddCommand(
		newRelaySubmitReviewCmd(),
		newRelaySubmitLeadCmd(),
		newRelaySubmitFullTestCmd(),
	)
	return cmd
}

func newRelaySubmitReviewCmd() *cobra.Command {
	var verdict, summary, itemsJSON string
	cmd := &cobra.Command{
		Use:   "submit-review",
		Short: "Submit a structured relay review",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var items []issuerelay.ReviewSubmissionItem
			if trimmed := strings.TrimSpace(itemsJSON); trimmed != "" {
				if !strings.HasPrefix(trimmed, "[") {
					return errors.New("--items-json must be a JSON array")
				}
				decoder := json.NewDecoder(strings.NewReader(trimmed))
				decoder.DisallowUnknownFields()
				if err := decoder.Decode(&items); err != nil {
					return fmt.Errorf("invalid --items-json: %w", err)
				}
				if err := decoder.Decode(new(any)); err != io.EOF {
					return errors.New("invalid --items-json: unexpected trailing data")
				}
			}
			submission, err := (issuerelay.ReviewSubmission{
				Verdict: verdict,
				Summary: summary,
				Items:   items,
			}).Normalize()
			if err != nil {
				return err
			}
			return callRelayTool(cmd, issuerelay.ToolSubmitReview, submission)
		},
	}
	cmd.Flags().StringVar(&verdict, "verdict", "", "Review verdict: APPROVE, REVISE, or BLOCKED")
	cmd.Flags().StringVar(&summary, "summary", "", "Short review summary")
	cmd.Flags().StringVar(&itemsJSON, "items-json", "", "JSON array of review items")
	_ = cmd.MarkFlagRequired("verdict")
	return cmd
}

func newRelaySubmitLeadCmd() *cobra.Command {
	var decision, rationale, fullTestCmd string
	cmd := &cobra.Command{
		Use:   "submit-lead",
		Short: "Submit a structured relay lead decision",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			submission, err := (issuerelay.LeadDecisionSubmission{
				Decision:    decision,
				Rationale:   rationale,
				FullTestCmd: fullTestCmd,
			}).Normalize()
			if err != nil {
				return err
			}
			return callRelayTool(cmd, issuerelay.ToolSubmitLeadDecision, submission)
		},
	}
	cmd.Flags().StringVar(&decision, "decision", "", "Lead decision: A, B, ESCALATE_B2, UPDATE_FULL_TEST, or APPROVE_AS_IS")
	cmd.Flags().StringVar(&rationale, "rationale", "", "Decision rationale")
	cmd.Flags().StringVar(&fullTestCmd, "full-test-cmd", "", "Replacement full test command (required for UPDATE_FULL_TEST)")
	_ = cmd.MarkFlagRequired("decision")
	return cmd
}

func newRelaySubmitFullTestCmd() *cobra.Command {
	var (
		status          string
		summary         string
		commitSHA       string
		branch          string
		diffStat        string
		diffStatFile    string
		diffPreview     string
		diffPreviewFile string
		dirtyFiles      []string
		testSummary     string
	)
	cmd := &cobra.Command{
		Use:   "submit-full-test",
		Short: "Submit a structured relay full-test result",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if cmd.Flags().Changed("diff-stat") && cmd.Flags().Changed("diff-stat-file") {
				return errors.New("--diff-stat and --diff-stat-file cannot be used together")
			}
			if cmd.Flags().Changed("diff-stat-file") {
				data, err := os.ReadFile(diffStatFile)
				if err != nil {
					return fmt.Errorf("read --diff-stat-file: %w", err)
				}
				diffStat = string(data)
			}
			if cmd.Flags().Changed("diff-preview") && cmd.Flags().Changed("diff-preview-file") {
				return errors.New("--diff-preview and --diff-preview-file cannot be used together")
			}
			if cmd.Flags().Changed("diff-preview-file") {
				data, err := os.ReadFile(diffPreviewFile)
				if err != nil {
					return fmt.Errorf("read --diff-preview-file: %w", err)
				}
				diffPreview = string(data)
			}
			submission, err := (issuerelay.FullTestSubmission{
				Status:      status,
				Summary:     summary,
				CommitSHA:   commitSHA,
				Branch:      branch,
				DiffStat:    diffStat,
				DiffPreview: diffPreview,
				DirtyFiles:  dirtyFiles,
				TestSummary: testSummary,
			}).Normalize()
			if err != nil {
				return err
			}
			return callRelayTool(cmd, issuerelay.ToolSubmitFullTest, submission)
		},
	}
	cmd.Flags().StringVar(&status, "status", "", "Full-test status: PASS, FAIL, ENV_BLOCKED, or FIXED_FOR_REVIEW")
	cmd.Flags().StringVar(&summary, "summary", "", "Short full-test summary")
	cmd.Flags().StringVar(&commitSHA, "commit-sha", "", "Local commit SHA for delivery card")
	cmd.Flags().StringVar(&branch, "branch", "", "Local branch name for delivery card")
	cmd.Flags().StringVar(&diffStat, "diff-stat", "", "Git diff stat text for delivery card")
	cmd.Flags().StringVar(&diffStatFile, "diff-stat-file", "", "Read git diff stat text from file")
	cmd.Flags().StringVar(&diffPreview, "diff-preview", "", "Unified git diff preview for delivery card (truncated to 16 KiB)")
	cmd.Flags().StringVar(&diffPreviewFile, "diff-preview-file", "", "Read unified git diff preview from file")
	cmd.Flags().StringSliceVar(&dirtyFiles, "dirty-files", nil, "Uncommitted files (comma-separated or repeated flag)")
	cmd.Flags().StringVar(&testSummary, "test-summary", "", "Summary of executed tests")
	_ = cmd.MarkFlagRequired("status")
	return cmd
}

func callRelayTool(cmd *cobra.Command, tool string, arguments any) error {
	if tryResolveServerURL(cmd) == "" {
		return errors.New("server URL not set: use --server-url flag or MULTICA_SERVER_URL env")
	}
	client, err := newAPIClient(cmd)
	if err != nil {
		return errors.New(sanitizeRelayToken(err.Error(), os.Getenv("MULTICA_TOKEN")))
	}
	if strings.TrimSpace(client.Token) == "" {
		return errors.New("MULTICA_TOKEN is required for relay submissions")
	}

	ctx, cancel := cli.APIContext(cmd.Context())
	defer cancel()

	var response struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	err = client.PostJSON(ctx, "/api/relay/mcp", map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      tool,
			"arguments": arguments,
		},
	}, &response)
	if err != nil {
		return formatRelayCallError(err, client.Token)
	}
	if response.Error != nil {
		return errors.New(sanitizeRelayToken(response.Error.Message, client.Token))
	}
	trimmedResult := strings.TrimSpace(string(response.Result))
	if trimmedResult == "" || trimmedResult == "null" {
		return errors.New("invalid relay response: missing result")
	}

	var result struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if err := json.Unmarshal(response.Result, &result); err != nil {
		return fmt.Errorf("invalid relay response: %w", err)
	}
	if result.IsError {
		if len(result.Content) > 0 && strings.TrimSpace(result.Content[0].Text) != "" {
			return errors.New(sanitizeRelayToken(result.Content[0].Text, client.Token))
		}
		return errors.New("relay submission rejected")
	}
	if len(result.Content) == 1 {
		_, err = fmt.Fprintln(cmd.OutOrStdout(), result.Content[0].Text)
		return err
	}
	_, err = fmt.Fprintln(cmd.OutOrStdout(), string(response.Result))
	return err
}

func formatRelayCallError(err error, token string) error {
	var httpErr *cli.HTTPError
	if errors.As(err, &httpErr) {
		msg := strings.TrimSpace(httpErr.Body)
		var payload struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal([]byte(httpErr.Body), &payload) == nil {
			if strings.TrimSpace(payload.Error) != "" {
				msg = strings.TrimSpace(payload.Error)
			} else if strings.TrimSpace(payload.Message) != "" {
				msg = strings.TrimSpace(payload.Message)
			}
		}
		msg = sanitizeRelayToken(msg, token)
		if msg == "" {
			return fmt.Errorf("relay submission failed (HTTP %d)", httpErr.StatusCode)
		}
		return fmt.Errorf("relay submission failed (HTTP %d): %s", httpErr.StatusCode, msg)
	}
	return errors.New(sanitizeRelayToken(err.Error(), token))
}

func sanitizeRelayToken(msg, token string) string {
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[REDACTED]")
	}
	return msg
}

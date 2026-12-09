package main

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/multica-ai/multica/server/internal/util"
	"github.com/spf13/cobra"
)

func init() {
	management := &cobra.Command{Use: "management", Short: "Use or configure the workspace management tools", GroupID: groupCore}
	management.AddCommand(
		&cobra.Command{Use: "grant <agent-id>", Short: "Grant management access to an agent", Args: cobra.ExactArgs(1), RunE: setManagementAccess(true)},
		&cobra.Command{Use: "revoke <agent-id>", Short: "Revoke an agent's management access", Args: cobra.ExactArgs(1), RunE: setManagementAccess(false)},
		&cobra.Command{Use: "list", Short: "List the tools available to a management run", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
			return callManagement(cmd, "tools/list", nil)
		}},
		&cobra.Command{Use: "call <tool> <json-arguments>", Short: "Call a management tool from an agent run", Args: cobra.ExactArgs(2), RunE: func(cmd *cobra.Command, args []string) error {
			var arguments map[string]json.RawMessage
			if err := json.Unmarshal([]byte(args[1]), &arguments); err != nil || arguments == nil {
				return errors.New("arguments must be a JSON object")
			}
			return callManagement(cmd, "tools/call", map[string]any{"name": args[0], "arguments": arguments})
		}},
	)
	rootCmd.AddCommand(management)
}

func setManagementAccess(enabled bool) func(*cobra.Command, []string) error {
	return func(cmd *cobra.Command, args []string) error {
		client, err := newAPIClient(cmd)
		if err != nil {
			return err
		}
		if _, err := util.ParseUUID(args[0]); err != nil {
			return errors.New("agent ID must be a UUID")
		}
		var result json.RawMessage
		if err := client.PutJSON(cmd.Context(), "/api/agents/"+args[0]+"/management", map[string]bool{"enabled": enabled}, &result); err != nil {
			return err
		}
		_, err = fmt.Fprintln(cmd.OutOrStdout(), string(result))
		return err
	}
}

func callManagement(cmd *cobra.Command, method string, params any) error {
	client, err := newAPIClient(cmd)
	if err != nil {
		return err
	}
	var response struct {
		Result json.RawMessage           `json:"result"`
		Error  *struct{ Message string } `json:"error"`
	}
	err = client.PostJSON(cmd.Context(), "/api/management/mcp", map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, &response)
	if err != nil {
		return err
	}
	if response.Error != nil {
		return errors.New(response.Error.Message)
	}
	if method == "tools/call" {
		var result struct {
			Content []struct{ Text string } `json:"content"`
			IsError bool                    `json:"isError"`
		}
		if err := json.Unmarshal(response.Result, &result); err != nil {
			return err
		}
		if len(result.Content) == 1 {
			if result.IsError {
				return errors.New(result.Content[0].Text)
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), result.Content[0].Text)
			return err
		}
	}
	_, err = fmt.Fprintln(cmd.OutOrStdout(), string(response.Result))
	return err
}

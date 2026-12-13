package handler

import (
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/service"
)

// relayCoderInstructions returns the preset coder prompt for one language.
func relayCoderInstructions(t *testing.T, language string) string {
	t.Helper()
	for _, spec := range relayTeamSpecs(language) {
		if spec.SystemKey == service.RelayCoderSystemKey {
			return spec.Instructions
		}
	}
	t.Fatalf("no coder preset for language %q", language)
	return ""
}

// relayManagerInstructions returns the preset manager prompt for one language.
func relayManagerInstructions(t *testing.T, language string) string {
	t.Helper()
	for _, spec := range relayTeamSpecs(language) {
		if spec.SystemKey == service.SystemKeyRelayManager {
			return spec.Instructions
		}
	}
	t.Fatalf("no manager preset for language %q", language)
	return ""
}

// An inexpensive coding model cannot infer the repo layout on its own, so the
// dispatched issue must already carry the file map, non-goals, and runnable
// test commands. The manager preset must keep both its original control rules
// and the dispatch contract in every language.
func TestRelayTeamManagerPromptIncludesDispatchContract(t *testing.T) {
	cases := map[string][]string{
		"zh": {"relay_start", "b2_blocked", "relay_update_commands", "File Map", "Non-Goals", "focused_test_cmd", "full_test_cmd", "前台同步"},
		"en": {"relay_start", "b2_blocked", "relay_update_commands", "File Map", "Non-Goals", "focused_test_cmd", "full_test_cmd", "foreground"},
	}
	for language, wants := range cases {
		instructions := relayManagerInstructions(t, language)
		for _, want := range wants {
			if !strings.Contains(instructions, want) {
				t.Fatalf("language %q: manager prompt lost %q", language, want)
			}
		}
	}
}

// A coder told to run a test command in the background replies before the
// command finishes; a headless run exits with that reply, the command is
// killed, and the relay parses a truncated result. Both presets must forbid it
// in the rounds that run tests.
func TestRelayTeamCoderPromptRequiresForegroundTests(t *testing.T) {
	cases := map[string][]string{
		"zh": {"后台", "run_in_background", "Monitor", "前台同步", "还在跑"},
		"en": {"foreground", "run_in_background", "Monitor", "Never use", "still running"},
	}
	for language, wants := range cases {
		instructions := relayCoderInstructions(t, language)
		if !strings.Contains(instructions, "FULL_TEST: PASS") {
			t.Fatalf("language %q: coder prompt lost the full-test protocol", language)
		}
		for _, want := range wants {
			if !strings.Contains(instructions, want) {
				t.Fatalf("language %q: coder prompt lost %q", language, want)
			}
		}
	}
}

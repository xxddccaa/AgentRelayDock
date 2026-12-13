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

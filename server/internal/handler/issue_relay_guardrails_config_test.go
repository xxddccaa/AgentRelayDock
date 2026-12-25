package handler

import (
	"reflect"
	"testing"
)

func TestParseWorkspaceRelayGuardrails_EmptyAndMissing(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
	}{
		{name: "nil", raw: nil},
		{name: "empty", raw: []byte("")},
		{name: "whitespace", raw: []byte("   \n\t  ")},
		{name: "null", raw: []byte("null")},
		{name: "empty object", raw: []byte("{}")},
		{name: "other keys only", raw: []byte(`{"theme":"dark","custom":true}`)},
		{name: "null guardrails", raw: []byte(`{"relay_guardrails":null}`)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseWorkspaceRelayGuardrails(tc.raw)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got, WorkspaceRelayGuardrails{}) {
				t.Fatalf("expected zero value, got %+v", got)
			}
		})
	}
}

func TestParseWorkspaceRelayGuardrails_InvalidJSONAndTypes(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
	}{
		{name: "malformed json", raw: []byte(`{bad`)},
		{name: "root array", raw: []byte(`[]`)},
		{name: "root string", raw: []byte(`"hello"`)},
		{name: "guardrails not object", raw: []byte(`{"relay_guardrails":"bad"}`)},
		{name: "cost string", raw: []byte(`{"relay_guardrails":{"max_cost_usd":"5"}}`)},
		{name: "duration float", raw: []byte(`{"relay_guardrails":{"max_duration_minutes":12.5}}`)},
		{name: "duration string", raw: []byte(`{"relay_guardrails":{"max_duration_minutes":"90"}}`)},
		{name: "paths not array", raw: []byte(`{"relay_guardrails":{"protected_paths":"migrations/"}}`)},
		{name: "paths non-string element", raw: []byte(`{"relay_guardrails":{"protected_paths":["a",1]}}`)},
		{name: "webhook not string", raw: []byte(`{"relay_guardrails":{"webhook_url":123}}`)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseWorkspaceRelayGuardrails(tc.raw); err == nil {
				t.Fatalf("expected error for input %s", string(tc.raw))
			}
		})
	}
}

func TestParseWorkspaceRelayGuardrails_ValidConfig(t *testing.T) {
	raw := []byte(`{
		"unrelated": "keep-me",
		"relay_guardrails": {
			"max_cost_usd": 5.5,
			"max_duration_minutes": 90,
			"protected_paths": ["migrations/", "server/internal/auth/", "scripts/dock-engine.sh"],
			"webhook_url": "  https://hooks.example.com/relay?token=abc  "
		}
	}`)

	got, err := ParseWorkspaceRelayGuardrails(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.MaxCostUSD == nil || *got.MaxCostUSD != 5.5 {
		t.Fatalf("expected max_cost_usd=5.5, got %v", got.MaxCostUSD)
	}
	if got.MaxDurationMinutes == nil || *got.MaxDurationMinutes != 90 {
		t.Fatalf("expected max_duration_minutes=90, got %v", got.MaxDurationMinutes)
	}
	wantPaths := []string{"migrations/", "server/internal/auth/", "scripts/dock-engine.sh"}
	if !reflect.DeepEqual(got.ProtectedPaths, wantPaths) {
		t.Fatalf("expected paths %v, got %v", wantPaths, got.ProtectedPaths)
	}
	if got.WebhookURL != "https://hooks.example.com/relay?token=abc" {
		t.Fatalf("expected trimmed webhook_url, got %q", got.WebhookURL)
	}
}

func TestParseWorkspaceRelayGuardrails_AllowsZeroAndRejectsNegative(t *testing.T) {
	zero, err := ParseWorkspaceRelayGuardrails([]byte(`{"relay_guardrails":{"max_cost_usd":0,"max_duration_minutes":0}}`))
	if err != nil {
		t.Fatalf("unexpected error for zero values: %v", err)
	}
	if zero.MaxCostUSD == nil || *zero.MaxCostUSD != 0 {
		t.Fatalf("expected max_cost_usd=0, got %v", zero.MaxCostUSD)
	}
	if zero.MaxDurationMinutes == nil || *zero.MaxDurationMinutes != 0 {
		t.Fatalf("expected max_duration_minutes=0, got %v", zero.MaxDurationMinutes)
	}

	if _, err := ParseWorkspaceRelayGuardrails([]byte(`{"relay_guardrails":{"max_cost_usd":-0.01}}`)); err == nil {
		t.Fatal("expected error for negative max_cost_usd")
	}
	if _, err := ParseWorkspaceRelayGuardrails([]byte(`{"relay_guardrails":{"max_duration_minutes":-1}}`)); err == nil {
		t.Fatal("expected error for negative max_duration_minutes")
	}
}

func TestParseWorkspaceRelayGuardrails_PathsTrimAndDedupe(t *testing.T) {
	raw := []byte(`{"relay_guardrails":{"protected_paths":["","   ","  migrations/  ","server/internal/auth/","migrations/","\t","server/internal/auth/","scripts/dock-engine.sh"]}}`)
	got, err := ParseWorkspaceRelayGuardrails(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"migrations/", "server/internal/auth/", "scripts/dock-engine.sh"}
	if !reflect.DeepEqual(got.ProtectedPaths, want) {
		t.Fatalf("expected paths %v, got %v", want, got.ProtectedPaths)
	}
}

func TestParseWorkspaceRelayGuardrails_WebhookURLValidation(t *testing.T) {
	valid := []string{
		"",
		"   ",
		"https://hooks.example.com/relay",
		"HTTPS://HOOKS.EXAMPLE.COM/relay",
		"http://localhost/hook",
		"http://localhost:8080/hook",
		"http://127.0.0.1:9000/hook",
		"HTTP://LOCALHOST:3000/relay",
	}
	for _, u := range valid {
		t.Run("valid_"+u, func(t *testing.T) {
			raw := []byte(`{"relay_guardrails":{"webhook_url":"` + u + `"}}`)
			got, err := ParseWorkspaceRelayGuardrails(raw)
			if err != nil {
				t.Fatalf("expected valid webhook %q, got error: %v", u, err)
			}
			if u == "" || u == "   " {
				if got.WebhookURL != "" {
					t.Fatalf("expected empty webhook for %q, got %q", u, got.WebhookURL)
				}
			}
		})
	}

	invalid := []string{
		"http://example.com/hook",
		"http://localhost.evil.com/hook",
		"http://127.0.0.1.evil.com/hook",
		"ftp://example.com/hook",
		"javascript:alert(1)",
		"https://",
		"not-a-url",
	}
	for _, u := range invalid {
		t.Run("invalid_"+u, func(t *testing.T) {
			raw := []byte(`{"relay_guardrails":{"webhook_url":"` + u + `"}}`)
			if _, err := ParseWorkspaceRelayGuardrails(raw); err == nil {
				t.Fatalf("expected error for invalid webhook %q", u)
			}
		})
	}
}

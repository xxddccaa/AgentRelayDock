package agent

import (
	"context"
	"encoding/json"
	"log/slog"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestValidateCustomArgsRejectsSessionAndModelBypasses(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name     string
		provider string
		args     []string
		wantFlag string
	}{
		{name: "claude resume", provider: "claude", args: []string{"--resume", "old"}, wantFlag: "--resume"},
		{name: "claude inline resume", provider: "claude", args: []string{"--resume=old"}, wantFlag: "--resume"},
		{name: "claude short resume", provider: "claude", args: []string{"-r", "old"}, wantFlag: "-r"},
		{name: "claude attached short resume", provider: "claude", args: []string{"-rold"}, wantFlag: "-r"},
		{name: "claude inline short resume", provider: "claude", args: []string{"-r=old"}, wantFlag: "-r"},
		{name: "claude continue", provider: "claude", args: []string{"--continue"}, wantFlag: "--continue"},
		{name: "claude continue alias", provider: "claude", args: []string{"-c"}, wantFlag: "-c"},
		{name: "opencode short session", provider: "opencode", args: []string{"-s", "old"}, wantFlag: "-s"},
		{name: "opencode attached short session", provider: "opencode", args: []string{"-sold"}, wantFlag: "-s"},
		{name: "opencode long session", provider: "opencode", args: []string{"--session", "old"}, wantFlag: "--session"},
		{name: "opencode inline session", provider: "opencode", args: []string{"--session=old"}, wantFlag: "--session"},
		{name: "opencode continue", provider: "opencode", args: []string{"--continue"}, wantFlag: "--continue"},
		{name: "opencode continue alias", provider: "opencode", args: []string{"-c"}, wantFlag: "-c"},
		{name: "opencode grouped continue", provider: "opencode", args: []string{"-ic"}, wantFlag: "-c"},
		{name: "opencode grouped continue first", provider: "opencode", args: []string{"-ci"}, wantFlag: "-c"},
		{name: "opencode grouped continue and session", provider: "opencode", args: []string{"-cs", "old"}, wantFlag: "-c"},
		{name: "opencode grouped session then continue", provider: "opencode", args: []string{"-sc", "old"}, wantFlag: "-s"},
		{name: "opencode grouped session value", provider: "opencode", args: []string{"-ics", "old"}, wantFlag: "-c"},
		{name: "opencode grouped inline session", provider: "opencode", args: []string{"-ics=old"}, wantFlag: "-c"},
		{name: "opencode grouped inline continue boolean", provider: "opencode", args: []string{"-ic=true"}, wantFlag: "-c"},
		{name: "opencode unicode inline continue", provider: "opencode", args: []string{"-cf=résumé.txt"}, wantFlag: "-c"},
		{name: "opencode grouped unicode inline continue", provider: "opencode", args: []string{"-icf=résumé.txt"}, wantFlag: "-c"},
		{name: "opencode grouped model then continue", provider: "opencode", args: []string{"-mc"}, wantFlag: "-c"},
		{name: "opencode grouped continue unknown tail", provider: "opencode", args: []string{"-cfoo"}, wantFlag: "-c"},
		{name: "opencode grouped session first", provider: "opencode", args: []string{"-si"}, wantFlag: "-s"},
		{name: "openclaw model", provider: "openclaw", args: []string{"--model", "other"}, wantFlag: "--model"},
		// Model overrides stay saveable without a managed model; launch filters
		// them only when the agent has a model selection.
		{name: "claude model legacy", provider: "claude", args: []string{"--model", "o3"}},
		{name: "opencode model legacy", provider: "opencode", args: []string{"-m", "openai/gpt-5"}},
		{name: "opencode grouped model legacy", provider: "opencode", args: []string{"-im", "openai/gpt-5"}},
		{name: "codex model config legacy", provider: "codex", args: []string{"-c", `model="o3"`}},
		{name: "codex model provider legacy", provider: "codex", args: []string{"-c", `model_provider="custom"`}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateCustomArgs(tc.provider, tc.args)
			if tc.wantFlag == "" {
				if err != nil {
					t.Fatalf("ValidateCustomArgs(%q, %v) = %v, want nil", tc.provider, tc.args, err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantFlag) {
				t.Fatalf("ValidateCustomArgs(%q, %v) = %v, want rejection naming %q", tc.provider, tc.args, err, tc.wantFlag)
			}
		})
	}
}

func TestClaudeCustomArgsCannotOverrideManagedModelOrResume(t *testing.T) {
	t.Parallel()
	args := buildClaudeArgs(ExecOptions{
		Model: "managed-claude",
		CustomArgs: []string{
			"--model", "o3",
			"--model=o4",
			"--resume", "old-session",
			"--resume=old-session-2",
			"-r", "old-short",
			"-rold-attached",
			"--continue",
			"-c",
			"--max-turns", "7",
		},
	}, slog.Default())

	modelValues := []string{}
	for i := 0; i < len(args); i++ {
		if args[i] == "--model" && i+1 < len(args) {
			modelValues = append(modelValues, args[i+1])
		}
		if args[i] == "--resume" || strings.HasPrefix(args[i], "--resume=") || args[i] == "-r" || args[i] == "--continue" || args[i] == "-c" ||
			(strings.HasPrefix(args[i], "-r") && !strings.HasPrefix(args[i], "--")) {
			t.Fatalf("custom session selector survived filtering: %v", args)
		}
		if args[i] == "o3" || args[i] == "o4" || args[i] == "old-session" || args[i] == "old-session-2" || args[i] == "old-short" || args[i] == "old-attached" {
			t.Fatalf("conflicting custom value %q survived filtering: %v", args[i], args)
		}
	}
	if !reflect.DeepEqual(modelValues, []string{"managed-claude"}) {
		t.Fatalf("model values = %v, want only the managed model: %v", modelValues, args)
	}
	if !containsAdjacent(args, "--max-turns", "7") {
		t.Fatalf("unrelated custom arg was dropped: %v", args)
	}

	legacy := buildClaudeArgs(ExecOptions{CustomArgs: []string{"--model", "o3"}}, slog.Default())
	if !containsAdjacent(legacy, "--model", "o3") {
		t.Fatalf("custom --model must still work when no managed model is set: %v", legacy)
	}
}

func TestClaudeFreshLaunchStripsEquivalentSessionSelectors(t *testing.T) {
	t.Parallel()
	args := buildClaudeArgs(ExecOptions{
		CustomArgs: []string{
			"--resume", "old-long",
			"-r", "old-short",
			"-rold-attached",
			"--continue",
			"-c",
			"--max-turns", "3",
		},
	}, slog.Default())
	for _, arg := range args {
		switch {
		case arg == "--resume" || arg == "-r" || arg == "--continue" || arg == "-c":
			t.Fatalf("fresh claude launch kept session selector %q: %v", arg, args)
		case strings.HasPrefix(arg, "-r") && !strings.HasPrefix(arg, "--") && len(arg) > 2:
			t.Fatalf("fresh claude launch kept attached short resume %q: %v", arg, args)
		case arg == "old-long" || arg == "old-short" || arg == "old-attached":
			t.Fatalf("fresh claude launch kept session value %q: %v", arg, args)
		}
	}
	if !containsAdjacent(args, "--max-turns", "3") {
		t.Fatalf("unrelated custom arg was dropped: %v", args)
	}
	if !containsAdjacent(args, "--output-format", "stream-json") {
		t.Fatalf("protocol args missing from fresh launch: %v", args)
	}
}

func TestOpenCodeCustomArgsCannotOverrideManagedModelOrSession(t *testing.T) {
	t.Parallel()
	managed := filterOpenCodeCustomArgs([]string{
		"-m", "custom/model",
		"--model=custom-inline",
		"-mattached",
		"-s", "old-session",
		"--session=old-inline",
		"-sattached",
		"--continue",
		"-c",
		"--keep", "value",
	}, true, slog.Default())
	if !reflect.DeepEqual(managed, []string{"--keep", "value"}) {
		t.Fatalf("managed model filter = %v, want only unrelated args", managed)
	}

	legacy := filterOpenCodeCustomArgs([]string{
		"-m", "custom/model",
		"--model=custom-inline",
		"-mattached",
		"-s", "old-session",
		"--session=old-inline",
		"-sattached",
		"--continue",
		"-c",
		"--keep",
	}, false, slog.Default())
	want := []string{"-m", "custom/model", "--model=custom-inline", "-mattached", "--keep"}
	if !reflect.DeepEqual(legacy, want) {
		t.Fatalf("legacy filter = %v, want %v", legacy, want)
	}
}

func TestOpenCodeShortGroupSelectorsPreserveSafeOptions(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		managed bool
		args    []string
		want    []string
	}{
		{
			name: "interactive then continue",
			args: []string{"-ic", "--keep", "value"},
			want: []string{"-i", "--keep", "value"},
		},
		{
			name: "continue then interactive",
			args: []string{"-ci", "--keep", "value"},
			want: []string{"-i", "--keep", "value"},
		},
		{
			name: "grouped session consumes value",
			args: []string{"-ics", "old-session", "--keep", "value"},
			want: []string{"-i", "--keep", "value"},
		},
		{
			name: "grouped continue and session consumes value",
			args: []string{"-cs", "old-session", "--keep", "value"},
			want: []string{"--keep", "value"},
		},
		{
			name: "grouped session then continue leaves positional",
			args: []string{"-sc", "old-session", "--keep", "value"},
			want: []string{"old-session", "--keep", "value"},
		},
		{
			name: "grouped inline session",
			args: []string{"-ics=old-session", "--keep", "value"},
			want: []string{"-i", "--keep", "value"},
		},
		{
			name: "grouped model survives without managed model",
			args: []string{"-cm", "custom/model", "--keep", "value"},
			want: []string{"-m", "custom/model", "--keep", "value"},
		},
		{
			name: "grouped interactive and model",
			args: []string{"-icm", "custom/model", "--keep", "value"},
			want: []string{"-im", "custom/model", "--keep", "value"},
		},
		{
			name: "grouped inline model",
			args: []string{"-icm=custom/model", "--keep"},
			want: []string{"-im=custom/model", "--keep"},
		},
		{
			name:    "managed model group drops model",
			managed: true,
			args:    []string{"-icm", "custom/model", "--keep", "value"},
			want:    []string{"-i", "--keep", "value"},
		},
		{
			name:    "managed continue and model",
			managed: true,
			args:    []string{"-cm", "custom/model", "--keep", "value"},
			want:    []string{"--keep", "value"},
		},
		{
			name:    "managed session first preserves interactive",
			managed: true,
			args:    []string{"-si", "--keep"},
			want:    []string{"-i", "--keep"},
		},
		{
			name: "middle model default stays empty before option",
			args: []string{"-mc", "--keep", "value"},
			want: []string{"-m", "--keep", "value"},
		},
		{
			name: "middle model default stays empty before positional",
			args: []string{"-mc", "message", "--keep"},
			want: []string{"--model=", "message", "--keep"},
		},
		{
			name:    "grouped array survives as final option",
			managed: true,
			args:    []string{"-icf", "a.txt", "--keep"},
			want:    []string{"-if", "a.txt", "--keep"},
		},
		{
			name: "unicode inline continue keeps attachment",
			args: []string{"-cf=résumé.txt", "--keep", "value"},
			want: []string{"-f=résumé.txt", "--keep", "value"},
		},
		{
			name: "grouped interactive with unicode inline attachment",
			args: []string{"-icf=résumé.txt", "--keep"},
			want: []string{"-if=résumé.txt", "--keep"},
		},
		{
			name: "blocked final bool consumes false literal",
			args: []string{"-ic", "false", "--keep", "value"},
			want: []string{"-i", "--keep", "value"},
		},
		{
			name: "blocked final bool consumes true literal",
			args: []string{"-ic", "true", "--keep"},
			want: []string{"-i", "--keep"},
		},
		{
			name: "blocked final bool leaves uppercase literal positional",
			args: []string{"-ic", "FALSE", "--keep"},
			want: []string{"-i", "FALSE", "--keep"},
		},
		{
			name: "safe final bool keeps false literal",
			args: []string{"-ci", "false", "--keep", "value"},
			want: []string{"-i", "false", "--keep", "value"},
		},
		{
			name: "inline blocked selector pins moved boolean before positional literal",
			args: []string{"-ic=true", "false", "--keep"},
			want: []string{"-i=true", "false", "--keep"},
		},
		{
			name: "blocked final bool consumption pins moved boolean before positional literal",
			args: []string{"-ic", "false", "true", "--keep"},
			want: []string{"-i=true", "true", "--keep"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := filterOpenCodeCustomArgs(tc.args, tc.managed, slog.Default())
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("filterOpenCodeCustomArgs(%v, managed=%v) = %v, want %v", tc.args, tc.managed, got, tc.want)
			}
		})
	}
}

func TestOpenCodeShortGroupModelDigest(t *testing.T) {
	t.Parallel()
	base := ModelCustomArgsDigest("opencode", []string{"-m", "openai/gpt-5", "--keep"}, false)
	if base == "" {
		t.Fatal("base opencode model digest is empty")
	}
	for _, args := range [][]string{
		{"-im", "openai/gpt-5", "--keep"},
		{"-icm", "openai/gpt-5", "--keep"},
		{"-cm", "openai/gpt-5", "--keep"},
		{"-icm=openai/gpt-5", "--keep"},
	} {
		if got := ModelCustomArgsDigest("opencode", args, false); got != base {
			t.Fatalf("equivalent grouped opencode args %v produced digest %q, want %q", args, got, base)
		}
	}
	if got := ModelCustomArgsDigest("opencode", []string{"-icm", "openai/gpt-6", "--keep"}, false); got == base {
		t.Fatalf("changed grouped opencode model kept digest %q", got)
	}
	for _, args := range [][]string{
		{"-ic", "--keep"},
		{"-mc", "--keep"},
	} {
		if got := ModelCustomArgsDigest("opencode", args, false); got != "" {
			t.Fatalf("non-model grouped opencode args %v produced digest %q", args, got)
		}
	}
}

func TestCodexBuildArgsFiltersManagedModelConfigOverrides(t *testing.T) {
	t.Parallel()
	args := buildCodexArgs(ExecOptions{
		Model:     "gpt-managed",
		ExtraArgs: []string{"-c", `model="extra"`},
		CustomArgs: []string{
			"-c", `model="o3"`,
			"-c", `model_provider = "custom"`,
			`--config=model="inline"`,
			"'-c'", `'model_provider="quoted"'`,
			"-c", `sandbox="workspace-write"`,
			"--keep",
		},
	}, slog.Default())

	for _, forbidden := range []string{"o3", "inline", "custom", "quoted", "extra"} {
		for _, arg := range args {
			if strings.Contains(arg, forbidden) && arg != `sandbox="workspace-write"` {
				t.Fatalf("conflicting model override %q survived filtering: %v", forbidden, args)
			}
		}
	}
	if !containsAdjacent(args, "-c", `sandbox="workspace-write"`) || indexOf(args, "--keep") < 0 {
		t.Fatalf("unrelated args were dropped: %v", args)
	}

	legacy := buildCodexArgs(ExecOptions{CustomArgs: []string{"-c", `model="o3"`}}, slog.Default())
	if !containsAdjacent(legacy, "-c", `model="o3"`) {
		t.Fatalf("custom codex model config must survive when no managed model is set: %v", legacy)
	}
}

func TestCodexLaunchPrefixFiltersManagedModelConfigOverrides(t *testing.T) {
	t.Parallel()
	cmd := Command{Prefix: []string{
		"proxy", "run",
		"-c", `model="o3"`,
		"--config", `model_provider="custom"`,
		"-c", `profiles.work.model="profile-model"`,
		"-c", `profiles.work.model_provider="profile-provider"`,
		"-c", `sandbox="workspace-write"`,
		"--keep",
	}}
	filtered := cmd.withFilteredPrefix(func(prefix []string) []string {
		return filterCodexModelConfigOverrides(prefix, slog.Default())
	})
	want := []string{"proxy", "run", "-c", `sandbox="workspace-write"`, "--keep"}
	if !reflect.DeepEqual(filtered.Prefix, want) {
		t.Fatalf("filtered prefix = %v, want %v", filtered.Prefix, want)
	}
}

func TestCodexManagedModelFilterDropsProfileBindingOverrides(t *testing.T) {
	t.Parallel()
	args := buildCodexArgs(ExecOptions{
		Model: "gpt-managed",
		ExtraArgs: []string{
			"-c", `profiles.work.model_provider="extra-profile-provider"`,
			"-c", `model_reasoning_effort="high"`,
		},
		CustomArgs: []string{
			"-c", `profile="work"`,
			"-c", `profiles.work.model="profile-model"`,
			"-c", `profiles.work.model_provider="profile-provider"`,
			`-cprofiles.work.model="attached-profile-model"`,
			`--config=profiles.work.model_provider="inline-profile-provider"`,
			"-c", `profiles.work."model_provider"="quoted-profile-provider"`,
			"-c", `profiles.other.model_provider="other-profile-provider"`,
			"-c", `profiles.work.model_reasoning_effort="low"`,
			"-c", `sandbox="workspace-write"`,
			"--keep",
		},
	}, slog.Default())

	for _, forbidden := range []string{
		"extra-profile-provider", "profile-model", "profile-provider",
		"attached-profile-model", "inline-profile-provider", "quoted-profile-provider",
		"other-profile-provider",
	} {
		for _, arg := range args {
			if strings.Contains(arg, forbidden) {
				t.Fatalf("managed launch kept profile binding override %q: %v", forbidden, args)
			}
		}
	}
	if !containsAdjacent(args, "-c", `profile="work"`) {
		t.Fatalf("profile selection was dropped: %v", args)
	}
	if !containsAdjacent(args, "-c", `profiles.work.model_reasoning_effort="low"`) {
		t.Fatalf("unrelated profile setting was dropped: %v", args)
	}
	if !containsAdjacent(args, "-c", `sandbox="workspace-write"`) || indexOf(args, "--keep") < 0 {
		t.Fatalf("unrelated args were dropped: %v", args)
	}
	if !containsAdjacent(args, "-c", `model_reasoning_effort="high"`) {
		t.Fatalf("unrelated extra args were dropped: %v", args)
	}
}

func TestCodexAttachedConfigFlagsShareFilteringAndDigestParsing(t *testing.T) {
	t.Parallel()

	filtered := filterCodexModelConfigOverrides([]string{
		"-cmodel=o3",
		`-cmodel_provider="custom"`,
		"-c=model=o4",
		`'-cmodel_provider="quoted"'`,
		"-cprofiles.work.model=profile-model",
		`--config=profiles.work.model_provider="profile-provider"`,
		"-csandbox=workspace-write",
		"--keep",
	}, slog.Default())
	wantFiltered := []string{"-csandbox=workspace-write", "--keep"}
	if !reflect.DeepEqual(filtered, wantFiltered) {
		t.Fatalf("attached model override filter = %v, want %v", filtered, wantFiltered)
	}

	managed := buildCodexArgs(ExecOptions{
		Model:      "gpt-managed",
		ExtraArgs:  []string{`-cmodel="extra-attached"`},
		CustomArgs: []string{`-cmodel_provider="attached-provider"`, "-c=model=attached-inline", "-csandbox=workspace-write"},
	}, slog.Default())
	for _, forbidden := range []string{"extra-attached", "attached-provider", "attached-inline"} {
		for _, arg := range managed {
			if strings.Contains(arg, forbidden) {
				t.Fatalf("managed launch kept attached model override %q: %v", forbidden, managed)
			}
		}
	}
	if !containsAdjacent(managed, "-c", `sandbox="workspace-write"`) && !containsString(managed, "-csandbox=workspace-write") {
		t.Fatalf("unrelated attached config override was dropped: %v", managed)
	}

	base := ModelCustomArgsDigest("codex", []string{"-c", `model="o3"`, "-c", `model_provider="openai"`}, false)
	if base == "" {
		t.Fatal("base codex model digest is empty")
	}
	for _, args := range [][]string{
		{"-cmodel=o3", "-cmodel_provider=openai"},
		{`-cmodel="o3"`, `-c=model_provider="openai"`},
		{"--config=model=o3", "--config", `model_provider="openai"`},
		{"-c", "model = 'o3'", "-c", "model_provider = openai"},
	} {
		if got := ModelCustomArgsDigest("codex", args, false); got != base {
			t.Fatalf("equivalent attached config args %v produced digest %q, want %q", args, got, base)
		}
	}
	if got := ModelCustomArgsDigest("codex", []string{"-cmodel=o4"}, false); got == base {
		t.Fatalf("changed attached model value kept digest %q", got)
	}
	if got := ModelCustomArgsDigest("codex", []string{"-c=sandbox=workspace-write"}, false); got != "" {
		t.Fatalf("non-model attached config produced digest %q", got)
	}

	profileBase := ModelCustomArgsDigest("codex", []string{"-c", `profiles.work.model="o3"`, "-c", `profiles.work.model_provider="openai"`}, false)
	if profileBase == "" || profileBase == base {
		t.Fatalf("profile model args produced digest %q, want distinct non-empty digest", profileBase)
	}
	for _, args := range [][]string{
		{"-cprofiles.work.model=o3", "-cprofiles.work.model_provider=openai"},
		{"-c=profiles.work.model=o3", `--config=profiles.work.model_provider="openai"`},
		{"-c", `profiles.work."model"="o3"`, "--config", "profiles.work.model_provider = 'openai'"},
	} {
		if got := ModelCustomArgsDigest("codex", args, false); got != profileBase {
			t.Fatalf("equivalent profile config args %v produced digest %q, want %q", args, got, profileBase)
		}
	}
	if got := ModelCustomArgsDigest("codex", []string{"-c", `profiles.work.model="o4"`}, false); got == profileBase {
		t.Fatalf("changed profile model value kept digest %q", got)
	}
}

func TestCodexConfigModelOverrides(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		args []string
		want CodexModelOverrides
	}{
		{
			name: "separate config flags",
			args: []string{"-c", `model="o3"`, "-c", `model_provider="openai"`},
			want: CodexModelOverrides{Model: "o3", ModelProvider: "openai"},
		},
		{
			name: "attached config flags",
			args: []string{"-cmodel=o3", `-cmodel_provider="openai"`},
			want: CodexModelOverrides{Model: "o3", ModelProvider: "openai"},
		},
		{
			name: "inline config flags",
			args: []string{"-c=model=o3", "--config=model_provider=openai"},
			want: CodexModelOverrides{Model: "o3", ModelProvider: "openai"},
		},
		{
			name: "long separate config flags",
			args: []string{"--config", "model=o3", "--config", "model_provider='openai'"},
			want: CodexModelOverrides{Model: "o3", ModelProvider: "openai"},
		},
		{
			name: "dotted profile overrides",
			args: []string{
				"-c", `profile="work"`,
				"-c", `profiles.work.model="o3"`,
				"--config=profiles.work.model_provider=other",
			},
			want: CodexModelOverrides{
				Profile: "work",
				Profiles: map[string]CodexProfileModelOverrides{
					"work": {Model: "o3", ModelProvider: "other"},
				},
			},
		},
		{
			name: "quoted profile key segments",
			args: []string{
				"-c", `profiles.work."model"="o3"`,
				"-c", `profiles."work".model_provider="openai"`,
			},
			want: CodexModelOverrides{
				Profiles: map[string]CodexProfileModelOverrides{
					"work": {Model: "o3", ModelProvider: "openai"},
				},
			},
		},
		{
			name: "interactive model and profile flags are ignored",
			args: []string{"-m", "o3", "--model=o4", "-p", "work", "--profile=other"},
			want: CodexModelOverrides{},
		},
		{
			name: "config value is not a selector",
			args: []string{"-c", "-p=wrong", "-p", "right"},
			want: CodexModelOverrides{},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := CodexConfigModelOverrides(tc.args); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("CodexConfigModelOverrides(%v) = %+v, want %+v", tc.args, got, tc.want)
			}
		})
	}
}

func TestCodexAppServerModelOverridesRespectClapScope(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                string
		prefix, extra, cust []string
		managedModel        bool
		want                CodexModelOverrides
	}{
		{
			name:   "root prefix applies without child config override",
			prefix: []string{"-c", `model="prefix-model"`, "-c", `profiles.work.model_provider="prefix-provider"`},
			want: CodexModelOverrides{
				Model: "prefix-model",
				Profiles: map[string]CodexProfileModelOverrides{
					"work": {ModelProvider: "prefix-provider"},
				},
			},
		},
		{
			name:   "child config list replaces prefix list",
			prefix: []string{"-c", `model="prefix-model"`, "-c", `model_provider="prefix-provider"`},
			extra:  []string{"-c", `model_reasoning_effort="low"`},
			want:   CodexModelOverrides{},
		},
		{
			name:   "extra and custom child lists merge in order",
			prefix: []string{"-c", `model="ignored"`},
			extra:  []string{"-c", `profiles.work.model="extra-model"`},
			cust:   []string{"-c", `profiles.work.model_provider="custom-provider"`},
			want: CodexModelOverrides{
				Profiles: map[string]CodexProfileModelOverrides{
					"work": {Model: "extra-model", ModelProvider: "custom-provider"},
				},
			},
		},
		{
			name:         "managed model ignores filtered child config override",
			prefix:       []string{"-c", `profile="work"`},
			extra:        []string{"-c", `profiles.work.model_provider="other-provider"`},
			managedModel: true,
			want:         CodexModelOverrides{Profile: "work"},
		},
		{
			name:         "managed model keeps surviving child config scope",
			prefix:       []string{"-c", `profile="work"`},
			extra:        []string{"-c", `model_reasoning_effort="low"`},
			managedModel: true,
			want:         CodexModelOverrides{},
		},
		{
			name:   "interactive prefix flags are not config overrides",
			prefix: []string{"-m", "o3", "--model=o4", "-p", "work", "--profile=other"},
			want:   CodexModelOverrides{},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := CodexAppServerModelOverrides(tc.prefix, tc.extra, tc.cust, tc.managedModel); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("CodexAppServerModelOverrides(%v, %v, %v, managed=%v) = %+v, want %+v",
					tc.prefix, tc.extra, tc.cust, tc.managedModel, got, tc.want)
			}
		})
	}
}

func TestCodexNormalizeAppServerArgvMatchesLaunchScope(t *testing.T) {
	t.Parallel()
	prefix := []string{"-c", `model="prefix-model"`, "-c", `model_provider="prefix-provider"`}
	shellPolicy := []string{"-c", `shell_environment_policy.inherit="all"`}
	reasoning := []string{"-c", `model_reasoning_effort="low"`}

	t.Run("stripped shell policy leaves prefix scope", func(t *testing.T) {
		argv := NormalizeCodexAppServerArgv(prefix, shellPolicy, nil, nil, true, false, codexStandardServiceTier, slog.Default())
		if !reflect.DeepEqual(argv.Prefix, prefix) {
			t.Fatalf("normalized prefix = %v, want %v", argv.Prefix, prefix)
		}
		if len(argv.Child) != 0 {
			t.Fatalf("normalized child = %v, want managed shell policy stripped", argv.Child)
		}
		got := CodexAppServerModelOverrides(argv.Prefix, argv.Child, nil, false)
		want := CodexModelOverrides{Model: "prefix-model", ModelProvider: "prefix-provider"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("normalized model overrides = %+v, want %+v", got, want)
		}
	})

	t.Run("surviving child config keeps child scope", func(t *testing.T) {
		argv := NormalizeCodexAppServerArgv(prefix, shellPolicy, reasoning, nil, true, false, codexStandardServiceTier, slog.Default())
		if !reflect.DeepEqual(argv.Child, reasoning) {
			t.Fatalf("normalized child = %v, want surviving reasoning override %v", argv.Child, reasoning)
		}
		got := CodexAppServerModelOverrides(argv.Prefix, argv.Child, nil, false)
		if !reflect.DeepEqual(got, CodexModelOverrides{}) {
			t.Fatalf("normalized model overrides = %+v, want child scope without prefix binding", got)
		}
	})

	t.Run("without task home shell policy remains effective child config", func(t *testing.T) {
		argv := NormalizeCodexAppServerArgv(prefix, shellPolicy, nil, nil, false, false, codexStandardServiceTier, slog.Default())
		if !reflect.DeepEqual(argv.Child, shellPolicy) {
			t.Fatalf("normalized child = %v, want raw shell policy %v", argv.Child, shellPolicy)
		}
		got := CodexAppServerModelOverrides(argv.Prefix, argv.Child, nil, false)
		if !reflect.DeepEqual(got, CodexModelOverrides{}) {
			t.Fatalf("normalized model overrides = %+v, want child scope without prefix binding", got)
		}
	})

	t.Run("managed mcp override is stripped before scope detection", func(t *testing.T) {
		argv := NormalizeCodexAppServerArgv(prefix, []string{"-c", `mcp_servers.fetch={}`}, nil, json.RawMessage(`{"mcpServers":{}}`), true, false, codexStandardServiceTier, slog.Default())
		if len(argv.Child) != 0 {
			t.Fatalf("normalized child = %v, want managed mcp override stripped", argv.Child)
		}
		got := CodexAppServerModelOverrides(argv.Prefix, argv.Child, nil, false)
		if got.Model != "prefix-model" || got.ModelProvider != "prefix-provider" {
			t.Fatalf("normalized model overrides = %+v, want prefix binding", got)
		}
	})

	t.Run("priority fast mode conflicts do not hide prefix scope", func(t *testing.T) {
		argv := NormalizeCodexAppServerArgv(prefix, []string{"-c", "features.fast_mode=false"}, nil, nil, true, false, codexFastServiceTier, slog.Default())
		wantChild := []string{"--enable", codexFastModeFeature}
		if !reflect.DeepEqual(argv.Child, wantChild) {
			t.Fatalf("normalized child = %v, want %v", argv.Child, wantChild)
		}
		got := CodexAppServerModelOverrides(argv.Prefix, argv.Child, nil, false)
		if got.Model != "prefix-model" || got.ModelProvider != "prefix-provider" {
			t.Fatalf("normalized model overrides = %+v, want prefix binding", got)
		}
	})
}

func TestValidateCustomArgsModelCustomArgsDigest(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		provider  string
		a, b      []string
		different []string
		empty     []string
	}{
		{
			name: "claude", provider: "claude",
			a: []string{"--model", "o3", "--max-turns", "5"}, b: []string{"--max-turns", "5", "--model=o3"},
			different: []string{"--model", "o4"}, empty: []string{"--max-turns", "5"},
		},
		{
			name: "opencode", provider: "opencode",
			a: []string{"-m", "openai/gpt-5", "--keep"}, b: []string{"--model=openai/gpt-5", "--keep"},
			different: []string{"-mopenai/gpt-5", "-m", "openai/gpt-6"}, empty: []string{"--keep"},
		},
		{
			name: "codex", provider: "codex",
			a: []string{"-c", `model="o3"`, "-c", `model_provider="openai"`}, b: []string{"--config", "model=o3", "--config", `model_provider = "openai"`},
			different: []string{"-c", `model="o3"`, "-c", `model_provider="custom"`}, empty: []string{"-c", `sandbox="workspace-write"`},
		},
		{
			name: "xdcode uses codex config keys", provider: "xdcode",
			a: []string{"-c", `model="o3"`}, b: []string{"--config=model='o3'"},
			different: []string{"-c", `model="o4"`}, empty: []string{"-c", `model_reasoning_effort="high"`},
		},
		{
			name: "openclaw model stays out of custom digest", provider: "openclaw",
			a: []string{"--model", "x"}, b: []string{"--model", "y"}, different: []string{"--session-id", "s"}, empty: nil,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.provider == "openclaw" {
				for _, args := range [][]string{tc.a, tc.b, tc.different, tc.empty} {
					if got := ModelCustomArgsDigest(tc.provider, args, false); got != "" {
						t.Fatalf("openclaw custom model digest must stay empty, got %q for %v", got, args)
					}
				}
				if got := ModelCustomArgsDigest(tc.provider, tc.a, true); got != "" {
					t.Fatalf("managed openclaw model must ignore custom model digest, got %q", got)
				}
				return
			}
			gotA := ModelCustomArgsDigest(tc.provider, tc.a, false)
			gotB := ModelCustomArgsDigest(tc.provider, tc.b, false)
			if gotA == "" || gotA != gotB {
				t.Fatalf("equivalent %s args produced digests %q and %q", tc.name, gotA, gotB)
			}
			if got := ModelCustomArgsDigest(tc.provider, tc.different, false); got == gotA {
				t.Fatalf("changed %s model args did not change digest %q", tc.name, got)
			}
			if got := ModelCustomArgsDigest(tc.provider, tc.empty, false); got != "" {
				t.Fatalf("non-model %s args produced digest %q", tc.name, got)
			}
			if got := ModelCustomArgsDigest(tc.provider, tc.a, true); got != "" {
				t.Fatalf("managed %s model must ignore custom model digest, got %q", tc.name, got)
			}
		})
	}
}

func TestXdcodeResolveModelBinding(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	dir := t.TempDir()
	bin := dir + "/xdcode"
	writeTestExecutable(t, bin, []byte(`#!/bin/sh
case "$1" in
models)
  [ "$2" = list ] && [ "$3" = --json ] || exit 2
  printf '%s' '{"models":[{"id":"shared-id","name":"Shared","model":"underlying-model","provider":"underlying-provider"}]}'
  exit 0;;
esac
exit 1
`))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	provider, model, err := ResolveXdcodeModelBinding(ctx, Command{Path: bin}, t.TempDir(), "shared-id")
	if err != nil || provider != "underlying-provider" || model != "underlying-model" {
		t.Fatalf("binding = (%q, %q, %v), want (underlying-provider, underlying-model, nil)", provider, model, err)
	}
	if provider, model, err := ResolveXdcodeModelBinding(ctx, Command{Path: bin}, t.TempDir(), ""); err != nil || provider != "" || model != "" {
		t.Fatalf("empty binding = (%q, %q, %v), want empty", provider, model, err)
	}
	if _, _, err := ResolveXdcodeModelBinding(ctx, Command{Path: bin}, t.TempDir(), "missing"); err == nil {
		t.Fatal("unknown catalog id must fail")
	}
}

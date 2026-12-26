package agent

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// ModelCustomArgsDigest returns a stable digest of the custom_args tokens that
// determine the model a runtime launches with. Ignored overrides that the
// launch path strips when a managed model is set do not contribute, because
// they cannot change the effective binding. An empty string means no
// model-affecting custom arg is active.
func ModelCustomArgsDigest(provider string, args []string, managedModel bool) string {
	tokens := modelAffectingCustomArgs(provider, args, managedModel)
	if len(tokens) == 0 {
		return ""
	}
	sum := sha256.Sum256([]byte(strings.Join(tokens, "\x00")))
	return hex.EncodeToString(sum[:])
}

func modelAffectingCustomArgs(provider string, args []string, managedModel bool) []string {
	family := provider
	if resolved, ok := RuntimeProtocolFamily(provider); ok {
		family = resolved
	}
	switch family {
	case "claude":
		if managedModel {
			return nil
		}
		return customModelFlagValues(args, "--model")
	case "opencode":
		if managedModel {
			return nil
		}
		return opencodeModelFlagValues(args)
	case "codex":
		if managedModel {
			return nil
		}
		return codexModelConfigValues(args)
	case "openclaw":
		// OpenClaw's --model is always filtered from custom_args; the managed
		// binding is captured separately as OpenclawModelOverride.
		return nil
	default:
		return nil
	}
}

func customModelFlagValues(args []string, flagName string) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		arg := unshellQuoteArg(args[i])
		name, value, inline := splitFlagValue(arg)
		if name != flagName {
			continue
		}
		if !inline {
			if i+1 >= len(args) {
				continue
			}
			i++
			value = unshellQuoteArg(args[i])
		}
		out = append(out, "model="+canonicalModelValue(value))
	}
	return out
}

func opencodeModelFlagValues(args []string) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		arg := unshellQuoteArg(args[i])
		name, value, inline := splitFlagValue(arg)
		switch {
		case name == "-m" || name == "--model":
			if !inline {
				if i+1 >= len(args) {
					continue
				}
				next := unshellQuoteArg(args[i+1])
				if !opencodeShortNextEligible(next) {
					continue
				}
				i++
				value = next
			}
			out = append(out, "model="+canonicalModelValue(value))
		case strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && len(arg) >= 3:
			token := parseOpenCodeShortToken(arg, opencodeBlockedArgs)
			if !token.matched {
				// Preserve the historical attached short spelling for tokens
				// that are not legal yargs short-option groups.
				if strings.HasPrefix(arg, "-m") {
					out = append(out, "model="+canonicalModelValue(strings.TrimPrefix(arg[2:], "=")))
				}
				continue
			}
			for _, item := range token.items {
				if item.letter != 'm' || item.blocked {
					continue
				}
				switch item.valueSource {
				case opencodeShortValueInline:
					if item.value != "" {
						out = append(out, "model="+canonicalModelValue(item.value))
					}
				case opencodeShortValueNext:
					if !item.final || i+1 >= len(args) {
						continue
					}
					next := unshellQuoteArg(args[i+1])
					if !opencodeShortNextEligible(next) {
						continue
					}
					i++
					if next != "" {
						out = append(out, "model="+canonicalModelValue(next))
					}
				}
			}
		}
	}
	return out
}

func codexModelConfigValues(args []string) []string {
	var out []string
	for _, configArg := range codexConfigArgs(args) {
		key, rawValue, ok := splitCodexConfigAssignment(configArg.value)
		if !ok {
			continue
		}
		bindingKey, ok := parseCodexModelConfigKey(key)
		if !ok {
			continue
		}
		name := bindingKey.field
		if bindingKey.profile != "" {
			name = "profiles." + bindingKey.profile + "." + bindingKey.field
		}
		out = append(out, name+"="+canonicalModelValue(rawValue))
	}
	return out
}

// CodexProfileModelOverrides holds dotted `-c profiles.<name>.*` binding
// overrides that merge into Codex's config tree before a legacy profile is
// selected.
type CodexProfileModelOverrides struct {
	Model         string
	ModelProvider string
}

// CodexModelOverrides is the effective model binding selected by Codex
// app-server config overrides. Root `-c` model/provider overrides merge into
// the config before Codex selects a legacy profile; dotted
// `profiles.<name>.model[_provider]` overrides merge into that profile and only
// affect the binding when that profile is selected.
type CodexModelOverrides struct {
	Model         string
	ModelProvider string
	Profile       string
	Profiles      map[string]CodexProfileModelOverrides
}

// CodexConfigModelOverrides parses model binding config overrides from one
// Clap argv scope. Codex's built-in app-server forwards `-c/--config` values,
// not the interactive `-m/--model` or legacy `-p/--profile` flags. `-m` and
// `-p` values are still consumed so a value such as `-c -p=ignored` is not
// mistaken for a config option.
func CodexConfigModelOverrides(args []string) CodexModelOverrides {
	return codexConfigModelOverrides(args, false)
}

// CodexAppServerModelOverrides returns the model binding config overrides the
// launched app-server will actually use for one Clap argv pair. Launch paths
// must pass the Prefix and Child returned by NormalizeCodexAppServerArgv:
// prefix args sit before `app-server` (root Clap scope), while the normalized
// child list follows it. Clap's global `-c` option keeps only the child list
// when any surviving `-c` follows the subcommand, otherwise the root prefix
// list applies. The managedModel flag keeps raw parser callers consistent with
// model/provider `-c` filtering; normalized managed argv already has those
// entries removed.
func CodexAppServerModelOverrides(prefixArgs, extraArgs, customArgs []string, managedModel bool) CodexModelOverrides {
	invocationArgs := make([]string, 0, len(extraArgs)+len(customArgs))
	invocationArgs = append(invocationArgs, extraArgs...)
	invocationArgs = append(invocationArgs, customArgs...)
	if codexHasEffectiveConfigArg(invocationArgs, managedModel) {
		return codexConfigModelOverrides(invocationArgs, managedModel)
	}
	return codexConfigModelOverrides(prefixArgs, managedModel)
}

func codexConfigModelOverrides(args []string, managedModel bool) CodexModelOverrides {
	var overrides CodexModelOverrides
	for _, configArg := range codexConfigArgs(args) {
		key, rawValue, ok := splitCodexConfigAssignment(configArg.value)
		if !ok {
			continue
		}
		if bindingKey, ok := parseCodexModelConfigKey(key); ok {
			if managedModel {
				continue
			}
			value := canonicalModelValue(rawValue)
			if bindingKey.profile == "" {
				switch bindingKey.field {
				case "model":
					overrides.Model = value
				case "model_provider":
					overrides.ModelProvider = value
				}
				continue
			}
			profile := overrides.Profiles[bindingKey.profile]
			switch bindingKey.field {
			case "model":
				profile.Model = value
			case "model_provider":
				profile.ModelProvider = value
			}
			if overrides.Profiles == nil {
				overrides.Profiles = map[string]CodexProfileModelOverrides{}
			}
			overrides.Profiles[bindingKey.profile] = profile
			continue
		}
		if key == "profile" {
			overrides.Profile = canonicalModelValue(rawValue)
		}
	}
	return overrides
}

func codexHasEffectiveConfigArg(args []string, managedModel bool) bool {
	for _, configArg := range codexConfigArgs(args) {
		if !managedModel {
			return true
		}
		key, _, ok := splitCodexConfigAssignment(configArg.value)
		if !ok {
			return true
		}
		if _, managed := parseCodexModelConfigKey(key); !managed {
			return true
		}
	}
	return false
}

// codexConfigArgs returns every -c/--config option in one argv scope while
// consuming interactive -m/--model and -p/--profile values that app-server
// ignores, so their values cannot be mistaken for config assignments.
func codexConfigArgs(args []string) []codexConfigArg {
	var configArgs []codexConfigArg
	for i := 0; i < len(args); {
		if configArg, ok := parseCodexConfigArg(args, i); ok {
			configArgs = append(configArgs, configArg)
			i = configArg.next
			continue
		}
		if _, next, ok := matchCodexOption(args, i, "-m", "--model"); ok {
			i = next
			continue
		}
		if _, next, ok := matchCodexOption(args, i, "-p", "--profile"); ok {
			i = next
			continue
		}
		i++
	}
	return configArgs
}

type codexConfigArg struct {
	flag  string
	value string
	next  int
}

// parseCodexConfigArg recognizes every spelling Codex accepts for -c/--config:
// a separate value, --config=value, -c=value, and the attached short form
// -cvalue. Filtering and the model-binding digest share this parser so an
// override cannot be stripped by one and missed by the other.
func parseCodexConfigArg(args []string, i int) (codexConfigArg, bool) {
	value, next, ok := matchCodexOption(args, i, "-c", "--config")
	if !ok {
		return codexConfigArg{}, false
	}
	arg := unshellQuoteArg(args[i])
	flag := "-c"
	if arg == "--config" || strings.HasPrefix(arg, "--config=") {
		flag = "--config"
	}
	return codexConfigArg{flag: flag, value: value, next: next}, true
}

func matchCodexOption(args []string, i int, short, long string) (value string, next int, ok bool) {
	if i < 0 || i >= len(args) {
		return "", i, false
	}
	arg := unshellQuoteArg(args[i])
	if arg == short || arg == long {
		if i+1 >= len(args) {
			return "", i + 1, true
		}
		return unshellQuoteArg(args[i+1]), i + 2, true
	}
	if strings.HasPrefix(arg, long+"=") {
		return strings.TrimPrefix(arg, long+"="), i + 1, true
	}
	if strings.HasPrefix(arg, short+"=") {
		return strings.TrimPrefix(arg, short+"="), i + 1, true
	}
	if strings.HasPrefix(arg, short) && !strings.HasPrefix(arg, "--") && len(arg) > len(short) {
		return arg[len(short):], i + 1, true
	}
	return "", i, false
}

func splitFlagValue(arg string) (name, value string, inline bool) {
	if strings.HasPrefix(arg, "-") {
		if idx := strings.Index(arg, "="); idx > 0 {
			return arg[:idx], arg[idx+1:], true
		}
	}
	return arg, "", false
}

func splitCodexConfigAssignment(value string) (key, rawValue string, ok bool) {
	idx := strings.Index(value, "=")
	if idx <= 0 {
		return "", "", false
	}
	key = strings.TrimSpace(value[:idx])
	if unquoted, quoted := stripSurroundingQuotes(key); quoted {
		key = unquoted
	}
	return strings.TrimSpace(key), strings.TrimSpace(value[idx+1:]), true
}

type codexModelConfigKey struct {
	profile string
	field   string
}

// parseCodexModelConfigKey mirrors Codex's dotted `-c` key path for model
// binding fields. It accepts root keys and legacy profile keys, including
// quoted key segments, without matching unrelated nested fields.
func parseCodexModelConfigKey(key string) (codexModelConfigKey, bool) {
	parts := strings.Split(key, ".")
	for i := range parts {
		parts[i] = normalizeCodexConfigKeySegment(parts[i])
	}
	switch len(parts) {
	case 1:
		if isCodexModelBindingField(parts[0]) {
			return codexModelConfigKey{field: parts[0]}, true
		}
	case 3:
		if parts[0] == "profiles" && parts[1] != "" && isCodexModelBindingField(parts[2]) {
			return codexModelConfigKey{profile: parts[1], field: parts[2]}, true
		}
	}
	return codexModelConfigKey{}, false
}

func isCodexModelBindingField(field string) bool {
	return field == "model" || field == "model_provider"
}

func normalizeCodexConfigKeySegment(segment string) string {
	segment = strings.TrimSpace(segment)
	if unquoted, quoted := stripSurroundingQuotes(segment); quoted {
		return strings.TrimSpace(unquoted)
	}
	return segment
}

func canonicalModelValue(value string) string {
	value = strings.TrimSpace(value)
	if unquoted, quoted := stripSurroundingQuotes(value); quoted {
		return unquoted
	}
	return value
}

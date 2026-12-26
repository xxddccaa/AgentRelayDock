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
	for i := 0; i < len(args); {
		configArg, ok := parseCodexConfigArg(args, i)
		if !ok {
			i++
			continue
		}
		i = configArg.next
		key, rawValue, ok := splitCodexConfigAssignment(configArg.value)
		if !ok || (key != "model" && key != "model_provider") {
			continue
		}
		out = append(out, key+"="+canonicalModelValue(rawValue))
	}
	return out
}

// CodexModelOverrides is the effective model binding selected by known Codex
// launch arguments. Root `-c` model/provider overrides are merged into the
// config before Codex selects a legacy profile, while `-m/--model` is a direct
// CLI override applied after the profile. Keeping them separate lets the
// daemon mirror that precedence without false retirements.
type CodexModelOverrides struct {
	Model         string
	ModelProvider string
	DirectModel   string
	Profile       string
}

// CodexModelArgumentOverrides scans argument regions in launch order (runtime
// launch prefix, daemon extra args, agent custom_args). Root config overrides
// and direct model flags are tracked separately because Codex layers a legacy
// profile over merged root config but applies `-m/--model` afterward. Config
// values are consumed before checking model/profile flags so a value such as
// `-c -p=ignored` cannot be mistaken for a selector.
func CodexModelArgumentOverrides(argSets ...[]string) CodexModelOverrides {
	var overrides CodexModelOverrides
	for _, args := range argSets {
		for i := 0; i < len(args); {
			if configArg, ok := parseCodexConfigArg(args, i); ok {
				i = configArg.next
				key, rawValue, ok := splitCodexConfigAssignment(configArg.value)
				if !ok {
					continue
				}
				switch key {
				case "model":
					overrides.Model = canonicalModelValue(rawValue)
				case "model_provider":
					overrides.ModelProvider = canonicalModelValue(rawValue)
				case "profile":
					overrides.Profile = canonicalModelValue(rawValue)
				}
				continue
			}
			if value, next, ok := matchCodexOption(args, i, "-m", "--model"); ok {
				overrides.DirectModel = canonicalModelValue(value)
				i = next
				continue
			}
			if value, next, ok := matchCodexOption(args, i, "-p", "--profile"); ok {
				overrides.Profile = canonicalModelValue(value)
				i = next
				continue
			}
			i++
		}
	}
	return overrides
}

// CodexProfileArg returns the profile selected by the last -p/--profile option
// in args, accepting Codex's separate, =value, and attached short spellings.
func CodexProfileArg(args []string) string {
	return CodexModelArgumentOverrides(args).Profile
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

func canonicalModelValue(value string) string {
	value = strings.TrimSpace(value)
	if unquoted, quoted := stripSurroundingQuotes(value); quoted {
		return unquoted
	}
	return value
}

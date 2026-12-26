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
				i++
				value = unshellQuoteArg(args[i])
			}
			out = append(out, "model="+canonicalModelValue(value))
		case strings.HasPrefix(arg, "-m") && !strings.HasPrefix(arg, "--") && len(arg) > 2:
			out = append(out, "model="+canonicalModelValue(strings.TrimPrefix(arg[2:], "=")))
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

// CodexProfileArg returns the profile selected by the last -p/--profile option
// in args, accepting Codex's separate, =value, and attached short spellings.
func CodexProfileArg(args []string) string {
	profile := ""
	for i := 0; i < len(args); {
		if _, next, ok := matchCodexOption(args, i, "-c", "--config"); ok {
			i = next
			continue
		}
		value, next, ok := matchCodexOption(args, i, "-p", "--profile")
		if !ok {
			i++
			continue
		}
		profile = value
		i = next
	}
	return profile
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

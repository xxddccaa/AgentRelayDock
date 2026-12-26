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
	for i := 0; i < len(args); i++ {
		arg := unshellQuoteArg(args[i])
		flag, value, inline := splitFlagValue(arg)
		if flag != "-c" && flag != "--config" {
			continue
		}
		if !inline {
			if i+1 >= len(args) {
				continue
			}
			i++
			value = unshellQuoteArg(args[i])
		}
		key, rawValue, ok := splitCodexConfigAssignment(value)
		if !ok || (key != "model" && key != "model_provider") {
			continue
		}
		out = append(out, key+"="+canonicalModelValue(rawValue))
	}
	return out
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

package issuerelay

import (
	"path"
	"sort"
	"strconv"
	"strings"
)

// ParseProtectedPathPatterns parses comma- or newline-separated protected path
// patterns (globs with ** / * or directory prefixes) into normalized patterns.
// Empty or whitespace-only input returns nil so an unset configuration keeps
// default relay behavior unchanged.
func ParseProtectedPathPatterns(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '\n' || r == '\r'
	})
	var out []string
	seen := make(map[string]struct{}, len(parts))
	for _, part := range parts {
		norm := normalizeProtectedPattern(part)
		if norm == "" {
			continue
		}
		if _, exists := seen[norm]; exists {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// ExtractChangedPathsFromDelivery collects normalized repository paths from
// the delivery's DiffStat, DiffPreview ("diff --git a/... b/..." headers), and
// DirtyFiles. Results are deduplicated and sorted for deterministic reporting.
func ExtractChangedPathsFromDelivery(delivery Delivery) []string {
	seen := make(map[string]struct{})
	add := func(raw string) {
		norm := normalizeRepoPath(raw)
		if norm == "" || norm == "/dev/null" || norm == "dev/null" {
			return
		}
		seen[norm] = struct{}{}
	}

	for _, line := range strings.Split(delivery.DiffStat, "\n") {
		for _, p := range parseDiffStatLine(line) {
			add(p)
		}
	}
	for _, line := range strings.Split(delivery.DiffPreview, "\n") {
		for _, p := range parseDiffGitHeader(line) {
			add(p)
		}
	}
	for _, entry := range delivery.DirtyFiles {
		for _, p := range parseDirtyFileEntry(entry) {
			add(p)
		}
	}

	if len(seen) == 0 {
		return nil
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// MatchProtectedPaths returns the deduplicated, sorted subset of paths that
// match at least one pattern. Matching operates strictly on path segments with
// two-pointer wildcard expansion (no regular expressions or exponential
// backtracking).
func MatchProtectedPaths(paths, patterns []string) []string {
	if len(paths) == 0 || len(patterns) == 0 {
		return nil
	}
	normPatterns := make([]string, 0, len(patterns))
	for _, pat := range patterns {
		if norm := normalizeProtectedPattern(pat); norm != "" {
			normPatterns = append(normPatterns, norm)
		}
	}
	if len(normPatterns) == 0 {
		return nil
	}

	patSegs := make([][]string, len(normPatterns))
	patHasGlob := make([]bool, len(normPatterns))
	for i, np := range normPatterns {
		patSegs[i] = strings.Split(np, "/")
		patHasGlob[i] = strings.ContainsRune(np, '*')
	}

	seen := make(map[string]struct{})
	for _, rawPath := range paths {
		norm := normalizeRepoPath(rawPath)
		if norm == "" {
			continue
		}
		if _, already := seen[norm]; already {
			continue
		}
		segs := strings.Split(norm, "/")
		for i := range patSegs {
			if matchNormalizedSegments(patSegs[i], patHasGlob[i], segs) {
				seen[norm] = struct{}{}
				break
			}
		}
	}

	if len(seen) == 0 {
		return nil
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func normalizeProtectedPattern(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = unquoteGitPath(s)
	s = strings.ReplaceAll(s, "\\", "/")
	hadTrailingSlash := strings.HasSuffix(s, "/")
	s = cleanRelativeSlashPath(s)
	if s == "" {
		return ""
	}
	if hadTrailingSlash && strings.ContainsRune(s, '*') && !strings.HasSuffix(s, "/**") {
		s += "/**"
	}
	return s
}

func normalizeRepoPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = unquoteGitPath(s)
	if s == "/dev/null" {
		return ""
	}
	s = strings.ReplaceAll(s, "\\", "/")
	return cleanRelativeSlashPath(s)
}

func cleanRelativeSlashPath(s string) string {
	for strings.HasPrefix(s, "./") || strings.HasPrefix(s, "/") {
		s = strings.TrimPrefix(s, "./")
		s = strings.TrimPrefix(s, "/")
	}
	s = path.Clean(s)
	for strings.HasPrefix(s, "./") || strings.HasPrefix(s, "/") {
		s = strings.TrimPrefix(s, "./")
		s = strings.TrimPrefix(s, "/")
	}
	s = strings.TrimSuffix(s, "/")
	if s == "" || s == "." {
		return ""
	}
	return s
}

func unquoteGitPath(s string) string {
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		if unquoted, err := strconv.Unquote(s); err == nil {
			return unquoted
		}
		return s[1 : len(s)-1]
	}
	return s
}

func matchNormalizedSegments(patSegs []string, hasGlob bool, pathSegs []string) bool {
	if !hasGlob {
		// Literal pattern matches either the exact path or any nested child under
		// that directory prefix.
		if len(pathSegs) < len(patSegs) {
			return false
		}
		for i := range patSegs {
			if patSegs[i] != pathSegs[i] {
				return false
			}
		}
		return true
	}
	return matchSegments(patSegs, pathSegs)
}

// matchSegments matches pathSegs against patSegs where "**" matches zero or
// more whole path segments. Uses a two-pointer loop with no recursion.
func matchSegments(patSegs, pathSegs []string) bool {
	pi, si := 0, 0
	starIdx := -1
	matchIdx := 0
	for si < len(pathSegs) {
		if pi < len(patSegs) && patSegs[pi] != "**" && matchSegment(patSegs[pi], pathSegs[si]) {
			pi++
			si++
		} else if pi < len(patSegs) && patSegs[pi] == "**" {
			starIdx = pi
			matchIdx = si
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			si = matchIdx
		} else {
			return false
		}
	}
	for pi < len(patSegs) && patSegs[pi] == "**" {
		pi++
	}
	return pi == len(patSegs)
}

// matchSegment matches a single path segment against a pattern containing
// literal bytes and '*' wildcards using the linear-backtrack two-pointer
// algorithm. Because '*' is ASCII (0x2a), byte matching is UTF-8 safe.
func matchSegment(pat, name string) bool {
	pi, ni := 0, 0
	starIdx := -1
	matchIdx := 0
	for ni < len(name) {
		if pi < len(pat) && pat[pi] == name[ni] {
			pi++
			ni++
		} else if pi < len(pat) && pat[pi] == '*' {
			starIdx = pi
			matchIdx = ni
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			ni = matchIdx
		} else {
			return false
		}
	}
	for pi < len(pat) && pat[pi] == '*' {
		pi++
	}
	return pi == len(pat)
}

func parseDiffStatLine(line string) []string {
	line = strings.TrimRight(line, "\r")
	idx := strings.IndexByte(line, '|')
	if idx <= 0 {
		return nil
	}
	left := strings.TrimSpace(line[:idx])
	if left == "" {
		return nil
	}
	return expandDiffStatPath(left)
}

func expandDiffStatPath(left string) []string {
	open := strings.IndexByte(left, '{')
	closeIdx := strings.IndexByte(left, '}')
	if open >= 0 && closeIdx > open {
		inside := left[open+1 : closeIdx]
		if arrow := strings.Index(inside, " => "); arrow >= 0 {
			prefix := left[:open]
			suffix := left[closeIdx+1:]
			oldMid := strings.TrimSpace(inside[:arrow])
			newMid := strings.TrimSpace(inside[arrow+len(" => "):])
			return []string{prefix + oldMid + suffix, prefix + newMid + suffix}
		}
	}
	if arrow := strings.Index(left, " => "); arrow >= 0 {
		oldPath := strings.TrimSpace(left[:arrow])
		newPath := strings.TrimSpace(left[arrow+len(" => "):])
		return []string{oldPath, newPath}
	}
	return []string{left}
}

func parseDiffGitHeader(line string) []string {
	line = strings.TrimRight(line, "\r")
	if !strings.HasPrefix(line, "diff --git ") {
		return nil
	}
	rest := strings.TrimSpace(strings.TrimPrefix(line, "diff --git "))
	if rest == "" {
		return nil
	}
	var rawA, rawB string
	if strings.HasPrefix(rest, `"`) {
		var ok bool
		rawA, rest, ok = consumeGitToken(rest)
		if !ok {
			return nil
		}
		rawB, _, ok = consumeGitToken(rest)
		if !ok {
			return nil
		}
	} else if a, b, ok := splitMixedQuotedDiffGit(rest); ok {
		rawA, rawB = a, b
	} else if fields := strings.Fields(rest); len(fields) == 2 && strings.HasPrefix(fields[1], "b/") {
		rawA, rawB = fields[0], fields[1]
	} else if strings.HasPrefix(rest, "a/") {
		rawA, rawB = splitUnquotedDiffGit(rest)
	} else {
		return nil
	}
	var out []string
	if p := stripDiffPrefix(rawA, "a/"); p != "" {
		out = append(out, p)
	}
	if p := stripDiffPrefix(rawB, "b/"); p != "" {
		out = append(out, p)
	}
	return out
}

func consumeGitToken(s string) (tok, rest string, ok bool) {
	s = strings.TrimLeft(s, " \t")
	if s == "" {
		return "", "", false
	}
	if s[0] == '"' {
		escaped := false
		for i := 1; i < len(s); i++ {
			if escaped {
				escaped = false
				continue
			}
			if s[i] == '\\' {
				escaped = true
				continue
			}
			if s[i] == '"' {
				return unquoteGitPath(s[:i+1]), s[i+1:], true
			}
		}
		return "", "", false
	}
	idx := strings.IndexAny(s, " \t")
	if idx < 0 {
		return s, "", true
	}
	return s[:idx], s[idx:], true
}

func splitMixedQuotedDiffGit(rest string) (string, string, bool) {
	if !strings.HasPrefix(rest, "a/") {
		return "", "", false
	}
	offset := 0
	for {
		idx := strings.Index(rest[offset:], ` "b/`)
		if idx < 0 {
			return "", "", false
		}
		pos := offset + idx
		tok, trailing, ok := consumeGitToken(rest[pos+1:])
		if ok && strings.TrimSpace(trailing) == "" {
			return rest[:pos], tok, true
		}
		offset = pos + len(` "b/`)
	}
}

func splitUnquotedDiffGit(rest string) (string, string) {
	// Prefer a split where both sides name the same path (handles filenames
	// containing " b/").
	search := rest
	offset := 0
	for {
		idx := strings.Index(search, " b/")
		if idx < 0 {
			break
		}
		pos := offset + idx
		left := rest[:pos]
		right := rest[pos+1:]
		if strings.TrimPrefix(left, "a/") == strings.TrimPrefix(right, "b/") {
			return left, right
		}
		offset = pos + 3
		search = rest[offset:]
	}
	if idx := strings.LastIndex(rest, " b/"); idx >= 0 {
		return rest[:idx], rest[idx+1:]
	}
	return "", ""
}

func stripDiffPrefix(raw, prefix string) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "/dev/null" {
		return ""
	}
	return strings.TrimPrefix(s, prefix)
}

func parseDirtyFileEntry(entry string) []string {
	s := strings.TrimSpace(entry)
	if s == "" {
		return nil
	}
	if idx := strings.IndexAny(s, " \t"); idx > 0 && idx <= 2 && isGitStatusCode(s[:idx]) {
		s = strings.TrimSpace(s[idx+1:])
	}
	if arrow := strings.Index(s, " -> "); arrow >= 0 {
		oldPath := strings.TrimSpace(s[:arrow])
		newPath := strings.TrimSpace(s[arrow+len(" -> "):])
		return []string{oldPath, newPath}
	}
	return []string{s}
}

func isGitStatusCode(code string) bool {
	for i := 0; i < len(code); i++ {
		switch code[i] {
		case 'M', 'A', 'D', 'R', 'C', 'U', 'T', '?', '!':
		default:
			return false
		}
	}
	return len(code) > 0
}

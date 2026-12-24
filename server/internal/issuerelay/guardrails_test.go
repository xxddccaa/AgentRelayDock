package issuerelay

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestParseProtectedPathPatterns(t *testing.T) {
	if got := ParseProtectedPathPatterns(""); got != nil {
		t.Fatalf("empty input = %v, want nil", got)
	}
	if got := ParseProtectedPathPatterns("  ,\n\r\t , "); got != nil {
		t.Fatalf("whitespace input = %v, want nil", got)
	}

	raw := "./server\\migrations/**, .github/\n**/auth/\r\nserver/migrations/**, /server//secret/*.go"
	want := []string{
		"server/migrations/**",
		".github",
		"**/auth/**",
		"server/secret/*.go",
	}
	got := ParseProtectedPathPatterns(raw)
	if !slices.Equal(got, want) {
		t.Fatalf("ParseProtectedPathPatterns() = %#v, want %#v", got, want)
	}
}

func TestExtractChangedPathsFromDelivery(t *testing.T) {
	delivery := Delivery{
		DiffStat: strings.Join([]string{
			" server/migrations/001.sql | 12 ++++++++++++",
			" server/{old => new}/auth.go | 2 +-",
			" server/{ => auth}/login.go | 4 ++++",
			" old/path.go => new/path.go | 1 +",
			" 4 files changed, 19 insertions(+), 1 deletion(-)",
		}, "\n"),
		DiffPreview: strings.Join([]string{
			"diff --git a/./.github/workflows/ci.yml b/.github/workflows/ci.yml",
			"--- a/.github/workflows/ci.yml",
			"+++ b/.github/workflows/ci.yml",
			"+diff --git a/fake/in/hunk.go b/fake/in/hunk.go",
			`diff --git "a/dir with spaces/file.go" "b/dir with spaces/file.go"`,
			"diff --git a/deleted/secret.go b/dev/null",
		}, "\n"),
		DirtyFiles: []string{
			"M  AGENTS.md",
			"?? .agents/skills/multica-platform/",
			"R  legacy\\file.go -> server/auth/moved.go",
			"plain/path.go",
		},
	}

	got := ExtractChangedPathsFromDelivery(delivery)
	want := []string{
		".agents/skills/multica-platform",
		".github/workflows/ci.yml",
		"AGENTS.md",
		"deleted/secret.go",
		"dir with spaces/file.go",
		"legacy/file.go",
		"new/path.go",
		"old/path.go",
		"plain/path.go",
		"server/auth/login.go",
		"server/auth/moved.go",
		"server/login.go",
		"server/migrations/001.sql",
		"server/new/auth.go",
		"server/old/auth.go",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("ExtractChangedPathsFromDelivery() =\n  got:  %#v\n  want: %#v", got, want)
	}
}

func TestExtractChangedPathsFromDeliveryUnquotedSpaces(t *testing.T) {
	delivery := Delivery{
		DiffPreview: "diff --git a/dir b/my file.go b/dir b/my file.go\n",
	}
	got := ExtractChangedPathsFromDelivery(delivery)
	want := []string{"dir b/my file.go"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestProtectedPathDiffGitMixedQuotedHeader(t *testing.T) {
	delivery := Delivery{
		DiffPreview: strings.Join([]string{
			`diff --git a/old.go "b/server/migrations/\344\270\255\346\226\207.sql"`,
			`diff --git a/legacy.go "b/server/auth/my file.go"`,
			`diff --git a/unquoted space.go "b/server/auth/dir \"with\" quote.go"`,
		}, "\n"),
	}
	got := ExtractChangedPathsFromDelivery(delivery)
	want := []string{
		"legacy.go",
		"old.go",
		`server/auth/dir "with" quote.go`,
		"server/auth/my file.go",
		"server/migrations/中文.sql",
		"unquoted space.go",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("ExtractChangedPathsFromDelivery() =\n  got:  %#v\n  want: %#v", got, want)
	}

	patterns := ParseProtectedPathPatterns("server/migrations/**, **/auth/**")
	matched := MatchProtectedPaths(got, patterns)
	wantMatched := []string{
		`server/auth/dir "with" quote.go`,
		"server/auth/my file.go",
		"server/migrations/中文.sql",
	}
	if !slices.Equal(matched, wantMatched) {
		t.Fatalf("MatchProtectedPaths() =\n  got:  %#v\n  want: %#v", matched, wantMatched)
	}
}

func TestMatchProtectedPaths(t *testing.T) {
	patterns := ParseProtectedPathPatterns("server/migrations/**, .github, **/auth/**, server/config/*.env, Dockerfile")
	paths := []string{
		"./server\\migrations/001_init.sql",
		"server/migrations/nested/002.sql",
		"server/migrations",
		"server/migrations_v2/001.sql",
		".github/workflows/ci.yml",
		".github-docs/readme.md",
		"auth/login.go",
		"server/internal/auth/jwt.go",
		"server/internal/auth/sub/token.go",
		"server/internal/authz/perm.go",
		"server/internal/auth.go",
		"server/config/prod.env",
		"server/config/nested/prod.env",
		"Dockerfile",
		"Dockerfile.dev",
		"server/internal/handler/issue_relay.go",
	}

	got := MatchProtectedPaths(paths, patterns)
	want := []string{
		".github/workflows/ci.yml",
		"Dockerfile",
		"auth/login.go",
		"server/config/prod.env",
		"server/internal/auth/jwt.go",
		"server/internal/auth/sub/token.go",
		"server/migrations",
		"server/migrations/001_init.sql",
		"server/migrations/nested/002.sql",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("MatchProtectedPaths() =\n  got:  %#v\n  want: %#v", got, want)
	}
}

func TestMatchProtectedPathsTrailingSlashPatterns(t *testing.T) {
	patterns := ParseProtectedPathPatterns("**/auth/, apps/*/")
	paths := []string{
		"server/internal/auth/token.go",
		"server/internal/authz/perm.go",
		"apps/web/src/index.ts",
		"server/file.go",
	}
	got := MatchProtectedPaths(paths, patterns)
	want := []string{
		"apps/web/src/index.ts",
		"server/internal/auth/token.go",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestMatchProtectedPathsEmptyInputs(t *testing.T) {
	if got := MatchProtectedPaths([]string{"server/migrations/001.sql"}, nil); got != nil {
		t.Fatalf("empty patterns = %v, want nil", got)
	}
	if got := MatchProtectedPaths(nil, []string{"server/migrations/**"}); got != nil {
		t.Fatalf("empty paths = %v, want nil", got)
	}
}

func TestMatchProtectedPathsLinearTimeNoReDoS(t *testing.T) {
	patSeg := strings.Repeat("a*", 25) + "b"
	longName := strings.Repeat("a", 60)
	deepPat := strings.Repeat("**/a", 20) + "/b"
	deepPath := strings.Repeat("a/", 40) + "c"

	start := time.Now()
	if got := MatchProtectedPaths([]string{longName, deepPath}, []string{patSeg, deepPat}); got != nil {
		t.Fatalf("unexpected match: %v", got)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("matching took %v, expected linear-time completion", elapsed)
	}
}

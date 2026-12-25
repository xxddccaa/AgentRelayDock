#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$ROOT_DIR/scripts/build-version.sh"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

assert_eq() {
  local label=$1 actual=$2 expected=$3
  if [ "$actual" != "$expected" ]; then
    fail "$label: got '$actual', want '$expected'"
  fi
}

init_repo() {
  local dir=$1
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" config user.name "Test User"
  git -C "$dir" config user.email "test@example.com"
}

commit_file() {
  local dir=$1 file=$2 content=$3 msg=$4
  printf '%s\n' "$content" > "$dir/$file"
  git -C "$dir" add "$file"
  git -C "$dir" commit -q -m "$msg"
}

# 1. Non-git directory
non_git="$tmp_dir/non-git"
mkdir -p "$non_git"
assert_eq "non-git default" "$(bash "$SCRIPT" "$non_git")" "v0.5.0-0-g0000000"
assert_eq "non-git custom base" "$(DOCK_BUILD_BASE_VERSION=v0.9.0 bash "$SCRIPT" "$non_git")" "v0.9.0-0-g0000000"

# 2. Empty git repository (no HEAD commit yet)
empty_repo="$tmp_dir/empty-repo"
init_repo "$empty_repo"
assert_eq "empty repo" "$(bash "$SCRIPT" "$empty_repo")" "v0.5.0-0-g0000000"

# 3. Untagged clean repository
untagged="$tmp_dir/untagged"
init_repo "$untagged"
commit_file "$untagged" a.txt "one" "first"
commit_file "$untagged" b.txt "two" "second"
git -C "$untagged" tag non-version-tag
short_untagged="$(git -C "$untagged" rev-parse --short HEAD)"
count_untagged="$(git -C "$untagged" rev-list --count HEAD)"
assert_eq "untagged clean" "$(bash "$SCRIPT" "$untagged")" "v0.5.0-${count_untagged}-g${short_untagged}"

# 4. DOCK_BUILD_BASE_VERSION override on untagged repository
assert_eq "untagged custom base" \
  "$(DOCK_BUILD_BASE_VERSION=v1.2.0 bash "$SCRIPT" "$untagged")" \
  "v1.2.0-${count_untagged}-g${short_untagged}"

# 5. Default repo_dir ('.') when called with no argument
assert_eq "default repo_dir" "$(cd "$untagged" && bash "$SCRIPT")" "v0.5.0-${count_untagged}-g${short_untagged}"

# 6. Untagged repository with only an untracked file stays clean (no -dirty)
printf 'untracked\n' > "$untagged/untracked.txt"
assert_eq "untagged with untracked file" "$(bash "$SCRIPT" "$untagged")" "v0.5.0-${count_untagged}-g${short_untagged}"
rm -f "$untagged/untracked.txt"

# 7. Untagged repository with tracked modification gets -dirty
printf 'modified\n' >> "$untagged/a.txt"
assert_eq "untagged dirty tracked edit" "$(bash "$SCRIPT" "$untagged")" "v0.5.0-${count_untagged}-g${short_untagged}-dirty"
git -C "$untagged" checkout -q -- a.txt

# 8. Tagged repository (exact v* tag)
tagged="$tmp_dir/tagged"
init_repo "$tagged"
commit_file "$tagged" a.txt "one" "first"
git -C "$tagged" tag v0.4.25
assert_eq "exact v* tag" "$(bash "$SCRIPT" "$tagged")" "v0.4.25"

# 9. Commit after v* tag preserves git describe output
commit_file "$tagged" b.txt "two" "second"
short_tagged="$(git -C "$tagged" rev-parse --short HEAD)"
assert_eq "commit after v* tag" "$(bash "$SCRIPT" "$tagged")" "v0.4.25-1-g${short_tagged}"

# 10. Dirty commit after v* tag appends -dirty
printf 'modified\n' >> "$tagged/a.txt"
assert_eq "dirty after v* tag" "$(bash "$SCRIPT" "$tagged")" "v0.4.25-1-g${short_tagged}-dirty"
git -C "$tagged" checkout -q -- a.txt

# 11. Match devDescribeRe / DEV_DESCRIBE_RE shape on untagged fallback
untagged_out="$(bash "$SCRIPT" "$untagged")"
[[ "$untagged_out" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+-[0-9]+-g[0-9a-fA-F]+ ]] \
  || fail "untagged output '$untagged_out' does not match git-describe regex"

echo "✓ build-version.sh handles tagged, untagged, dirty, and non-git directories"

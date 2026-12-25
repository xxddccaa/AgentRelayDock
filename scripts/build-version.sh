#!/usr/bin/env bash
# Compute a Go ldflags main.version string that preserves real v[0-9]* git
# tags and falls back to git-describe shape when no matching tag exists.
#
# Why: bare commit SHAs fail CheckMinCLIVersion / checkQuickCreateCliVersion
# as "missing". Using a synthetic v0.5.0-<count>-g<short>[-dirty] fallback
# satisfies every current CLI version gate without matching release-tag checks
# (parseReleaseVersion / IsReleaseVersion), so local builds are not overwritten
# by upstream GitHub release auto-updates.
set -euo pipefail

repo_dir="${1:-.}"

described="$(git -C "$repo_dir" describe --tags --match 'v[0-9]*' --dirty 2>/dev/null || true)"
if [ -n "$described" ]; then
  printf '%s\n' "$described"
  exit 0
fi

base="${DOCK_BUILD_BASE_VERSION:-v0.5.0}"
short="$(git -C "$repo_dir" rev-parse --short HEAD 2>/dev/null || true)"
if [ -z "$short" ]; then
  printf '%s-0-g0000000\n' "$base"
  exit 0
fi

count="$(git -C "$repo_dir" rev-list --count HEAD 2>/dev/null || printf '0')"
dirty=""
if ! git -C "$repo_dir" diff-index --quiet HEAD -- 2>/dev/null; then
  dirty="-dirty"
fi
printf '%s-%s-g%s%s\n' "$base" "$count" "$short" "$dirty"

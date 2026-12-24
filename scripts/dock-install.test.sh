#!/usr/bin/env bash
# Behaviour of scripts/dock-install.sh against a temp runtime home and stub tools.
# Never modifies the host's real ~/.local/share/agentrelaydock or runs real CLIs.
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
installer="$root_dir/scripts/dock-install.sh"

for tool in git node bash tar curl lsof; do
  command -v "$tool" >/dev/null 2>&1 || { echo "skipping dock-install tests: $tool is not installed"; exit 0; }
done

tmp_dir="$(cd "$(mktemp -d)" && pwd -P)"
cleanup() { rm -rf "$tmp_dir"; }
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

file_mode() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

require_contains() {
  local file=$1 expected=$2
  if ! grep -Fq -- "$expected" "$file"; then
    echo "Expected output to contain: $expected" >&2
    echo "Observed:" >&2
    sed 's/^/  /' "$file" >&2
    exit 1
  fi
}

require_absent() {
  local file=$1 unexpected=$2
  if grep -Fq -- "$unexpected" "$file"; then
    echo "Unexpected text in output: $unexpected" >&2
    sed 's/^/  /' "$file" >&2
    exit 1
  fi
}

# Static safety checks: no git push and no direct invocation of real AI CLIs.
if grep -En '^[^#]*\bgit\b[^#]*[[:space:]]push([[:space:];]|$)' "$installer" >/dev/null; then
  fail "dock-install.sh contains a git push"
fi
if grep -En '^[^#]*\b(claude|codex|agy|xdcode)\b' "$installer" >/dev/null; then
  fail "dock-install.sh references an AI CLI directly"
fi

# Isolate HOME and runtime home completely.
export HOME="$tmp_dir/home"
mkdir -p "$HOME" "$tmp_dir/bin" "$tmp_dir/state" "$tmp_dir/repo/scripts"
export STUB_STATE="$tmp_dir/state"
runtime="$tmp_dir/runtime"
out="$tmp_dir/out"

# Build stub toolchain (keep real node so version & JSON helpers execute normally).
for t in pnpm go pg_ctl initdb psql pg_dump pg_restore make; do
  cat > "$tmp_dir/bin/$t" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf '%s %s\n' "$t" "\$*" >> "\$STUB_STATE/calls.log"
case "$t" in
  initdb)
    pgdata=""
    while [ \$# -gt 0 ]; do
      case "\$1" in -D) pgdata=\$2; shift 2 ;; *) shift ;; esac
    done
    mkdir -p "\$pgdata"
    echo 17 > "\$pgdata/PG_VERSION"
    : > "\$pgdata/postgresql.conf"
    ;;
  pg_ctl)
    sub=""
    for arg in "\$@"; do
      case "\$arg" in start|stop|status) sub=\$arg ;; esac
    done
    state_file="\$STUB_STATE/pg.running"
    case "\$sub" in
      status) [ -f "\$state_file" ] ;;
      start) touch "\$state_file" ;;
      stop) rm -f "\$state_file" ;;
    esac
    ;;
  psql)
    sql=""
    while [ \$# -gt 0 ]; do
      case "\$1" in -c|-Atqc) sql=\$2; shift 2 ;; *) shift ;; esac
    done
    case "\$sql" in
      *"FROM pg_database"*) [ ! -f "\$STUB_STATE/db.exists" ] || echo 1 ;;
      "CREATE DATABASE "*) touch "\$STUB_STATE/db.exists" ;;
    esac
    ;;
  make)
    target="\${1:-}"
    case "\$target" in
      up)
        mkdir -p "\$DOCK_RUNTIME_HOME/dev/envs/stable-test"
        printf 'NAME=stable-test\nDIR=%s\nENV_FILE=%s\nPROFILE=stable-test\n' \
          "\$PWD" "\$DOCK_RUNTIME_HOME/config/development.env" > "\$DOCK_RUNTIME_HOME/dev/envs/stable-test/manifest.env"
        ;;
      dock-build)
        mkdir -p "\$DOCK_RUNTIME_HOME/releases/20261224T000000Z-abc1234"
        printf '%s\n' "\$DOCK_RUNTIME_HOME/releases/20261224T000000Z-abc1234"
        ;;
      dock-promote)
        rel="\${2#ARGS=}"
        ln -sfn "\$rel" "\$DOCK_RUNTIME_HOME/releases/current"
        ;;
    esac
    ;;
esac
EOF
  chmod +x "$tmp_dir/bin/$t"
done

# Stub scripts/dock-engine.sh and scripts/dock-bridge.mjs inside a throwaway repo
# so the test never runs real builds or contacts a server.
cat > "$tmp_dir/repo/scripts/dock-engine.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'dock-engine %s\n' "$*" >> "$STUB_STATE/calls.log"
EOF
cat > "$tmp_dir/repo/scripts/dock-bridge.mjs" <<'EOF'
import { appendFileSync } from "node:fs";
appendFileSync(`${process.env.STUB_STATE}/calls.log`, `dock-bridge ${process.argv.slice(2).join(" ")}\n`);
EOF
cp "$installer" "$tmp_dir/repo/scripts/dock-install.sh"
chmod +x "$tmp_dir/repo/scripts/dock-engine.sh" "$tmp_dir/repo/scripts/dock-install.sh"

run_install() {
  PATH="$tmp_dir/bin:$PATH" bash "$tmp_dir/repo/scripts/dock-install.sh" "$@"
}

# 1. Usage and bad options.
run_install --help > "$out" 2>&1 || fail "--help failed"
require_contains "$out" "--check-only"
require_contains "$out" "--skip-install"
require_contains "$out" "--runtime-home"

status=0
run_install --unknown > "$out" 2>&1 || status=$?
[ "$status" -eq 2 ] || fail "expected exit 2 for unknown flag, got $status"

status=0
run_install --runtime-home > "$out" 2>&1 || status=$?
[ "$status" -eq 2 ] || fail "expected exit 2 for missing --runtime-home arg, got $status"

status=0
run_install --repo "$tmp_dir/does-not-exist" > "$out" 2>&1 || status=$?
[ "$status" -eq 2 ] || fail "expected exit 2 for invalid --repo, got $status"
echo "✓ dock-install.sh CLI validation passes"

# 2. --check-only writes nothing.
run_install --check-only --runtime-home "$runtime" > "$out" 2>&1 || fail "--check-only failed"
require_contains "$out" "[ok  ] pg_ctl"
require_contains "$out" "node version >= 22"
[ ! -e "$runtime" ] || fail "--check-only created $runtime"
[ ! -e "$HOME/.local/share/agentrelaydock" ] || fail "--check-only touched HOME/.local/share/agentrelaydock"

# Missing required tool causes --check-only to exit non-zero and name the tool.
mkdir -p "$tmp_dir/empty-bin"
for t in git node bash tar curl lsof sed dirname uname; do
  if command -v "$t" >/dev/null 2>&1; then ln -sf "$(command -v "$t")" "$tmp_dir/empty-bin/$t"; fi
done
status=0
env -i HOME="$HOME" PATH="$tmp_dir/empty-bin" bash "$tmp_dir/repo/scripts/dock-install.sh" --check-only --runtime-home "$runtime" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "--check-only succeeded with missing tools"
require_contains "$out" "missing required tool: pnpm"
echo "✓ --check-only reports missing tools and makes zero writes"

# 3. Fresh install into isolated --runtime-home.
export http_proxy="http://proxy.internal:8080"
export https_proxy="http://proxy.internal:8080"
export no_proxy="internal.example"
export NO_PROXY="internal.example"

run_install --runtime-home "$runtime" --repo "$tmp_dir/repo" > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "fresh install failed"; }
[ -f "$runtime/activate.sh" ] || fail "activate.sh was not created"
[ -x "$runtime/postgres-ctl.sh" ] || fail "postgres-ctl.sh was not created or not executable"
[ -f "$runtime/config/development.env" ] || fail "development.env was not created"
[ "$(file_mode "$runtime/config")" = 700 ] || fail "config dir mode is $(file_mode "$runtime/config"), want 700"
[ "$(file_mode "$runtime/profiles")" = 700 ] || fail "profiles dir mode is $(file_mode "$runtime/profiles"), want 700"
[ "$(file_mode "$runtime/postgres")" = 700 ] || fail "postgres dir mode is $(file_mode "$runtime/postgres"), want 700"
[ "$(file_mode "$runtime/config/development.env")" = 600 ] || fail "development.env mode is $(file_mode "$runtime/config/development.env"), want 600"
[ -f "$runtime/postgres/data/PG_VERSION" ] || fail "postgres cluster was not initialized"
[ -L "$runtime/releases/current" ] || fail "releases/current was not linked"

# Secrets must not appear in stdout/stderr.
jwt_val="$(sed -n 's/^JWT_SECRET=//p' "$runtime/config/development.env")"
pg_pass="$(sed -n 's/^POSTGRES_PASSWORD=//p' "$runtime/config/development.env")"
[ -n "$jwt_val" ] && [ -n "$pg_pass" ] || fail "development.env missing generated secrets"
require_absent "$out" "$jwt_val"
require_absent "$out" "$pg_pass"
require_contains "$out" "no authenticated profile found"

# activate.sh must work identically in bash and zsh, keep proxy, and append loopback once.
for sh_bin in bash zsh; do
  command -v "$sh_bin" >/dev/null 2>&1 || continue
  check_line="$("$sh_bin" -c '
    set -eu
    export http_proxy="http://proxy.internal:8080"
    export no_proxy="corp.local"
    export NO_PROXY="corp.local"
    source "$1"
    source "$1"
    printf "%s|%s|%s|%s\n" "$DOCK_RUNTIME_HOME" "$http_proxy" "$no_proxy" "$NO_PROXY"
  ' _ "$runtime/activate.sh")"
  [ "$check_line" = "$runtime|http://proxy.internal:8080|corp.local,localhost,127.0.0.1,::1|corp.local,localhost,127.0.0.1,::1" ] \
    || fail "$sh_bin activate.sh output was: $check_line"
done

grep -Fq "initdb " "$STUB_STATE/calls.log" || fail "initdb was not invoked"
grep -Fq "pnpm install --frozen-lockfile" "$STUB_STATE/calls.log" || fail "pnpm install was not invoked"
grep -Fq "make up" "$STUB_STATE/calls.log" || fail "make up was not invoked"
grep -Fq "make dock-build" "$STUB_STATE/calls.log" || fail "make dock-build was not invoked"
grep -Fq "make dock-promote ARGS=20261224T000000Z-abc1234" "$STUB_STATE/calls.log" || fail "make dock-promote was not invoked"
echo "✓ fresh install initializes runtime, bash/zsh activate.sh, postgres-ctl.sh, and release"

# 4. Idempotency: existing credentials/scripts/cluster/release are preserved,
# and bootstrap runs once a profile token exists.
printf '# custom sentinel\n' >> "$runtime/activate.sh"
printf '# custom pg sentinel\n' >> "$runtime/postgres-ctl.sh"
activate_sum="$(cksum < "$runtime/activate.sh")"
pgctl_sum="$(cksum < "$runtime/postgres-ctl.sh")"
devenv_sum="$(cksum < "$runtime/config/development.env")"
mkdir -p "$runtime/profiles/stable-test"
printf '{"token":"stub-profile-token"}\n' > "$runtime/profiles/stable-test/config.json"
chmod 600 "$runtime/profiles/stable-test/config.json"
profile_sum="$(cksum < "$runtime/profiles/stable-test/config.json")"

: > "$STUB_STATE/calls.log"
run_install --skip-install --runtime-home "$runtime" --repo "$tmp_dir/repo" > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "second install failed"; }
[ "$(cksum < "$runtime/activate.sh")" = "$activate_sum" ] || fail "activate.sh was overwritten"
[ "$(cksum < "$runtime/postgres-ctl.sh")" = "$pgctl_sum" ] || fail "postgres-ctl.sh was overwritten"
[ "$(cksum < "$runtime/config/development.env")" = "$devenv_sum" ] || fail "development.env was overwritten"
[ "$(cksum < "$runtime/profiles/stable-test/config.json")" = "$profile_sum" ] || fail "profile config was overwritten"
require_absent "$out" "stub-profile-token"
! grep -Fq "initdb " "$STUB_STATE/calls.log" || fail "second install re-ran initdb"
! grep -Fq "pnpm install" "$STUB_STATE/calls.log" || fail "--skip-install still ran pnpm install"
! grep -Fq "make up" "$STUB_STATE/calls.log" || fail "second install re-ran make up"
! grep -Fq "make dock-build" "$STUB_STATE/calls.log" || fail "second install re-ran make dock-build"
! grep -Fq "make dock-promote" "$STUB_STATE/calls.log" || fail "second install re-ran make dock-promote"
grep -Fq "dock-engine release start" "$STUB_STATE/calls.log" || fail "second install did not call release start"
grep -Fq "dock-bridge bootstrap --project AgentRelayDock-SelfDev --repo $tmp_dir/repo" "$STUB_STATE/calls.log" || fail "second install did not bootstrap project"
echo "✓ second run is idempotent, honors --skip-install, and never overwrites credentials"

[ ! -e "$HOME/.local/share/agentrelaydock" ] || fail "something wrote to HOME/.local/share/agentrelaydock"
echo "✓ dock-install.sh tests verified"

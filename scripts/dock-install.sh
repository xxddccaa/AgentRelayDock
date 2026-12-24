#!/usr/bin/env bash
# Idempotent one-click install and local recovery for AgentRelayDock.
#
#   dock-install.sh [--check-only] [--skip-install] [--runtime-home DIR]
#                   [--repo DIR] [--project TITLE]
#
# What it does (skipping any step whose artifact already exists):
#   1. Checks the local toolchain (git, node >= 22, pnpm, go, curl, make, tar,
#      lsof, and PostgreSQL 17 client/server binaries).
#   2. Creates the isolated runtime directory layout (0700 on secret dirs).
#   3. Writes a bash/zsh-compatible activate.sh (preserves proxy variables and
#      exempts localhost,127.0.0.1,::1 from proxying).
#   4. Writes postgres-ctl.sh, initializes the isolated PostgreSQL cluster when
#      PG_VERSION is absent, and starts it.
#   5. Creates config/development.env (mode 0600) with random secrets if absent;
#      existing credential files are never overwritten.
#   6. Installs JS dependencies (unless --skip-install).
#   7. Runs `make up` if no stable environment is registered yet.
#   8. Builds and promotes a release if releases/current is absent; otherwise
#      starts the current release via dock-engine.sh release start.
#   9. Bootstraps the self-development project when a profile token is present.
#
# Never invokes real AI CLIs, never runs git push, and never prints secrets.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

CHECK_ONLY=0
SKIP_INSTALL=0
RUNTIME_HOME="${DOCK_RUNTIME_HOME:-${AGENTRELAYDOCK_RUNTIME_HOME:-$HOME/.local/share/agentrelaydock}}"
REPO_DIR="$REPO_ROOT"
PROJECT_TITLE="AgentRelayDock-SelfDev"
POSTGRES_PORT="${DOCK_POSTGRES_PORT:-5432}"
BACKEND_PORT="${DOCK_BACKEND_PORT:-18429}"
FRONTEND_PORT="${DOCK_FRONTEND_PORT:-13349}"

usage() {
  cat <<'EOF'
Usage: dock-install.sh [options]

Options:
  --check-only          Check toolchain and existing runtime state without writing
  --skip-install        Skip `pnpm install --frozen-lockfile`
  --runtime-home DIR    Override runtime home (default: $DOCK_RUNTIME_HOME or ~/.local/share/agentrelaydock)
  --repo DIR            Repository directory to bind for bootstrap (default: this checkout)
  --project TITLE       Project title for bootstrap (default: AgentRelayDock-SelfDev)
  -h, --help            Show this help text

Environment: DOCK_RUNTIME_HOME, AGENTRELAYDOCK_RUNTIME_HOME, DOCK_POSTGRES_PORT,
DOCK_BACKEND_PORT, DOCK_FRONTEND_PORT.
EOF
}

die() {
  printf 'dock-install: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf 'dock-install: %s\n' "$*" >&2
  exit 2
}

info() { printf '  %s\n' "$*"; }
ok() { printf '[ok  ] %s\n' "$*"; }
warn_line() { printf '[warn] %s\n' "$*"; }
fail_line() { printf '[fail] %s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }

require_arg() {
  local flag=$1 value=${2-}
  [ -n "$value" ] || die_usage "$flag requires a value"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check-only) CHECK_ONLY=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --runtime-home) require_arg "$1" "${2-}"; RUNTIME_HOME="$2"; shift 2 ;;
    --repo) require_arg "$1" "${2-}"; REPO_DIR="$2"; shift 2 ;;
    --project) require_arg "$1" "${2-}"; PROJECT_TITLE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die_usage "unknown option '$1'" ;;
  esac
done

case "$POSTGRES_PORT" in ""|*[!0-9]*) die_usage "DOCK_POSTGRES_PORT must be numeric" ;; esac
case "$BACKEND_PORT" in ""|*[!0-9]*) die_usage "DOCK_BACKEND_PORT must be numeric" ;; esac
case "$FRONTEND_PORT" in ""|*[!0-9]*) die_usage "DOCK_FRONTEND_PORT must be numeric" ;; esac

if [ ! -d "$REPO_DIR" ]; then
  die_usage "--repo $REPO_DIR is not a directory"
fi
REPO_DIR="$(cd "$REPO_DIR" && pwd -P)"

# POSIX single-quote escaping: identical behavior in sh, bash, and zsh.
shell_quote_single() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

add_noproxy() {
  local cur=$1 h
  for h in localhost 127.0.0.1 ::1; do
    case ",$cur," in
      *,"$h",*) ;;
      *) cur="${cur:+$cur,}$h" ;;
    esac
  done
  printf '%s' "$cur"
}

detect_os() {
  case "$(uname -s)" in
    Darwin) printf 'macos' ;;
    Linux) printf 'linux' ;;
    *) printf 'other' ;;
  esac
}

detect_pg_bin_dir() {
  local os=$1 candidate
  if command -v pg_ctl >/dev/null 2>&1 && command -v initdb >/dev/null 2>&1; then
    dirname "$(command -v pg_ctl)"
    return 0
  fi
  if [ "$os" = "macos" ]; then
    for candidate in /opt/homebrew/opt/postgresql@17/bin /usr/local/opt/postgresql@17/bin; do
      if [ -x "$candidate/pg_ctl" ]; then
        printf '%s' "$candidate"
        return 0
      fi
    done
  elif [ "$os" = "linux" ]; then
    for candidate in /usr/lib/postgresql/17/bin /usr/pgsql-17/bin; do
      if [ -x "$candidate/pg_ctl" ]; then
        printf '%s' "$candidate"
        return 0
      fi
    done
  fi
  return 1
}

OS_NAME="$(detect_os)"
PG_BIN_DIR=""
if PG_BIN_DIR="$(detect_pg_bin_dir "$OS_NAME" 2>/dev/null)"; then
  case ":$PATH:" in
    *":$PG_BIN_DIR:"*) ;;
    *) export PATH="$PG_BIN_DIR:$PATH" ;;
  esac
fi

random_hex() {
  local bytes=$1
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    node -e 'process.stdout.write(require("node:crypto").randomBytes(Number(process.argv[1])).toString("hex"))' "$bytes"
  fi
}

check_toolchain() {
  local missing=0 tool node_major
  step "Checking toolchain ($OS_NAME)"
  for tool in git node pnpm go curl make tar lsof pg_ctl initdb psql pg_dump pg_restore; do
    if command -v "$tool" >/dev/null 2>&1; then
      ok "$tool"
    else
      fail_line "missing required tool: $tool"
      missing=1
    fi
  done

  if command -v node >/dev/null 2>&1; then
    node_major="$(node -e 'process.stdout.write(String(process.versions.node.split(".")[0]))' 2>/dev/null || printf '0')"
    case "$node_major" in
      ''|*[!0-9]*) node_major=0 ;;
    esac
    if [ "$node_major" -ge 22 ]; then
      ok "node version >= 22 (v$(node -e 'process.stdout.write(process.versions.node)'))"
    else
      fail_line "node >= 22 required (found v$(node -e 'process.stdout.write(process.versions.node)' 2>/dev/null || printf 'unknown'))"
      missing=1
    fi
  fi

  return "$missing"
}

check_runtime_state() {
  step "Checking runtime state at $RUNTIME_HOME"
  local item path
  for item in \
    "activate.sh:$RUNTIME_HOME/activate.sh" \
    "postgres-ctl.sh:$RUNTIME_HOME/postgres-ctl.sh" \
    "postgres data:$RUNTIME_HOME/postgres/data/PG_VERSION" \
    "development.env:$RUNTIME_HOME/config/development.env" \
    "current release:$RUNTIME_HOME/releases/current"; do
    path="${item#*:}"
    if [ -e "$path" ]; then
      ok "${item%%:*} present ($path)"
    else
      warn_line "${item%%:*} not initialized ($path)"
    fi
  done
}

export_runtime_env() {
  export AGENTRELAYDOCK_RUNTIME_HOME="$RUNTIME_HOME"
  export DOCK_RUNTIME_HOME="$RUNTIME_HOME"
  export GOTOOLCHAIN="local"
  export GOPATH="$RUNTIME_HOME/go"
  export GOMODCACHE="$RUNTIME_HOME/go/pkg/mod"
  export GOCACHE="$RUNTIME_HOME/cache/go-build"
  export MULTICA_DEV_HOME="$RUNTIME_HOME/dev"
  export MULTICA_DEV_PROFILES_HOME="$RUNTIME_HOME/profiles"
  export MULTICA_DEV_WORKSPACES_PARENT="$RUNTIME_HOME/workspaces"
  export MULTICA_DEV_TMPDIR="$RUNTIME_HOME/tmp"
  export MULTICA_DEV_WORKSPACE_NAME="${MULTICA_DEV_WORKSPACE_NAME:-AgentRelayDock}"
  export MULTICA_DEV_WORKSPACE_SLUG="${MULTICA_DEV_WORKSPACE_SLUG:-agentrelaydock}"
  export ENV_FILE="$RUNTIME_HOME/config/development.env"
  export DOCK_STABLE_ENV="$ENV_FILE"
  no_proxy="$(add_noproxy "${no_proxy:-}")"
  NO_PROXY="$(add_noproxy "${NO_PROXY:-}")"
  export no_proxy NO_PROXY
}

ensure_dirs() {
  mkdir -p \
    "$RUNTIME_HOME" \
    "$RUNTIME_HOME/config" \
    "$RUNTIME_HOME/profiles" \
    "$RUNTIME_HOME/postgres" \
    "$RUNTIME_HOME/data/uploads" \
    "$RUNTIME_HOME/logs" \
    "$RUNTIME_HOME/cache/go-build" \
    "$RUNTIME_HOME/go/pkg/mod" \
    "$RUNTIME_HOME/dev" \
    "$RUNTIME_HOME/releases" \
    "$RUNTIME_HOME/backups" \
    "$RUNTIME_HOME/workspaces" \
    "$RUNTIME_HOME/tmp"
  chmod 700 "$RUNTIME_HOME/config" "$RUNTIME_HOME/profiles" "$RUNTIME_HOME/postgres"
}

write_activate_sh() {
  local target="$RUNTIME_HOME/activate.sh" home_expr extra_path=""
  if [ -e "$target" ]; then
    ok "activate.sh already exists; keeping it untouched"
    return 0
  fi
  if [ "$RUNTIME_HOME" = "$HOME/.local/share/agentrelaydock" ]; then
    home_expr='"$HOME/.local/share/agentrelaydock"'
  else
    home_expr="$(shell_quote_single "$RUNTIME_HOME")"
  fi
  if [ "$OS_NAME" = "macos" ]; then
    extra_path="/opt/homebrew/bin:/opt/homebrew/sbin"
    if [ -n "$PG_BIN_DIR" ]; then
      extra_path="$PG_BIN_DIR:$extra_path"
    fi
  elif [ "$OS_NAME" = "linux" ]; then
    extra_path="/usr/local/go/bin"
    if [ -n "$PG_BIN_DIR" ]; then
      extra_path="$PG_BIN_DIR:$extra_path"
    fi
  elif [ -n "$PG_BIN_DIR" ]; then
    extra_path="$PG_BIN_DIR"
  fi
  if [ -n "$extra_path" ]; then
    extra_path=":$extra_path"
  fi

  cat > "$target" <<EOF
# AgentRelayDock local runtime activation script (compatible with both bash and zsh)
export AGENTRELAYDOCK_RUNTIME_HOME=${home_expr}
export DOCK_RUNTIME_HOME="\$AGENTRELAYDOCK_RUNTIME_HOME"
export PATH="\$AGENTRELAYDOCK_RUNTIME_HOME/tools/go/bin${extra_path}:\$PATH"
export GOTOOLCHAIN="local"
export GOPATH="\$AGENTRELAYDOCK_RUNTIME_HOME/go"
export GOMODCACHE="\$AGENTRELAYDOCK_RUNTIME_HOME/go/pkg/mod"
export GOCACHE="\$AGENTRELAYDOCK_RUNTIME_HOME/cache/go-build"
export MULTICA_DEV_HOME="\$AGENTRELAYDOCK_RUNTIME_HOME/dev"
export MULTICA_DEV_PROFILES_HOME="\$AGENTRELAYDOCK_RUNTIME_HOME/profiles"
export MULTICA_DEV_WORKSPACES_PARENT="\$AGENTRELAYDOCK_RUNTIME_HOME/workspaces"
export MULTICA_DEV_TMPDIR="\$AGENTRELAYDOCK_RUNTIME_HOME/tmp"
export MULTICA_DEV_WORKSPACE_NAME="AgentRelayDock"
export MULTICA_DEV_WORKSPACE_SLUG="agentrelaydock"
export ENV_FILE="\$AGENTRELAYDOCK_RUNTIME_HOME/config/development.env"
export DOCK_STABLE_ENV="\$ENV_FILE"
_dock_add_noproxy() {
  _cur="\$1"
  for _h in localhost 127.0.0.1 ::1; do
    case ",\$_cur," in
      *,"\$_h",*) ;;
      *) _cur="\${_cur:+\$_cur,}\$_h" ;;
    esac
  done
  printf '%s' "\$_cur"
}
export no_proxy="\$(_dock_add_noproxy "\${no_proxy:-}")"
export NO_PROXY="\$(_dock_add_noproxy "\${NO_PROXY:-}")"
unset -f _dock_add_noproxy
unset _cur _h
EOF
  ok "wrote $target"
}

write_postgres_ctl() {
  local target="$RUNTIME_HOME/postgres-ctl.sh" home_quoted
  if [ -e "$target" ]; then
    ok "postgres-ctl.sh already exists; keeping it untouched"
    return 0
  fi
  home_quoted="$(shell_quote_single "$RUNTIME_HOME")"
  cat > "$target" <<EOF
#!/usr/bin/env bash
set -euo pipefail
RUNTIME_HOME="\${DOCK_RUNTIME_HOME:-\${AGENTRELAYDOCK_RUNTIME_HOME:-${home_quoted}}}"
PGDATA="\$RUNTIME_HOME/postgres/data"
PGLOG="\$RUNTIME_HOME/logs/postgres.log"
PGPORT="\${DOCK_POSTGRES_PORT:-${POSTGRES_PORT}}"
PGUSER="\${DOCK_POSTGRES_USER:-multica}"

_add_pg_path() {
  if command -v pg_ctl >/dev/null 2>&1; then
    return 0
  fi
  for _dir in \
    /opt/homebrew/opt/postgresql@17/bin \
    /usr/local/opt/postgresql@17/bin \
    /usr/lib/postgresql/17/bin \
    /usr/pgsql-17/bin; do
    if [ -x "\$_dir/pg_ctl" ]; then
      export PATH="\$_dir:\$PATH"
      return 0
    fi
  done
}
_add_pg_path

case "\${1:-status}" in
  init)
    if [ -f "\$PGDATA/PG_VERSION" ]; then
      echo "PostgreSQL already initialized."
      exit 0
    fi
    (umask 077; mkdir -p "\$RUNTIME_HOME/postgres" "\$PGDATA")
    mkdir -p "\$RUNTIME_HOME/logs"
    _sock_dir="\$RUNTIME_HOME/postgres"
    # Keep "<socket_dir>/.s.PGSQL.<port>" within macOS/Linux sun_path limits (104/108 bytes),
    # while avoiding /var/run/postgresql (often not writable by non-root on Debian/Ubuntu).
    if [ "\${#_sock_dir}" -gt 80 ]; then
      _sock_dir="/tmp"
    fi
    _sock_dir_sql="\$(printf '%s' "\$_sock_dir" | sed "s/'/''/g")"
    initdb -D "\$PGDATA" -U "\$PGUSER" --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 >/dev/null
    {
      printf "\nlisten_addresses = '127.0.0.1'\n"
      printf 'port = %s\n' "\$PGPORT"
      printf "unix_socket_directories = '%s'\n" "\$_sock_dir_sql"
    } >> "\$PGDATA/postgresql.conf"
    echo "PostgreSQL initialized at \$PGDATA (port \$PGPORT, socket \$_sock_dir)."
    ;;
  start)
    mkdir -p "\$RUNTIME_HOME/logs"
    if pg_ctl -D "\$PGDATA" status >/dev/null 2>&1; then
      echo "PostgreSQL already running."
    else
      pg_ctl -D "\$PGDATA" -l "\$PGLOG" -w start
    fi
    ;;
  stop)
    if pg_ctl -D "\$PGDATA" status >/dev/null 2>&1; then
      pg_ctl -D "\$PGDATA" -m fast -w stop
    else
      echo "PostgreSQL already stopped."
    fi
    ;;
  status)
    pg_ctl -D "\$PGDATA" status
    ;;
  *)
    echo "Usage: \$0 {init|start|stop|status}" >&2
    exit 2
    ;;
esac
EOF
  chmod +x "$target"
  ok "wrote $target"
}

write_development_env() {
  local target="$RUNTIME_HOME/config/development.env" jwt pgpass
  if [ -e "$target" ]; then
    ok "config/development.env already exists; keeping credentials untouched"
    return 0
  fi
  jwt="$(random_hex 32)"
  pgpass="$(random_hex 24)"
  (
    umask 077
    cat > "$target" <<EOF
APP_ENV=development
POSTGRES_DB=multica
POSTGRES_USER=multica
POSTGRES_PASSWORD=${pgpass}
POSTGRES_PORT=${POSTGRES_PORT}
DATABASE_URL=postgres://multica:${pgpass}@127.0.0.1:${POSTGRES_PORT}/multica?sslmode=disable
PORT=${BACKEND_PORT}
FRONTEND_PORT=${FRONTEND_PORT}
FRONTEND_ORIGIN=http://localhost:${FRONTEND_PORT}
MULTICA_APP_URL=http://localhost:${FRONTEND_PORT}
MULTICA_PUBLIC_URL=http://localhost:${BACKEND_PORT}
NEXT_PUBLIC_API_URL=http://localhost:${BACKEND_PORT}
NEXT_PUBLIC_WS_URL=ws://localhost:${BACKEND_PORT}/ws
MULTICA_SERVER_URL=ws://localhost:${BACKEND_PORT}/ws
JWT_SECRET=${jwt}
LOCAL_UPLOAD_DIR=\${AGENTRELAYDOCK_RUNTIME_HOME}/data/uploads
LOCAL_UPLOAD_BASE_URL=http://localhost:\${PORT}
EOF
  )
  chmod 600 "$target"
  ok "created $target (mode 600)"
}

env_value() {
  local file=$1 key=$2
  sed -n "s/^${key}=//p" "$file" | head -1
}

sql_escape_literal() {
  printf '%s' "$1" | sed "s/'/''/g"
}

sql_escape_ident() {
  printf '%s' "$1" | sed 's/"/""/g'
}

redact_secret() {
  DOCK_REDACT_TEXT="$1" DOCK_REDACT_SECRET="${2:-}" DOCK_REDACT_SECRET_ALT="${3:-}" node -e '
    let out = process.env.DOCK_REDACT_TEXT || "";
    for (const secret of [process.env.DOCK_REDACT_SECRET, process.env.DOCK_REDACT_SECRET_ALT]) {
      if (secret) out = out.split(secret).join("[redacted]");
    }
    process.stdout.write(out);
  '
}

pg_socket_dir_from_conf() {
  local conf="$RUNTIME_HOME/postgres/data/postgresql.conf" dir=""
  if [ -f "$conf" ]; then
    dir="$(DOCK_PG_CONF="$conf" node <<'NODE'
const fs = require("node:fs");
const lines = fs.readFileSync(process.env.DOCK_PG_CONF, "utf8").split(/\r?\n/);
let found = "";
for (const line of lines) {
  const m = /^\s*unix_socket_directories\s*=\s*'((?:[^']|'')*)'/.exec(line);
  if (m) found = m[1].replaceAll("''", "'");
}
process.stdout.write(found);
NODE
)"
  fi
  if [ -n "$dir" ]; then
    printf '%s' "$dir"
  elif [ "${#RUNTIME_HOME}" -le 71 ]; then
    printf '%s/postgres' "$RUNTIME_HOME"
  else
    printf '/tmp'
  fi
}

init_fresh_postgres_db() {
  local env_file="$RUNTIME_HOME/config/development.env" pg_user pg_db pg_port pg_pass sock_dir
  local pg_user_ident pg_db_ident pg_db_lit pg_pass_lit exists err_file safe_err
  pg_user="$(env_value "$env_file" POSTGRES_USER)"
  pg_db="$(env_value "$env_file" POSTGRES_DB)"
  pg_port="$(env_value "$env_file" POSTGRES_PORT)"
  pg_pass="$(env_value "$env_file" POSTGRES_PASSWORD)"
  [ -n "$pg_user" ] || pg_user="multica"
  [ -n "$pg_db" ] || pg_db="multica"
  [ -n "$pg_port" ] || pg_port="$POSTGRES_PORT"

  sock_dir="$(pg_socket_dir_from_conf)"
  pg_user_ident="$(sql_escape_ident "$pg_user")"
  pg_db_ident="$(sql_escape_ident "$pg_db")"
  pg_db_lit="$(sql_escape_literal "$pg_db")"
  pg_pass_lit="$(sql_escape_literal "$pg_pass")"

  err_file="$(mktemp "$RUNTIME_HOME/tmp/dock-install-pg.XXXXXX")"
  if [ -n "$pg_pass" ]; then
    # Connect over the configured writable Unix socket (auth-local=trust) so the
    # password travels via stdin without prompting or appearing in process argv.
    if ! printf "SET standard_conforming_strings = on;\nALTER USER \"%s\" WITH PASSWORD '%s';\n" \
      "$pg_user_ident" "$pg_pass_lit" \
      | psql -h "$sock_dir" -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 >/dev/null 2>"$err_file"; then
      safe_err="$(redact_secret "$(cat "$err_file" 2>/dev/null || true)" "$pg_pass" "$pg_pass_lit")"
      rm -f "$err_file"
      [ -z "$safe_err" ] || printf '%s\n' "$safe_err" >&2
      die "failed to set password for PostgreSQL role '$pg_user' via socket $sock_dir (port $pg_port)"
    fi
  fi

  if ! exists="$(PGPASSWORD="$pg_pass" psql -h 127.0.0.1 -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -Atqc "SELECT 1 FROM pg_database WHERE datname = '$pg_db_lit'" 2>"$err_file")"; then
    safe_err="$(redact_secret "$(cat "$err_file" 2>/dev/null || true)" "$pg_pass" "$pg_pass_lit")"
    rm -f "$err_file"
    [ -z "$safe_err" ] || printf '%s\n' "$safe_err" >&2
    die "failed to check existence of PostgreSQL database '$pg_db' on 127.0.0.1:$pg_port"
  fi
  if [ "$exists" != "1" ]; then
    if ! PGPASSWORD="$pg_pass" psql -h 127.0.0.1 -p "$pg_port" -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$pg_db_ident\"" >/dev/null 2>"$err_file"; then
      safe_err="$(redact_secret "$(cat "$err_file" 2>/dev/null || true)" "$pg_pass" "$pg_pass_lit")"
      rm -f "$err_file"
      [ -z "$safe_err" ] || printf '%s\n' "$safe_err" >&2
      die "failed to create PostgreSQL database '$pg_db' on 127.0.0.1:$pg_port"
    fi
    ok "created database $pg_db"
  fi
  rm -f "$err_file"
}

stable_env_registered() {
  local envs_dir="$RUNTIME_HOME/dev/envs" manifest env_path dir_path want
  [ -d "$envs_dir" ] || return 1
  want="$(node -e 'const fs=require("node:fs"),p=require("node:path");try{console.log(fs.realpathSync(process.argv[1]))}catch{console.log(p.resolve(process.argv[1]))}' "$RUNTIME_HOME/config/development.env")"
  for manifest in "$envs_dir"/*/manifest.env; do
    [ -f "$manifest" ] || continue
    env_path="$(sed -n 's/^ENV_FILE=//p' "$manifest" | head -1)"
    env_path="$(printf '%s' "$env_path" | sed "s/\\\\\(.\)/\1/g; s/^'//; s/'$//")"
    [ -n "$env_path" ] || continue
    case "$env_path" in
      /*) ;;
      *)
        dir_path="$(sed -n 's/^DIR=//p' "$manifest" | head -1)"
        dir_path="$(printf '%s' "$dir_path" | sed "s/\\\\\(.\)/\1/g; s/^'//; s/'$//")"
        env_path="${dir_path:+$dir_path/}$env_path"
        ;;
    esac
    local resolved
    resolved="$(node -e 'const fs=require("node:fs"),p=require("node:path");try{console.log(fs.realpathSync(process.argv[1]))}catch{console.log(p.resolve(process.argv[1]))}' "$env_path")"
    if [ "$resolved" = "$want" ]; then
      return 0
    fi
  done
  return 1
}

profile_has_token() {
  local profiles_dir="$RUNTIME_HOME/profiles" cfg
  [ -d "$profiles_dir" ] || return 1
  for cfg in "$profiles_dir"/*/config.json; do
    [ -f "$cfg" ] || continue
    if node -e 'const fs=require("node:fs");try{const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(typeof c.token==="string"&&c.token.trim()?0:1)}catch{process.exit(1)}' "$cfg" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# --------------------------------------------------------------------- main ---

if [ "$CHECK_ONLY" = 1 ]; then
  tc_ok=0
  check_toolchain || tc_ok=1
  check_runtime_state
  exit "$tc_ok"
fi

check_toolchain || die "install the missing toolchain dependencies and re-run dock-install.sh"

step "Preparing runtime home: $RUNTIME_HOME"
ensure_dirs
export_runtime_env
write_activate_sh
write_postgres_ctl
write_development_env

step "Initializing and starting isolated PostgreSQL"
fresh_pg=0
if [ ! -f "$RUNTIME_HOME/postgres/data/PG_VERSION" ]; then
  fresh_pg=1
  "$RUNTIME_HOME/postgres-ctl.sh" init
fi
"$RUNTIME_HOME/postgres-ctl.sh" start
if [ "$fresh_pg" = 1 ]; then
  init_fresh_postgres_db
fi

if [ "$SKIP_INSTALL" = 1 ]; then
  step "Skipping dependency install (--skip-install)"
else
  step "Installing dependencies"
  (cd "$REPO_ROOT" && pnpm install --frozen-lockfile)
fi

step "Ensuring stable environment"
if stable_env_registered; then
  ok "stable environment already registered"
else
  (cd "$REPO_ROOT" && make up)
fi

step "Ensuring current release"
smoke_gate_override=""
if [ -z "${DOCK_SMOKE_GATE+x}" ] && ! profile_has_token; then
  warn_line "no authenticated profile yet; deferring business smoke gate (DOCK_SMOKE_GATE=off) until after sign-in"
  smoke_gate_override="off"
fi
if [ -e "$RUNTIME_HOME/releases/current" ]; then
  ok "releases/current already exists; starting current release"
  if [ -n "$smoke_gate_override" ]; then
    (cd "$REPO_ROOT" && DOCK_SMOKE_GATE="$smoke_gate_override" bash scripts/dock-engine.sh release start)
  else
    (cd "$REPO_ROOT" && bash scripts/dock-engine.sh release start)
  fi
else
  build_out="$(mktemp "$RUNTIME_HOME/tmp/dock-install-build.XXXXXX")"
  trap 'rm -f "$build_out"' EXIT
  (cd "$REPO_ROOT" && make dock-build) | tee "$build_out"
  release_id="$(basename "$(tail -1 "$build_out")")"
  [ -n "$release_id" ] || die "make dock-build did not report a release id"
  rm -f "$build_out"
  trap - EXIT
  if [ -n "$smoke_gate_override" ]; then
    (cd "$REPO_ROOT" && DOCK_SMOKE_GATE="$smoke_gate_override" make dock-promote ARGS="$release_id")
  else
    (cd "$REPO_ROOT" && make dock-promote ARGS="$release_id")
  fi
fi

step "Bootstrapping project '$PROJECT_TITLE'"
if profile_has_token; then
  (cd "$REPO_ROOT" && node scripts/dock-bridge.mjs bootstrap --project "$PROJECT_TITLE" --repo "$REPO_DIR")
else
  warn_line "no authenticated profile found under $RUNTIME_HOME/profiles; sign in once, then run:"
  info "node scripts/dock-bridge.mjs bootstrap --project \"$PROJECT_TITLE\" --repo \"$REPO_DIR\""
fi

printf '\n✓ AgentRelayDock runtime ready at %s\n' "$RUNTIME_HOME"
info "Next: source \"$RUNTIME_HOME/activate.sh\""

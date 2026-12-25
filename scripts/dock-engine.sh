#!/usr/bin/env bash
# Release slots, atomic engine upgrades and candidate-worktree sandboxes for
# AgentRelayDock self-development.
#
#   dock-engine.sh release build    [--source DIR]
#   dock-engine.sh release promote  [RELEASE] [--drain-timeout SEC] [--force]
#   dock-engine.sh release rollback [--restore-db BACKUP]
#   dock-engine.sh release start
#   dock-engine.sh release stop
#   dock-engine.sh release status   [--json]
#   dock-engine.sh sandbox create|up|down|status|test|destroy|merge SLUG ...
#   dock-engine.sh selfdev ship SLUG [SLUG...] [--yes] [--cleanup] [--no-promote] [--drain-timeout SEC]
#
# Why this exists next to dev-env.sh: dev-env.sh runs an environment from its
# checkout, so editing the checkout changes what "stable" means and a web build
# there overwrites the .next the running web serves. A release is a finished,
# self-contained copy of one commit; promote swaps what the stable environment
# runs in one step and can swap it back. A sandbox is the opposite half: a
# worktree with its own ports, database and dependencies in which a candidate
# change is exercised before it can reach stable.
set -euo pipefail

ENGINE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DOCK_RUNTIME_HOME="${DOCK_RUNTIME_HOME:-${AGENTRELAYDOCK_RUNTIME_HOME:-$HOME/.local/share/agentrelaydock}}"

# Env files reference ${AGENTRELAYDOCK_RUNTIME_HOME} (upload dir, caches); a shell
# that never sourced activate.sh would expand it to an empty string.
export AGENTRELAYDOCK_RUNTIME_HOME="$DOCK_RUNTIME_HOME"

# The engine acts only on the registry under its own runtime home, whatever the
# calling shell exported: a shell that sourced another runtime's activate script
# must not make a test, or a second install, manage that runtime's environments.
export MULTICA_DEV_HOME="${DOCK_DEV_HOME:-$DOCK_RUNTIME_HOME/dev}"
export MULTICA_DEV_PROFILES_HOME="${DOCK_PROFILES_HOME:-$DOCK_RUNTIME_HOME/profiles}"
export MULTICA_DEV_WORKSPACES_PARENT="${DOCK_WORKSPACES_PARENT:-$DOCK_RUNTIME_HOME/workspaces}"
export MULTICA_DEV_TMPDIR="${DOCK_TMPDIR:-$DOCK_RUNTIME_HOME/tmp}"
# Every call below names its env file explicitly; an inherited one belongs to
# whichever environment the caller's shell was activated for.
unset ENV_FILE DESKTOP_ENV_FILE

# A shell with http_proxy set sends even 127.0.0.1 traffic through that proxy,
# where the answer is a 502 from the proxy rather than the local listener; every
# health gate would then fail on a stack that is actually healthy. The engine and
# the dev-env.sh it sources make loopback probes only, so loopback must bypass it.
for _proxy_var in no_proxy NO_PROXY; do
  _proxy_current="${!_proxy_var:-}"
  for _proxy_host in localhost 127.0.0.1 ::1; do
    case ",$_proxy_current," in
      *,"$_proxy_host",*) ;;
      *) _proxy_current="${_proxy_current:+$_proxy_current,}$_proxy_host" ;;
    esac
  done
  export "$_proxy_var=$_proxy_current"
done
unset _proxy_var _proxy_current _proxy_host

# shellcheck source=scripts/dev-env.sh
. "$ENGINE_ROOT/scripts/dev-env.sh"

RELEASES_DIR="$DOCK_RUNTIME_HOME/releases"
BACKUPS_DIR="$DOCK_RUNTIME_HOME/backups"
SELFDEV_DIR="$DOCK_RUNTIME_HOME/selfdev"
ENGINE_LOG_DIR="$DOCK_RUNTIME_HOME/logs/dock-engine"
POLL_INTERVAL="${DOCK_POLL_INTERVAL:-2}"
GATE_TIMEOUT="${DOCK_GATE_TIMEOUT:-120}"
MAIN_BRANCH="${DOCK_MAIN_BRANCH:-main}"
SANDBOX_REPO="${DOCK_SANDBOX_REPO:-$ENGINE_ROOT}"
SANDBOX_TTL_HOURS="${DOCK_SANDBOX_TTL_HOURS:-72}"

# ------------------------------------------------------------------ helpers ---

need_tool() { command -v "$1" >/dev/null 2>&1 || die "Missing required tool: $1"; }

valid_release_id() {
  case "$1" in ""|*[!A-Za-z0-9._-]*|.*|-*) return 1 ;; *) return 0 ;; esac
}

valid_slug() {
  case "$1" in ""|*[!a-z0-9-]*|-*) return 1 ;; *) [ "${#1}" -le 40 ] ;; esac
}

# Repointing needs rename(2) over the old link; `ln -sfn` unlinks first and
# leaves a window in which the link does not exist.
atomic_link() {
  local target=$1 link=$2 tmp="$2.tmp.$$"
  rm -f "$tmp"
  ln -s "$target" "$tmp"
  if ! mv -fT "$tmp" "$link" 2>/dev/null; then
    rm -f "$tmp"
    ln -sfn "$target" "$link"
  fi
}

link_id() {
  local target
  target="$(readlink "$RELEASES_DIR/$1" 2>/dev/null)" || return 0
  basename "$target"
}

# Resolve symlinks on both GNU and BSD systems; macOS readlink -f rejects
# missing paths and older macOS lacks -f altogether.
resolve_abs_path() {
  local path=$1
  [ -n "$path" ] || return 1
  if readlink -f "$path" 2>/dev/null; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    try { process.stdout.write(fs.realpathSync(process.argv[1])); }
    catch { process.exit(1); }
  ' "$path" 2>/dev/null
}

process_ps_command() {
  ps ww -p "$1" -o command= 2>/dev/null || true
}

process_ps_eww() {
  ps eww -p "$1" -o command= 2>/dev/null || true
}

process_lsof_paths() {
  lsof -a -p "$1" -d cwd,txt -Fn 2>/dev/null || true
}

# Extract NUL-delimited KEY=VALUE entries from `ps eww -o command=`.
# Require an exact `ps ww` argv prefix match (fail closed otherwise) so
# arguments containing `KEY=val` cannot impersonate environment variables when
# `ps ww` fails or races with `ps eww`.
parse_ps_eww_env() {
  node -e '
    const eww = (process.argv[1] || "").replace(/\r?\n$/, "");
    const cmd = (process.argv[2] || "").replace(/\r?\n$/, "");
    if (!eww || !cmd || !eww.startsWith(cmd + " ")) process.exit(0);
    const envPart = eww.slice(cmd.length + 1);
    const re = /(?:^| )([A-Za-z_][A-Za-z0-9_]*)=/g;
    const matches = [];
    let m;
    while ((m = re.exec(envPart)) !== null) {
      const start = m.index;
      const valStart = m.index + m[0].length;
      matches.push({ key: m[1], start, valStart });
    }
    for (let i = 0; i < matches.length; i++) {
      const end = i + 1 < matches.length ? matches[i + 1].start : envPart.length;
      const value = envPart.slice(matches[i].valStart, end);
      process.stdout.write(matches[i].key + "=" + value + "\0");
    }
  ' "$1" "${2:-}" 2>/dev/null || true
}

is_daemon_carry_env() {
  case "$1" in
    MULTICA_*_PATH=*|MULTICA_*_ARGS=*|MULTICA_*_MODEL=*|MULTICA_*_ENDPOINT=*|MULTICA_ALLOW_PROCESS_DUMP=*|CODEX_HOME=*|XDCODE_HOME=*)
      return 0 ;;
  esac
  return 1
}

# Whether pid runs a file from release directory release. The launch stamps
# DOCK_RELEASE_DIR into the process environment: a wrapper script, or a launcher
# that execs node, leaves /proc/pid/exe pointing at the interpreter, so the
# environment is the one signal that survives every way a release can start.
# exe and argv are checked too, as absolute paths, so a symlinked runtime home
# cannot be mistaken for drift.
process_belongs_to_release() {
  local pid=$1 release=$2 proc_root="${DOCK_PROC_ROOT:-/proc}" arg want
  [ -n "$pid" ] || return 0
  if [ -r "$proc_root/$pid/environ" ]; then
    # The stamped value is compared after resolution: a run through a symlinked
    # runtime home stamps the path it was given, not the resolved one.
    while IFS= read -r -d '' arg; do
      case "$arg" in
        DOCK_RELEASE_DIR=*) [ "$(readlink -f "${arg#DOCK_RELEASE_DIR=}")" = "$release" ] && return 0 ;;
      esac
    done < "$proc_root/$pid/environ" 2>/dev/null || true
    for want in "$release"; do
      [ "$(readlink -f "$proc_root/$pid/exe" 2>/dev/null)" = "$want/bin/server" ] && return 0
      case "$(readlink -f "$proc_root/$pid/cwd" 2>/dev/null)" in
        "$want/web"|"$want/web/"*) return 0 ;;
      esac
    done
    while IFS= read -r -d '' arg; do
      case "$arg" in
        /*) [ "$(readlink -f "$arg" 2>/dev/null)" = "$release/bin/server" ] && return 0 ;;
      esac
    done < "$proc_root/$pid/cmdline" 2>/dev/null || true
    return 1
  fi
  # Keep the existing skip when /proc/$pid exists with an unreadable environ
  # (e.g. another user's process) or when pid has already exited.
  [ ! -d "$proc_root/$pid" ] && kill -0 "$pid" 2>/dev/null || return 0
  local resolved_release cmd_out eww_out lsof_out fd line path
  resolved_release="$(resolve_abs_path "$release" || printf '%s' "$release")"
  cmd_out="$(process_ps_command "$pid")"
  eww_out="$(process_ps_eww "$pid")"
  lsof_out="$(process_lsof_paths "$pid")"
  [ -n "$cmd_out$eww_out$lsof_out" ] || return 0
  if [ -n "$eww_out" ]; then
    while IFS= read -r -d '' arg; do
      case "$arg" in
        DOCK_RELEASE_DIR=*)
          [ "$(resolve_abs_path "${arg#DOCK_RELEASE_DIR=}" || true)" = "$resolved_release" ] && return 0 ;;
      esac
    done < <(parse_ps_eww_env "$eww_out" "$cmd_out")
  fi
  if [ -n "$lsof_out" ]; then
    fd=""
    while IFS= read -r line; do
      case "$line" in
        f*) fd="${line#f}" ;;
        n*)
          path="${line#n}"
          case "$fd" in
            txt) [ "$(resolve_abs_path "$path" || true)" = "$resolved_release/bin/server" ] && return 0 ;;
            cwd)
              case "$(resolve_abs_path "$path" || true)" in
                "$resolved_release/web"|"$resolved_release/web/"*) return 0 ;;
              esac
              ;;
          esac
          ;;
      esac
    done <<< "$lsof_out"
  fi
  if [ -n "$cmd_out" ]; then
    case "$cmd_out" in
      "$resolved_release/bin/server"|"$resolved_release/bin/server "*) return 0 ;;
    esac
    local -a cmd_args=()
    read -r -a cmd_args <<< "$cmd_out" || true
    if [ "${#cmd_args[@]}" -gt 0 ]; then
      for arg in "${cmd_args[@]}"; do
        case "$arg" in
          /*) [ "$(resolve_abs_path "$arg" || true)" = "$resolved_release/bin/server" ] && return 0 ;;
        esac
      done
    fi
  fi
  return 1
}

release_field() { json_field "$(cat "$1/manifest.json")" "$2"; }

release_problem() {
  local dir=$1 file
  for file in manifest.json bin/server bin/multica bin/migrate web/apps/web/server.js scripts/local-env.sh; do
    [ -f "$dir/$file" ] || { printf 'missing %s' "$file"; return 0; }
  done
  for file in bin/server bin/multica bin/migrate; do
    [ -x "$dir/$file" ] || { printf '%s is not executable' "$file"; return 0; }
  done
  ls "$dir"/migrations/*.up.sql >/dev/null 2>&1 || printf 'no migrations/*.up.sql'
  return 0
}

resolve_release_dir() {
  local ref=$1 dir parent
  case "$ref" in
    /*) dir="$ref" ;;
    current|previous) dir="$RELEASES_DIR/$ref" ;;
    *) valid_release_id "$ref" || die "Invalid release id '$ref'."; dir="$RELEASES_DIR/$ref" ;;
  esac
  [ -d "$dir" ] || die "Release '$ref' was not found ($dir)."
  dir="$(cd "$dir" && pwd -P)"
  parent="$(cd "$RELEASES_DIR" && pwd -P)"
  [ "$(dirname "$dir")" = "$parent" ] || die "Release $dir is not inside $RELEASES_DIR."
  printf '%s' "$dir"
}

latest_release_dir() {
  local dir newest=""
  for dir in "$RELEASES_DIR"/*/; do
    [ ! -L "${dir%/}" ] || continue
    [ -f "${dir}manifest.json" ] || continue
    newest="${dir%/}"
  done
  printf '%s' "$newest"
}

# Same-host mutual exclusion for promote and rollback: two of them interleaving
# stop/start/migrate steps would corrupt each other's rollback state.
ENGINE_LOCK="$RELEASES_DIR/.engine.lock"
engine_lock() {
  mkdir -p "$RELEASES_DIR"
  local holder
  while ! { mkdir "$ENGINE_LOCK" 2>/dev/null && (set -o noclobber; printf '%s\n' "$$" > "$ENGINE_LOCK/pid") 2>/dev/null; }; do
    holder="$(cat "$ENGINE_LOCK/pid" 2>/dev/null || true)"
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      rm -rf "$ENGINE_LOCK"
      continue
    fi
    die "Another release operation holds $ENGINE_LOCK${holder:+ (pid $holder)}."
  done
  trap engine_unlock EXIT
}

engine_unlock() {
  if [ "${KEEP_GATE_LOCK:-0}" != 1 ] && [ -n "${GATE_LOCK_FILE:-}" ]; then
    rm -f "$GATE_LOCK_FILE"
  fi
  rm -f "$ENGINE_LOCK/pid"
  rmdir "$ENGINE_LOCK" 2>/dev/null || true
}

# Builds nested JSON from "dotted.key value" argument pairs. A value of the
# form n:<number> or b:<bool> keeps its type; everything else is a string.
json_object() {
  node -e '
    const out = {};
    const args = process.argv.slice(1);
    for (let i = 0; i < args.length; i += 2) {
      let value = args[i + 1];
      if (value === "null") value = null;
      else if (value.startsWith("n:")) value = Number(value.slice(2));
      else if (value.startsWith("b:")) value = value.slice(2) === "true";
      const path = args[i].split(".");
      let node = out;
      for (const key of path.slice(0, -1)) node = node[key] ??= {};
      node[path[path.length - 1]] = value;
    }
    process.stdout.write(JSON.stringify(out) + "\n");
  ' "$@"
}

# ------------------------------------------------------------ stable context ---

STABLE_NAME="" STABLE_DIR="" STABLE_ENV=""
DAEMON_ENV_FILE="${DOCK_DAEMON_ENV_FILE:-$DOCK_RUNTIME_HOME/config/daemon.env}"

# Prints the registered environment that is "stable": the one that owns
# DOCK_STABLE_ENV, or the one registered for DOCK_STABLE_DIR.
stable_find() {
  local want name dir owned
  if [ -n "${DOCK_STABLE_DIR:-}" ]; then
    env_name_for_dir "$DOCK_STABLE_DIR" || true
    return 0
  fi
  want="$(normalize_file_path "${DOCK_STABLE_ENV:-$DOCK_RUNTIME_HOME/config/development.env}")"
  while read -r name; do
    [ -n "$name" ] || continue
    dir="$(manifest_field "$name" DIR)"
    owned="$(manifest_field "$name" ENV_FILE)"
    [ -n "$owned" ] || continue
    case "$owned" in /*) ;; *) owned="$dir/$owned" ;; esac
    if [ "$(normalize_file_path "$owned")" = "$want" ]; then
      printf '%s' "$name"
      return 0
    fi
  done <<EOF
$(list_env_names)
EOF
  return 0
}

# Loads the stable environment's registry record into dev-env.sh's globals
# (NAME, DIR, BACKEND_PORT, DATABASE_URL, STATE_DIR, ...). Everything the engine
# starts or stops is addressed through that record, never through a path guess.
stable_load() {
  local name
  name="$(stable_find)"
  [ -n "$name" ] \
    || die "No registered environment owns the stable env file (${DOCK_STABLE_ENV:-$DOCK_RUNTIME_HOME/config/development.env}). Run 'make up' in the stable checkout once, or set DOCK_STABLE_DIR / DOCK_STABLE_ENV."
  load_manifest "$name"
  NAME="$name"
  bind_paths
  STABLE_NAME="$name"
  STABLE_DIR="$DIR"
  case "$ENV_FILE" in /*) STABLE_ENV="$ENV_FILE" ;; *) STABLE_ENV="$DIR/$ENV_FILE" ;; esac
  [ -f "$STABLE_ENV" ] || die "The stable env file $STABLE_ENV does not exist."
  if [ -n "${DOCK_STABLE_ENV:-}" ] \
    && [ "$(normalize_file_path "$DOCK_STABLE_ENV")" != "$(normalize_file_path "$STABLE_ENV")" ]; then
    die "DOCK_STABLE_ENV=$DOCK_STABLE_ENV is not the env file environment $name records ($STABLE_ENV)."
  fi
  # Status and stop queries run through the binary of the running release, so a
  # daemon is never asked about itself through a binary of another version.
  if [ -x "$RELEASES_DIR/current/bin/multica" ]; then
    MULTICA_BIN="$RELEASES_DIR/current/bin/multica"
  fi
  return 0
}

# ----------------------------------------------------------------- database ---

# The connection goes through PG* variables, not the URL, so the password never
# appears in a process listing.
pg_conn_env() {
  node -e '
    const url = new URL(process.argv[1]);
    const out = {
      PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
      PGPORT: url.port || "5432",
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: process.argv[2] || decodeURIComponent(url.pathname.replace(/^\//, "")),
    };
    const ssl = url.searchParams.get("sslmode");
    if (ssl) out.PGSSLMODE = ssl;
    process.stdout.write(Object.entries(out).map(([key, value]) => key + "=" + value).join("\0") + "\0");
  ' "$1" "${2:-}" 2>/dev/null
}

# pg_with URL DBNAME-OR-EMPTY command... runs the command against that server.
pg_with() {
  local url=$1 db=$2 kv args=()
  shift 2
  while IFS= read -r -d '' kv; do args+=("$kv"); done < <(pg_conn_env "$url" "$db")
  # Without a parsed target libpq would fall back to a local socket and the
  # current user's default database.
  [ "${#args[@]}" -ge 4 ] || { warn "DATABASE_URL could not be parsed."; return 1; }
  env "${args[@]}" "$@"
}

db_versions() {
  pg_with "$DATABASE_URL" "" psql -v ON_ERROR_STOP=1 -qAt -c 'SELECT version FROM schema_migrations ORDER BY version'
}

# Writes the dump and the applied-migration list next to it; sets BACKUP_FILE.
backup_database() {
  local release_id=$1 stamp file
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  need_tool pg_dump
  need_tool psql
  (umask 077; mkdir -p "$BACKUPS_DIR")
  file="$BACKUPS_DIR/$stamp-$DB_NAME-pre-$release_id.dump"
  if ! (umask 077; pg_with "$DATABASE_URL" "" pg_dump --format=custom --no-owner --file "$file"); then
    rm -f "$file"
    return 1
  fi
  [ -s "$file" ] || { rm -f "$file"; return 1; }
  if command -v pg_restore >/dev/null 2>&1 && ! pg_with "$DATABASE_URL" "" pg_restore --list "$file" >/dev/null 2>&1; then
    # Pass the target server's PG* variables so Debian/Ubuntu pg_wrapper picks
    # the same PostgreSQL major version that ran pg_dump instead of the default cluster.
    warn "pg_restore cannot read $file."
    rm -f "$file"
    return 1
  fi
  (umask 077; db_versions > "$file.migrations") || { rm -f "$file" "$file.migrations"; return 1; }
  BACKUP_FILE="$file"
  return 0
}

# Restores into a fresh database and renames it into place, so a restore that
# fails half way leaves the current database untouched, and the contents being
# replaced are kept under an _aside_ name instead of being dropped.
restore_database() {
  local dump=$1 db=$DB_NAME stamp tmp aside
  case "$db" in ""|*[!A-Za-z0-9_]*) warn "Refusing to restore into database name '$db'."; return 1 ;; esac
  [ -s "$dump" ] || { warn "Backup $dump is missing or empty."; return 1; }
  stamp="$(now_epoch)"
  tmp="${db}_restore_${stamp}"
  aside="${db}_aside_${stamp}"
  pg_with "$DATABASE_URL" postgres psql -v ON_ERROR_STOP=1 -qAt -c "CREATE DATABASE \"$tmp\"" >/dev/null || return 1
  if ! pg_with "$DATABASE_URL" "$tmp" pg_restore --no-owner --exit-on-error --dbname "$tmp" "$dump"; then
    pg_with "$DATABASE_URL" postgres psql -qAt -c "DROP DATABASE IF EXISTS \"$tmp\"" >/dev/null || true
    return 1
  fi
  if ! pg_with "$DATABASE_URL" postgres psql -v ON_ERROR_STOP=1 -qAt -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db' AND pid <> pg_backend_pid(); ALTER DATABASE \"$db\" RENAME TO \"$aside\"; ALTER DATABASE \"$tmp\" RENAME TO \"$db\";" >/dev/null; then
    pg_with "$DATABASE_URL" postgres psql -qAt -c "DROP DATABASE IF EXISTS \"$tmp\"" >/dev/null || true
    return 1
  fi
  ok "restored $db from $dump; the replaced contents are kept as $aside"
  return 0
}

# ------------------------------------------------------------ release: build ---

cmd_release_build() {
  local source="" full short version built_at id final work out src log_dir ldflags mig_head
  while [ $# -gt 0 ]; do
    case "$1" in
      --source) source="${2:-}"; [ -n "$source" ] || die "--source needs a directory."; shift 2 ;;
      *) die "Unknown flag for release build: $1" ;;
    esac
  done
  need_tool git; need_tool go; need_tool node; need_tool pnpm; need_tool tar
  source="$(git -C "${source:-$ENGINE_ROOT}" rev-parse --show-toplevel 2>/dev/null)" \
    || die "${source:-$ENGINE_ROOT} is not a git checkout."
  [ -z "$(git -C "$source" status --porcelain)" ] \
    || die "The source checkout $source has uncommitted changes; a release is built from a commit."

  full="$(git -C "$source" rev-parse HEAD)"
  short="$(git -C "$source" rev-parse --short HEAD)"
  if [ -f "$source/scripts/build-version.sh" ]; then
    version="$(bash "$source/scripts/build-version.sh" "$source")"
  else
    version="$(bash "$ENGINE_ROOT/scripts/build-version.sh" "$source")"
  fi
  built_at="$(now_iso)"
  id="$(date -u +%Y%m%dT%H%M%SZ)-$short"
  final="$RELEASES_DIR/$id"
  [ ! -e "$final" ] || die "Release $id already exists."

  # Built beside the final location, so publishing is one rename, and a failed
  # build leaves nothing a promote could pick up.
  mkdir -p "$RELEASES_DIR"
  work="$RELEASES_DIR/.build-$id"
  log_dir="$ENGINE_LOG_DIR/build-$id"
  rm -rf "$work"
  mkdir -p "$work/src" "$work/out/bin" "$work/out/migrations" "$work/out/scripts" "$log_dir"
  src="$work/src"
  out="$work/out"

  step "Building release $id"
  # A build copy keeps this away from the source checkout, whose .next may be the
  # directory the running web is serving from.
  git -C "$source" archive --format=tar "$full" | tar -x -C "$src" \
    || { rm -rf "$work"; die "Could not export $short from $source."; }

  # The Go toolchain runs offline: a module missing from the local cache is a
  # build failure here, not a download from whatever the network offers.
  ldflags="-X main.version=$version -X main.commit=$short -X main.buildCommit=$full -X main.date=$built_at"
  local binary
  for binary in server multica migrate; do
    info "go build $binary"
    if ! (cd "$src/server" && GOFLAGS="${GOFLAGS:+$GOFLAGS }-buildvcs=false" GOPROXY="${DOCK_GOPROXY:-off}" \
      go build -trimpath -ldflags "$ldflags" -o "$out/bin/$binary" "./cmd/$binary") > "$log_dir/go-$binary.log" 2>&1; then
      tail -20 "$log_dir/go-$binary.log" | sed 's/^/    /' >&2
      rm -rf "$work"
      die "go build $binary failed. Log: $log_dir/go-$binary.log"
    fi
  done

  cp -R "$src/server/migrations/." "$out/migrations/"
  ls "$out"/migrations/*.up.sql >/dev/null 2>&1 || { rm -rf "$work"; die "$short has no server/migrations/*.up.sql."; }
  mig_head="$(basename "$(ls "$out"/migrations/*.up.sql | sort | tail -1)" .up.sql)"
  cp "$src/scripts/local-env.sh" "$out/scripts/local-env.sh"

  info "web: standalone production build"
  # Same switches as `make web-build`, plus STANDALONE so Next traces a runnable
  # server.js. The install keeps devDependencies (NODE_ENV is set only for the
  # build) and uses the shared offline store.
  if ! (cd "$src" && env -u npm_config_virtual_store_dir CI=true \
      pnpm install --offline --frozen-lockfile --filter "@multica/web..." \
    && env STANDALONE=true NODE_ENV=production NEXT_PUBLIC_API_URL= NEXT_PUBLIC_WS_URL= REMOTE_API_URL= NEXT_TELEMETRY_DISABLED=1 \
      pnpm --filter @multica/web build --webpack) > "$log_dir/web.log" 2>&1; then
    tail -20 "$log_dir/web.log" | sed 's/^/    /' >&2
    rm -rf "$work"
    die "Web build failed. Log: $log_dir/web.log"
  fi
  local standalone="$src/apps/web/.next/standalone"
  [ -f "$standalone/apps/web/server.js" ] \
    || { rm -rf "$work"; die "The web build produced no standalone apps/web/server.js. Log: $log_dir/web.log"; }
  # Mirrors docker/Dockerfile.web: standalone tree, then the static files and
  # public assets Next leaves out of it, then the licence notices.
  mkdir -p "$out/web"
  cp -a "$standalone/." "$out/web/"
  mkdir -p "$out/web/apps/web/.next"
  cp -a "$src/apps/web/.next/static" "$out/web/apps/web/.next/static"
  [ ! -d "$src/apps/web/public" ] || cp -a "$src/apps/web/public" "$out/web/apps/web/public"
  cp "$src/LICENSE" "$src/NOTICE" "$out/web/"

  # lock_hash fingerprints the dependency inputs the binaries and web bundle were
  # built from, so two releases can be told apart when the commit alone is not
  # the question.
  local lock_hash
  lock_hash="$(cat "$src/pnpm-lock.yaml" "$src/server/go.sum" | stream_sha256)"
  json_object release_id "$id" commit "$full" short_commit "$short" version "$version" \
    built_at "$built_at" migration_head "$mig_head" source_dir "$source" lock_hash "$lock_hash" > "$out/manifest.json"

  local problem
  problem="$(release_problem "$out")"
  [ -z "$problem" ] || { rm -rf "$work"; die "The built release is incomplete: $problem."; }

  mv "$out" "$final"
  rm -rf "$work"
  ok "release $id built at $final"
  info "commit $short, migrations up to $mig_head"
  printf '%s\n' "$final"
}

# ----------------------------------------------------------- stack lifecycle ---

# Every process the engine starts runs this wrapper: it loads the stable env file
# the way `make` includes it, then re-asserts what the registry says (the
# manifest is the source of truth for ports and database) before exec'ing the
# real command. Values travel through exported DOCK_X_* variables, not argv.
STACK_LAUNCH_SH='
set -a
. "$DOCK_X_ENV_FILE"
. "$DOCK_X_LOCAL_ENV"
set +a
export PORT="$DOCK_X_PORT" FRONTEND_PORT="$DOCK_X_FRONTEND_PORT" DATABASE_URL="$DOCK_X_DATABASE_URL" POSTGRES_DB="$DOCK_X_DB_NAME" LOCAL_UPLOAD_DIR="$DOCK_X_UPLOAD_DIR"
unset DOCK_X_ENV_FILE DOCK_X_LOCAL_ENV DOCK_X_PORT DOCK_X_FRONTEND_PORT DOCK_X_DATABASE_URL DOCK_X_DB_NAME DOCK_X_UPLOAD_DIR
exec "$@"
'

# The legacy api ran with the server/ directory as its working directory, so a
# relative upload directory (or the ./data/uploads default) lives there. A
# release runs from its own directory; pin the same absolute location.
stable_upload_dir() {
  local configured
  configured="$(set +u; set -a; . "$STABLE_ENV" >/dev/null 2>&1; printf '%s' "${LOCAL_UPLOAD_DIR:-}")"
  case "$configured" in
    "") printf '%s/server/data/uploads' "$STABLE_DIR" ;;
    /*) printf '%s' "$configured" ;;
    *) printf '%s/server/%s' "$STABLE_DIR" "${configured#./}" ;;
  esac
}

export_stack_env() {
  local release=$1
  # A launcher given releases/current would stamp the link itself. That path
  # resolves to whichever release is current at check time, so a later swap
  # would make an old process look like drift-free. Resolve once, at launch.
  release="$(cd "$release" && pwd -P)"
  export DOCK_RELEASE_DIR="$release"
  export DOCK_X_ENV_FILE="$STABLE_ENV" DOCK_X_LOCAL_ENV="$release/scripts/local-env.sh"
  export DOCK_X_PORT="$BACKEND_PORT" DOCK_X_FRONTEND_PORT="$FRONTEND_PORT"
  export DOCK_X_DATABASE_URL="$DATABASE_URL" DOCK_X_DB_NAME="$DB_NAME" DOCK_X_UPLOAD_DIR="$(stable_upload_dir)"
}

rotate_log() {
  local file
  file="$(log_file "$1")"
  [ ! -s "$file" ] || mv -f "$file" "$file.prev"
}

# Runtime selection (probe paths that point agents at fake or real CLIs, config
# homes) is a property of the daemon process, not of its profile. Restarting
# without it would silently re-probe whatever real CLIs the machine has.
DAEMON_CARRY_ENV=()
capture_daemon_env() {
  local pid=$1 proc_root="${DOCK_PROC_ROOT:-/proc}" kv
  DAEMON_CARRY_ENV=()
  [ -n "$pid" ] || return 0
  if [ -r "$proc_root/$pid/environ" ]; then
    while IFS= read -r -d '' kv; do
      if is_daemon_carry_env "$kv"; then
        DAEMON_CARRY_ENV+=("$kv")
      fi
    done < "$proc_root/$pid/environ"
    return 0
  fi
  [ ! -d "$proc_root/$pid" ] && kill -0 "$pid" 2>/dev/null || return 0
  local cmd_out eww_out
  cmd_out="$(process_ps_command "$pid")"
  eww_out="$(process_ps_eww "$pid")"
  [ -n "$eww_out" ] || return 0
  while IFS= read -r -d '' kv; do
    if is_daemon_carry_env "$kv"; then
      DAEMON_CARRY_ENV+=("$kv")
    fi
  done < <(parse_ps_eww_env "$eww_out" "$cmd_out")
  return 0
}

# Which optional components the running stack has, so the new stack comes back
# with the same shape.
capture_stack_state() {
  local status
  RUN_COLLAB=0
  RUN_DAEMON=0
  if listener_belongs_to_component collab "$COLLAB_PORT"; then RUN_COLLAB=1; fi
  status="$(daemon_status_json)"
  case "$(json_field "$status" status || true)" in
    running|starting)
      RUN_DAEMON=1
      capture_daemon_env "$(json_field "$status" pid || true)" ;;
  esac
  case "${DOCK_COLLAB:-auto}" in on) WANT_COLLAB=1 ;; off) WANT_COLLAB=0 ;; *) WANT_COLLAB=$RUN_COLLAB ;; esac
  case "${DOCK_DAEMON:-auto}" in on) WANT_DAEMON=1 ;; off) WANT_DAEMON=0 ;; *) WANT_DAEMON=$RUN_DAEMON ;; esac
  return 0
}

# --force waits for the profile lock and confirms cleanup, which the plain stop
# does not: a daemon still finishing a run would otherwise keep answering as the
# old version and make `daemon start` a no-op.
stop_daemon_forced() {
  local status
  [ -x "$MULTICA_BIN" ] || { stop_component daemon; return; }
  status="$(daemon_status_json)"
  case "$(json_field "$status" status || true)" in
    running|starting) ;;
    *) info "daemon was not running"; return 0 ;;
  esac
  if "${CLEAN_ENV[@]}" MULTICA_WORKSPACES_ROOT="$WORKSPACES_ROOT" \
    "$MULTICA_BIN" daemon stop --force --profile "$PROFILE" >/dev/null 2>&1; then
    ok "daemon stopped"
  else
    warn "daemon for profile $PROFILE did not stop"
    return 1
  fi
}

# daemon, web, collab, api: collab saves open documents through the api on its
# way out, so it goes before the api.
stop_stack() {
  local comp rc=0
  stop_daemon_forced || rc=1
  for comp in web collab api; do
    stop_component "$comp" || rc=1
  done
  return $rc
}

start_api_release() {
  local release=$1 short=$2 collab_url=""
  API_LAUNCHED_AT="$(now_epoch)"
  [ "$WANT_COLLAB" != 1 ] || collab_url="http://localhost:$COLLAB_PORT"
  rotate_log api
  (
    cd "$release"
    export_stack_env "$release"
    if [ -n "$collab_url" ]; then
      launch_detached api env COLLAB_INTERNAL_URL="$collab_url" COLLAB_SECRET="$(collab_secret)" \
        COLLAB_CALLBACK_ADDR="127.0.0.1:$(collab_callback_port)" \
        MULTICA_GATE_LOCK_FILE="${GATE_LOCK_FILE:-}" \
        bash -c "$STACK_LAUNCH_SH" _ "$release/bin/server"
    else
      launch_detached api env COLLAB_INTERNAL_URL= MULTICA_GATE_LOCK_FILE="${GATE_LOCK_FILE:-}" \
        bash -c "$STACK_LAUNCH_SH" _ "$release/bin/server"
    fi
  )
  printf '%s %s\n' "$(cat "$(pid_file api)")" "release:$short" > "$(api_build_file)"
  printf '%s\n' "$collab_url" > "$(api_collab_file)"
  info "api launching from $release (pid $(cat "$(pid_file api)")), log: $(log_file api)"
}

start_web_release() {
  local release=$1
  rotate_log web
  (
    cd "$release/web"
    export_stack_env "$release"
    # HOSTNAME is spelled out because the shell often exports the machine name,
    # which the standalone server would then try to bind to.
    launch_detached web bash -c "$STACK_LAUNCH_SH" _ env NODE_ENV=production PORT="$FRONTEND_PORT" \
      HOSTNAME=0.0.0.0 REMOTE_API_URL="http://localhost:$BACKEND_PORT" NEXT_PUBLIC_API_URL= \
      NEXT_PUBLIC_WS_URL= NEXT_TELEMETRY_DISABLED=1 node apps/web/server.js
  )
  printf 'production\n' > "$STATE_DIR/web.mode"
  info "web launching from $release/web (pid $(cat "$(pid_file web)")), log: $(log_file web)"
}

# collab is the one component a release does not carry (it runs from source
# under tsx), so it is restarted from the stable checkout by dev-env's own code.
start_collab_stable() {
  (
    REPO_ROOT="$STABLE_DIR"
    ENV_FILE="$STABLE_ENV"
    load_env_file "$STABLE_ENV" "$STABLE_DIR"
    export PORT="$BACKEND_PORT" FRONTEND_PORT DATABASE_URL POSTGRES_DB="$DB_NAME"
    start_collab
  )
}

start_daemon_release() {
  local release=$1 status=0 daemon_log="${MULTICA_DEV_PROFILES_HOME}/${PROFILE}/daemon.log"
  MULTICA_BIN="$release/bin/multica"
  (
    set -o pipefail
    # What the previous daemon ran with, then the operator's file on top of it.
    if [ "${#DAEMON_CARRY_ENV[@]}" -gt 0 ]; then export "${DAEMON_CARRY_ENV[@]}"; fi
    if [ -f "$DAEMON_ENV_FILE" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$DAEMON_ENV_FILE"
      set +a
    fi
    "${CLEAN_ENV[@]}" MULTICA_WORKSPACES_ROOT="$WORKSPACES_ROOT" \
      "$MULTICA_BIN" daemon start --profile "$PROFILE" 2>&1 | sed 's/^/    /'
  ) || status=$?
  if [ "$status" -ne 0 ]; then
    warn "daemon start exited with status $status (log: $daemon_log)"
    if [ -s "$daemon_log" ]; then
      tail -n 30 "$daemon_log" | sed 's/^/    /' >&2 || true
    fi
    return "$status"
  fi
}

start_release_stack() {
  local release=$1 short
  short="$(release_field "$release" short_commit)"
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  start_api_release "$release" "$short"
  if [ "$WANT_COLLAB" = 1 ]; then start_collab_stable || return 1; fi
  start_web_release "$release"
  if [ "$WANT_DAEMON" = 1 ]; then start_daemon_release "$release" || return 1; fi
  return 0
}

# Used when there is no earlier release to return to: the stack that ran from
# the stable checkout before the first promote comes back through dev-env.sh.
start_legacy_stack() {
  local comps="api,web"
  [ "$WANT_COLLAB" != 1 ] || comps="api,collab,web"
  [ "$WANT_DAEMON" != 1 ] || comps="$comps,daemon"
  (
    if [ "${#DAEMON_CARRY_ENV[@]}" -gt 0 ]; then export "${DAEMON_CARRY_ENV[@]}"; fi
    if [ -f "$DAEMON_ENV_FILE" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$DAEMON_ENV_FILE"
      set +a
    fi
    cd "$STABLE_DIR"
    ENV_FILE="$STABLE_ENV" DESKTOP_ENV_FILE="${DESKTOP_ENV_FILE:-}" \
      bash "$STABLE_DIR/scripts/dev-env.sh" up --components "$comps"
  )
}

# ------------------------------------------------------------- health gates ---

web_http_code() {
  curl --noproxy '*' -sL --max-redirs 3 --max-time 15 -o /dev/null -w '%{http_code}' "http://localhost:${FRONTEND_PORT}/" 2>/dev/null || true
}

gate_api() {
  local short=$1 launched_at=${2:-0} health
  health="$(health_json || true)"
  [ -n "$health" ] || return 1
  api_identity_matches "$health" "$short" "$launched_at"
}

gate_web() {
  [ "$(web_http_code)" = 200 ] && listener_belongs_to_component web "$FRONTEND_PORT"
}

gate_daemon() {
  local status
  status="$(daemon_status_json)"
  [ "$(json_field "$status" status || true)" = running ] \
    && [ "$(json_field "$status" cli_commit || true)" = "$1" ]
}

gate_collab() {
  collab_healthy && listener_belongs_to_component collab "$COLLAB_PORT"
}

SMOKE_GATE_REASON=""
gate_business_smoke() {
  local profile_config="${MULTICA_DEV_PROFILES_HOME}/${PROFILE}/config.json" reason
  if reason="$(
    DOCK_SMOKE_PROFILE_CONFIG="$profile_config" \
    DOCK_SMOKE_BACKEND_PORT="$BACKEND_PORT" \
    DOCK_SMOKE_FRONTEND_PORT="$FRONTEND_PORT" \
    node -e '
      const fs = require("node:fs");
      const http = require("node:http");

      const configPath = process.env.DOCK_SMOKE_PROFILE_CONFIG || "";
      const backendPort = Number(process.env.DOCK_SMOKE_BACKEND_PORT || 0);
      const frontendPort = Number(process.env.DOCK_SMOKE_FRONTEND_PORT || 0);
      const reqTimeoutMs = 10000;
      const maxBodyBytes = 2 * 1024 * 1024;
      const errorMarkers = ["__next_error__", "Application error"];
      const redirectStatuses = new Set([301, 302, 303, 307, 308]);

      const fail = (msg) => {
        process.stdout.write(msg);
        process.exit(1);
      };

      let cfg;
      try {
        cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
      } catch (err) {
        const code = err && err.code ? ` (${err.code})` : "";
        fail(`profile config unreadable${code}`);
      }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        fail("profile config must be a JSON object");
      }
      const token = typeof cfg.token === "string" ? cfg.token.trim() : "";
      const workspaceId = typeof cfg.workspace_id === "string" ? cfg.workspace_id.trim() : "";
      let workspaceSlug = typeof cfg.workspace_slug === "string" ? cfg.workspace_slug.trim() : "";
      if (!token) fail("profile config missing token");
      if (!workspaceId) fail("profile config missing workspace_id");
      if (!backendPort || !frontendPort) fail("invalid backend or frontend port");

      const safeText = (s) => String(s || "").split(token).join("[REDACTED]");

      // Use node:http directly so loopback probes bypass proxy env vars and
      // the bearer token never appears in process argv or curl error output.
      const requestOnce = (port, path, headers = {}) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { hostname: "localhost", port, path, method: "GET", headers, timeout: reqTimeoutMs },
            (res) => {
              const chunks = [];
              let size = 0;
              res.on("data", (chunk) => {
                size += chunk.length;
                if (size <= maxBodyBytes) chunks.push(chunk);
              });
              res.on("end", () => {
                resolve({
                  status: res.statusCode || 0,
                  headers: res.headers,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
              res.on("error", reject);
            },
          );
          req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
          req.on("error", reject);
          req.end();
        });

      const requestFollowLocal = async (port, startPath, maxRedirects = 3) => {
        let currentPath = startPath;
        for (let hop = 0; hop <= maxRedirects; hop++) {
          const res = await requestOnce(port, currentPath);
          if (!redirectStatuses.has(res.status) || !res.headers.location) {
            return { ...res, finalPath: currentPath };
          }
          if (hop === maxRedirects) {
            fail(`GET web ${startPath} exceeded ${maxRedirects} redirects`);
          }
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, `http://localhost:${port}${currentPath}`);
          } catch {
            fail(`GET web ${startPath} returned invalid redirect location`);
          }
          const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(nextUrl.hostname);
          const nextPort = nextUrl.port ? Number(nextUrl.port) : 80;
          if (!isLocal || nextPort !== port || nextUrl.protocol !== "http:") {
            fail(`GET web ${startPath} redirected off-origin`);
          }
          currentPath = `${nextUrl.pathname}${nextUrl.search}`;
        }
      };

      const checkNoNextError = (label, body) => {
        for (const marker of errorMarkers) {
          if (body.includes(marker)) {
            fail(`${label} contains ${marker}`);
          }
        }
      };

      const parseJsonObject = (label, body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          fail(`${label} returned invalid JSON`);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail(`${label} did not return a JSON object`);
        }
        return parsed;
      };

      (async () => {
        const authHeaders = { Authorization: `Bearer ${token}` };

        const meRes = await requestOnce(backendPort, "/api/me", authHeaders);
        if (meRes.status !== 200) fail(`GET api /api/me returned HTTP ${meRes.status}`);
        const me = parseJsonObject("GET api /api/me", meRes.body);
        if (typeof me.id !== "string" || !me.id.trim()) {
          fail("GET api /api/me missing valid user id");
        }

        const relaysPath = `/api/workspaces/${encodeURIComponent(workspaceId)}/relays`;
        const relaysRes = await requestOnce(backendPort, relaysPath, {
          ...authHeaders,
          "X-Workspace-ID": workspaceId,
        });
        if (relaysRes.status !== 200) fail(`GET api ${relaysPath} returned HTTP ${relaysRes.status}`);
        const relays = parseJsonObject(`GET api ${relaysPath}`, relaysRes.body);
        if (!Array.isArray(relays.relays)) {
          fail(`GET api ${relaysPath} missing relays array`);
        }

        if (!workspaceSlug) {
          const wsPath = `/api/workspaces/${encodeURIComponent(workspaceId)}`;
          const wsRes = await requestOnce(backendPort, wsPath, {
            ...authHeaders,
            "X-Workspace-ID": workspaceId,
          });
          if (wsRes.status >= 500) fail(`GET api ${wsPath} returned HTTP ${wsRes.status}`);
          if (wsRes.status === 200) {
            const ws = parseJsonObject(`GET api ${wsPath}`, wsRes.body);
            if (typeof ws.slug === "string" && ws.slug.trim()) {
              workspaceSlug = ws.slug.trim();
            }
          }
        }

        const webRoot = await requestFollowLocal(frontendPort, "/");
        if (webRoot.status !== 200) fail(`GET web / returned HTTP ${webRoot.status}`);
        checkNoNextError("GET web /", webRoot.body);

        const webMe = await requestOnce(frontendPort, "/api/me", authHeaders);
        if (webMe.status !== 200) fail(`GET web /api/me returned HTTP ${webMe.status}`);
        checkNoNextError("GET web /api/me", webMe.body);
        const webMeJson = parseJsonObject("GET web /api/me", webMe.body);
        if (typeof webMeJson.id !== "string" || !webMeJson.id.trim()) {
          fail("GET web /api/me missing valid user id");
        }

        if (workspaceSlug) {
          const issuesPath = `/${encodeURIComponent(workspaceSlug)}/issues`;
          const webIssues = await requestFollowLocal(frontendPort, issuesPath);
          if (webIssues.status < 200 || webIssues.status >= 500) {
            fail(`GET web ${issuesPath} returned HTTP ${webIssues.status}`);
          }
          checkNoNextError(`GET web ${issuesPath}`, webIssues.body);
        }
      })().catch((err) => {
        const code = err && err.code ? String(err.code) : "error";
        fail(safeText(`business smoke request failed (${code})`));
      });
    ' 2>&1
  )"; then
    SMOKE_GATE_REASON=""
    return 0
  fi
  SMOKE_GATE_REASON="${reason:-business smoke check failed}"
  return 1
}

wait_gate() {
  local label=$1 deadline
  shift
  deadline=$(($(now_epoch) + GATE_TIMEOUT))
  while :; do
    if "$@"; then
      ok "$label"
      return 0
    fi
    [ "$(now_epoch)" -lt "$deadline" ] || break
    sleep "$POLL_INTERVAL"
  done
  warn "gate failed: $label"
  GATE_FAILURE="$label"
  return 1
}

# The gates are the proof that what answers is the release that was started: a
# 200 from a leftover process of the previous version must not count.
run_gates() {
  local release=$1 short full
  short="$(release_field "$release" short_commit)"
  full="$(release_field "$release" commit)"
  GATE_FAILURE=""
  wait_gate "api /health reports commit $short from the process this engine started" \
    gate_api "$short" "${API_LAUNCHED_AT:-0}" || return 1
  wait_gate "web answers HTTP 200 on :$FRONTEND_PORT" gate_web || return 1
  if [ "$WANT_DAEMON" = 1 ]; then
    wait_gate "daemon is running commit ${full:0:10}" gate_daemon "$full" || return 1
  fi
  if [ "$WANT_COLLAB" = 1 ]; then
    wait_gate "collab /health answers on :$COLLAB_PORT" gate_collab || return 1
  fi
  if [ "${DOCK_SMOKE_GATE:-on}" != "off" ]; then
    SMOKE_GATE_REASON=""
    if ! wait_gate "business smoke checks pass" gate_business_smoke; then
      [ -z "$SMOKE_GATE_REASON" ] || warn "business smoke detail: $SMOKE_GATE_REASON"
      return 1
    fi
  else
    info "business smoke gate disabled (DOCK_SMOKE_GATE=off)"
  fi
  # Recorded so a later stop (dev-env.sh down, or the next promote) can find a
  # listener that moved to a nested process group.
  record_component_listener api "$BACKEND_PORT" >/dev/null || true
  record_component_listener web "$FRONTEND_PORT" >/dev/null || true
  return 0
}

# ----------------------------------------------------------- release: promote ---

# Waits for the daemon's active_task_count to reach zero. Tasks claimed after
# the last poll are not tracked; the window between this check and the stop is
# the accepted cost of not having a daemon-side pause.
drain_daemon() {
  local timeout=$1 force=$2 deadline status state active=0
  deadline=$(($(now_epoch) + timeout))
  while :; do
    status="$(daemon_status_json)"
    state="$(json_field "$status" status || true)"
    active=0
    case "$state" in
      running|starting) active="$(json_field "$status" active_task_count || echo 0)" ;;
    esac
    [ "$active" -gt 0 ] 2>/dev/null || { ok "no active daemon tasks"; return 0; }
    if [ "$(now_epoch)" -ge "$deadline" ]; then
      if [ "$force" = 1 ]; then
        warn "$active active task(s) did not finish within ${timeout}s; --force interrupts them."
        return 0
      fi
      warn "$active active task(s) did not finish within ${timeout}s."
      return 1
    fi
    info "waiting for $active active task(s) to finish"
    sleep "$POLL_INTERVAL"
  done
}

record_promotion() {
  mkdir -p "$RELEASES_DIR"
  printf '%s %s %s previous=%s backup=%s\n' "$(now_iso)" "$1" "$2" "${3:-none}" "${4:-none}" >> "$RELEASES_DIR/promotions.log"
}

# State the failure path needs; set as the promote moves past each point.
PROMOTE_MIGRATE_FAILED=0 PROMOTE_BACKUP="" PROMOTE_OLD_CURRENT="" PROMOTE_OLD_PREVIOUS="" GATE_LOCK_FILE="" KEEP_GATE_LOCK=0

restore_links() {
  if [ -n "$PROMOTE_OLD_CURRENT" ]; then
    atomic_link "$PROMOTE_OLD_CURRENT" "$RELEASES_DIR/current" || warn "could not restore releases/current"
  else
    rm -f "$RELEASES_DIR/current"
  fi
  if [ -n "$PROMOTE_OLD_PREVIOUS" ]; then
    atomic_link "$PROMOTE_OLD_PREVIOUS" "$RELEASES_DIR/previous" || warn "could not restore releases/previous"
  else
    rm -f "$RELEASES_DIR/previous"
  fi
}

# Puts the stack and database back the way the promote found them. Every step
# reports and carries on: a failed restore must not stop the old stack from
# being started, and a link that cannot be rewritten must not abort the other.
restore_previous_stack() {
  local after before stopped=1
  warn "Returning to ${PROMOTE_OLD_CURRENT:-the stack that ran from the stable checkout}."
  # Keep GATE_LOCK_FILE on disk until the failed stack's api has actually been
  # stopped (and any database restore has finished) so a lingering new api
  # cannot accept writes that restore_database would wipe out.
  if ! stop_stack; then
    stopped=0
    warn "some components of the failed stack could not be stopped"
  fi
  after="$(db_versions 2>/dev/null || true)"
  before="$(cat "$PROMOTE_BACKUP.migrations" 2>/dev/null || true)"
  if [ -n "$PROMOTE_BACKUP" ] && { [ "$PROMOTE_MIGRATE_FAILED" = 1 ] || [ "$after" != "$before" ]; }; then
    warn "schema_migrations changed or the migration failed; restoring the pre-upgrade backup."
    restore_database "$PROMOTE_BACKUP" \
      || warn "Database restore failed. The backup is $PROMOTE_BACKUP; restore it with: dock-engine.sh release rollback --restore-db $PROMOTE_BACKUP"
  elif [ -n "$PROMOTE_BACKUP" ]; then
    info "schema_migrations is unchanged; the database is kept as it is."
  fi
  local lock_path="${GATE_LOCK_FILE:-}"
  GATE_LOCK_FILE=""
  if [ "$stopped" = 1 ]; then
    [ -z "$lock_path" ] || rm -f "$lock_path"
  elif [ -n "$lock_path" ]; then
    # Keep the file across engine_unlock while a lingering process from the
    # failed stack may still hold it, without passing it to the recovered api.
    KEEP_GATE_LOCK=1
    warn "kept $lock_path because a failed component could not be stopped; remove it after stopping the lingering process"
  fi
  restore_links
  if [ -n "$PROMOTE_OLD_CURRENT" ]; then
    MULTICA_BIN="$RELEASES_DIR/current/bin/multica"
    start_release_stack "$RELEASES_DIR/current" || warn "the previous release did not start cleanly"
    run_gates "$RELEASES_DIR/current" || warn "the previous release failed its health gates; inspect it with: dock-engine.sh release status"
  else
    start_legacy_stack || warn "the stable checkout stack did not start; run 'make up' there"
  fi
}

promote_fail() {
  trap - INT TERM ERR
  set +E
  warn "$1"
  restore_previous_stack
  record_promotion "$PROMOTE_NEW_ID" "failed" "$PROMOTE_OLD_CURRENT" "$PROMOTE_BACKUP"
  die "Promote of $PROMOTE_NEW_ID failed and was rolled back. Backup: ${PROMOTE_BACKUP:-none}"
}

cmd_release_promote() {
  local ref="" drain_timeout="${DOCK_DRAIN_TIMEOUT:-900}" force=0 release new_id new_short new_head migrate_log
  while [ $# -gt 0 ]; do
    case "$1" in
      --drain-timeout) drain_timeout="${2:-}"; shift 2 ;;
      --force) force=1; shift ;;
      -*) die "Unknown flag for release promote: $1" ;;
      *) [ -z "$ref" ] || die "release promote takes one release."; ref="$1"; shift ;;
    esac
  done
  case "$drain_timeout" in ""|*[!0-9]*) die "--drain-timeout needs a number of seconds." ;; esac
  # Checked up front: discovering a missing pg_dump after the stack is stopped
  # would abort the upgrade with nothing to back up with.
  need_tool node; need_tool curl; need_tool pg_dump; need_tool psql

  stable_load
  engine_lock
  if [ -n "$ref" ]; then
    release="$(resolve_release_dir "$ref")"
  else
    release="$(latest_release_dir)"
    [ -n "$release" ] || die "There is no release to promote. Run 'dock-engine.sh release build' first."
  fi
  local problem
  problem="$(release_problem "$release")"
  [ -z "$problem" ] || die "Release $release is unusable: $problem."
  new_id="$(basename "$release")"
  PROMOTE_NEW_ID="$new_id"
  PROMOTE_OLD_CURRENT="$(link_id current)"
  PROMOTE_OLD_PREVIOUS="$(link_id previous)"
  if [ "$new_id" = "$PROMOTE_OLD_CURRENT" ]; then
    ok "$new_id is already the current release"
    return 0
  fi
  new_short="$(release_field "$release" short_commit)"
  new_head="$(release_field "$release" migration_head)"

  step "Promoting $new_id (commit $new_short, migrations up to $new_head) into $STABLE_NAME"

  step "1/6 Drain"
  drain_daemon "$drain_timeout" "$force" \
    || die "Aborted before touching anything: the daemon still has active tasks. Retry later, wait longer with --drain-timeout, or interrupt them with --force."

  mkdir -p "$ENGINE_LOG_DIR"
  migrate_log="$ENGINE_LOG_DIR/promote-$new_id-migrate.log"

  # From here a failure must put the old stack back, including one inside a step
  # that is not followed by an explicit check: the ERR trap does that. errtrace
  # is what lets the trap see a failure inside a function such as atomic_link;
  # without it the shell exits straight out of the function and the stack stays
  # stopped with the database already migrated.
  set -E
  trap 'promote_fail "interrupted"' INT TERM
  trap 'restore_links; promote_fail "unexpected error during the swap"' ERR

  step "2/6 Stop, then back up the database"
  capture_stack_state
  stop_stack || promote_fail "The running stack could not be stopped."
  # The dump is taken with the stack stopped: a write accepted after it, by an
  # api that is still serving, would be lost if the restore is needed although
  # the client already saw a success. Every step of the swap stays paused, and
  # the old stack restarts from the backup when one of them fails.
  BACKUP_FILE=""
  backup_database "$new_id" || promote_fail "The pre-upgrade backup of $DB_NAME failed."
  PROMOTE_BACKUP="$BACKUP_FILE"
  ok "backup $PROMOTE_BACKUP ($(wc -l < "$PROMOTE_BACKUP.migrations" | tr -d ' ') migrations applied)"

  step "3/6 Migrate, swap links, start (write-isolated)"
  info "migrating with the new release's bin/migrate (log: $migrate_log)"
  if ! (cd "$release" && export_stack_env "$release" && "${CLEAN_ENV[@]}" bash -c "$STACK_LAUNCH_SH" _ "$release/bin/migrate" up) > "$migrate_log" 2>&1; then
    tail -10 "$migrate_log" | sed 's/^/    /' >&2 || true
    PROMOTE_MIGRATE_FAILED=1
    promote_fail "Migration failed."
  fi
  ok "migrations applied"

  # Both links are written before the trap would restore them, so a failure
  # between the two must rebuild a consistent pair rather than leave one moved.
  [ -z "$PROMOTE_OLD_CURRENT" ] || atomic_link "$PROMOTE_OLD_CURRENT" "$RELEASES_DIR/previous"
  atomic_link "$new_id" "$RELEASES_DIR/current"
  ok "current -> $new_id${PROMOTE_OLD_CURRENT:+, previous -> $PROMOTE_OLD_CURRENT}"

  # Hold business writes and daemon task claims paused behind GATE_LOCK_FILE
  # until every health gate succeeds, so a gate failure never discards a write
  # that the new stack already acknowledged.
  GATE_LOCK_FILE="$RELEASES_DIR/.promote-gate.lock"
  : > "$GATE_LOCK_FILE"
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  MULTICA_BIN="$release/bin/multica"
  GATE_FAILURE=""
  local new_short_gate="$new_short" new_full_gate
  new_full_gate="$(release_field "$release" commit)"

  step "4/6 Health gates"
  start_api_release "$release" "$new_short_gate"
  wait_gate "api /health reports commit $new_short_gate from the process this engine started" \
    gate_api "$new_short_gate" "${API_LAUNCHED_AT:-0}" || promote_fail "Health gate failed: $GATE_FAILURE"
  if [ "$WANT_COLLAB" = 1 ]; then
    start_collab_stable || promote_fail "The collab service failed to start."
    wait_gate "collab /health answers on :$COLLAB_PORT" gate_collab || promote_fail "Health gate failed: $GATE_FAILURE"
  fi
  start_web_release "$release"
  wait_gate "web answers HTTP 200 on :$FRONTEND_PORT" gate_web || promote_fail "Health gate failed: $GATE_FAILURE"
  if [ "$WANT_DAEMON" = 1 ]; then
    start_daemon_release "$release" || promote_fail "The daemon failed to start."
    wait_gate "daemon is running commit ${new_full_gate:0:10}" gate_daemon "$new_full_gate" || promote_fail "Health gate failed: $GATE_FAILURE"
  fi
  if [ "${DOCK_SMOKE_GATE:-on}" != "off" ]; then
    SMOKE_GATE_REASON=""
    wait_gate "business smoke checks pass" gate_business_smoke \
      || promote_fail "Health gate failed: $GATE_FAILURE${SMOKE_GATE_REASON:+ ($SMOKE_GATE_REASON)}"
  else
    info "business smoke gate disabled (DOCK_SMOKE_GATE=off)"
  fi
  record_component_listener api "$BACKEND_PORT" >/dev/null || true
  record_component_listener web "$FRONTEND_PORT" >/dev/null || true
  rm -f "$GATE_LOCK_FILE"
  GATE_LOCK_FILE=""

  trap - INT TERM ERR
  set +E
  record_promotion "$new_id" "ok" "$PROMOTE_OLD_CURRENT" "$PROMOTE_BACKUP"
  step "5/6 Done"
  printf '\n%s✓ %s is the current release.%s\n' "$C_GREEN" "$new_id" "$C_OFF"
  info "previous: ${PROMOTE_OLD_CURRENT:-none}; backup: $PROMOTE_BACKUP"
  info "To go back: dock-engine.sh release rollback   (add --restore-db $PROMOTE_BACKUP to also restore the data)"
}

# ----------------------------------------------------------- release: rollback ---

cmd_release_rollback() {
  local restore="" current_id previous_id release problem after_versions
  while [ $# -gt 0 ]; do
    case "$1" in
      --restore-db) restore="${2:-}"; [ -n "$restore" ] || die "--restore-db needs a backup file."; shift 2 ;;
      *) die "Unknown flag for release rollback: $1" ;;
    esac
  done
  need_tool node; need_tool curl
  stable_load
  engine_lock
  current_id="$(link_id current)"
  previous_id="$(link_id previous)"
  [ -n "$previous_id" ] || die "There is no previous release to roll back to."
  release="$(resolve_release_dir "$previous_id")"
  problem="$(release_problem "$release")"
  [ -z "$problem" ] || die "Release $release is unusable: $problem."
  if [ -n "$restore" ]; then
    [ -s "$restore" ] || die "Backup $restore does not exist."
    if command -v pg_restore >/dev/null 2>&1; then
      pg_with "$DATABASE_URL" "" pg_restore --list "$restore" >/dev/null 2>&1 || die "$restore is not a readable pg_dump archive."
    fi
  fi

  step "Rolling back $STABLE_NAME: ${current_id:-none} -> $previous_id"
  if [ -z "$restore" ]; then
    warn "Only the code goes back. $DB_NAME keeps every migration ${current_id:-the current release} applied; check that $previous_id (migrations up to $(release_field "$release" migration_head)) runs against it."
    warn "To restore a snapshot instead: --restore-db <file> (see $BACKUPS_DIR). The data it replaces is kept under an _aside_ database name."
  fi
  capture_stack_state
  stop_stack || die "The running stack could not be stopped; nothing was changed."
  if [ -n "$restore" ]; then
    restore_database "$restore" || die "Database restore failed; the stack is stopped and the links are unchanged."
  fi
  atomic_link "$previous_id" "$RELEASES_DIR/current"
  [ -z "$current_id" ] || atomic_link "$current_id" "$RELEASES_DIR/previous"
  MULTICA_BIN="$release/bin/multica"
  start_release_stack "$release" || die "The previous release did not start. Log: $LOG_DIR"
  run_gates "$release" || die "The previous release failed its health gate: $GATE_FAILURE"
  record_promotion "$previous_id" "rollback" "$current_id" "${restore:-none}"
  after_versions="$(db_versions 2>/dev/null | tail -1 || true)"
  printf '\n%s✓ %s is the current release again.%s\n' "$C_GREEN" "$previous_id" "$C_OFF"
  info "database head: ${after_versions:-unknown}"
}

# ------------------------------------------------------------- release: start ---

api_collab_configured() {
  local val
  val="$(tr -d '[:space:]' < "$(api_collab_file)" 2>/dev/null || true)"
  [ -n "$val" ]
}

cmd_release_start() {
  local current_id release problem short full api_pid web_pid started_any=0
  local api_ok=0 web_ok=0 daemon_ok=0 collab_ok=0 daemon_status daemon_state daemon_commit
  while [ $# -gt 0 ]; do
    die "Unknown flag for release start: $1"
  done
  need_tool node; need_tool curl
  stable_load
  engine_lock

  current_id="$(link_id current)"
  [ -n "$current_id" ] || die "There is no current release. Run 'dock-engine.sh release promote' first."
  release="$(resolve_release_dir current)"
  problem="$(release_problem "$release")"
  [ -z "$problem" ] || die "Current release $release is unusable: $problem."
  short="$(release_field "$release" short_commit)"
  full="$(release_field "$release" commit)"

  capture_stack_state
  case "${DOCK_COLLAB:-auto}" in
    on) WANT_COLLAB=1 ;;
    off) WANT_COLLAB=0 ;;
    *) if [ "$RUN_COLLAB" = 1 ] || api_collab_configured; then WANT_COLLAB=1; else WANT_COLLAB=0; fi ;;
  esac
  case "${DOCK_DAEMON:-auto}" in
    on) WANT_DAEMON=1 ;;
    off) WANT_DAEMON=0 ;;
    *) if [ "$RUN_DAEMON" = 1 ] || [ -f "$MULTICA_DEV_PROFILES_HOME/$PROFILE/config.json" ]; then WANT_DAEMON=1; else WANT_DAEMON=0; fi ;;
  esac

  api_pid="$(port_listener_pid "$BACKEND_PORT")"
  if [ -n "$api_pid" ]; then
    if ! process_belongs_to_release "$api_pid" "$release"; then
      die "api pid $api_pid on :$BACKEND_PORT does not run current release $current_id; run 'dock-engine.sh release stop' or 'release promote' first."
    fi
    if gate_api "$short" 0; then
      api_ok=1
    else
      die "api pid $api_pid on :$BACKEND_PORT does not report commit $short; run 'dock-engine.sh release stop' first."
    fi
  fi

  web_pid="$(port_listener_pid "$FRONTEND_PORT")"
  if [ -n "$web_pid" ]; then
    if ! process_belongs_to_release "$web_pid" "$release"; then
      die "web pid $web_pid on :$FRONTEND_PORT does not serve current release $current_id; run 'dock-engine.sh release stop' or 'release promote' first."
    fi
    if gate_web; then web_ok=1; fi
  fi

  if [ "$WANT_COLLAB" = 1 ] && gate_collab; then collab_ok=1; fi

  if [ "$WANT_DAEMON" = 1 ]; then
    daemon_status="$(daemon_status_json)"
    daemon_state="$(json_field "$daemon_status" status || true)"
    daemon_commit="$(json_field "$daemon_status" cli_commit || true)"
    case "$daemon_state" in
      running|starting)
        if [ "$daemon_commit" = "$full" ]; then
          daemon_ok=1
        else
          die "daemon is running commit $(short_commit "${daemon_commit:-unknown}"), not current release $short; run 'dock-engine.sh release stop' or 'release promote' first."
        fi
        ;;
    esac
  fi

  step "Starting $STABLE_NAME from current release $current_id (commit $short)"
  mkdir -p "$STATE_DIR" "$LOG_DIR"
  GATE_LOCK_FILE=""
  MULTICA_BIN="$release/bin/multica"
  API_LAUNCHED_AT=0

  if [ "$api_ok" != 1 ]; then
    start_api_release "$release" "$short"
    started_any=1
  fi
  if [ "$WANT_COLLAB" = 1 ] && [ "$collab_ok" != 1 ]; then
    start_collab_stable || die "The collab service failed to start."
    started_any=1
  fi
  if [ "$web_ok" != 1 ]; then
    if [ -n "$web_pid" ]; then stop_component web || die "Could not stop unhealthy web pid $web_pid."; fi
    start_web_release "$release"
    started_any=1
  fi
  if [ "$WANT_DAEMON" = 1 ] && [ "$daemon_ok" != 1 ]; then
    start_daemon_release "$release" || die "The daemon failed to start."
    started_any=1
  fi

  run_gates "$release" || die "Current release $current_id failed its health gates: $GATE_FAILURE${SMOKE_GATE_REASON:+ ($SMOKE_GATE_REASON)}"
  if [ "$started_any" = 1 ]; then
    printf '\n%s✓ %s started from %s.%s\n' "$C_GREEN" "$STABLE_NAME" "$current_id" "$C_OFF"
  else
    printf '\n%s✓ %s is already running.%s\n' "$C_GREEN" "$current_id" "$C_OFF"
  fi
}

# -------------------------------------------------------------- release: stop ---

cmd_release_stop() {
  while [ $# -gt 0 ]; do
    die "Unknown flag for release stop: $1"
  done
  need_tool node
  stable_load
  engine_lock
  step "Stopping $STABLE_NAME (preserving database and releases/current)"
  stop_stack || die "Some components of $STABLE_NAME could not be stopped."
  ok "$STABLE_NAME stopped (database and releases/current preserved)"
}

# ------------------------------------------------------------ release: status ---

cmd_release_status() {
  local as_json=0 current_id previous_id cur="" prev="" status
  local api_health api_pid api_commit api_state web_code web_pid daemon_state daemon_pid daemon_commit daemon_active
  local collab_state drift="" cur_short="" cur_full="" last_backup
  while [ $# -gt 0 ]; do
    case "$1" in
      --json) as_json=1; shift ;;
      *) die "Unknown flag for release status: $1" ;;
    esac
  done
  need_tool node
  stable_load
  current_id="$(link_id current)"
  previous_id="$(link_id previous)"
  [ -z "$current_id" ] || [ ! -f "$RELEASES_DIR/$current_id/manifest.json" ] || cur="$RELEASES_DIR/$current_id"
  [ -z "$previous_id" ] || [ ! -f "$RELEASES_DIR/$previous_id/manifest.json" ] || prev="$RELEASES_DIR/$previous_id"
  if [ -n "$cur" ]; then
    cur_short="$(release_field "$cur" short_commit)"
    cur_full="$(release_field "$cur" commit)"
  fi

  api_health="$(health_json || true)"
  api_state=stopped api_pid="" api_commit=""
  if [ -n "$api_health" ]; then
    api_state=running
    api_pid="$(json_field "$api_health" pid || true)"
    api_commit="$(json_field "$api_health" commit || true)"
  fi
  web_code="$(web_http_code)"
  web_pid="$(port_listener_pid "$FRONTEND_PORT")"
  status="$(daemon_status_json)"
  daemon_state="$(json_field "$status" status || echo stopped)"
  daemon_pid="$(json_field "$status" pid || true)"
  daemon_commit="$(json_field "$status" cli_commit || true)"
  daemon_active="$(json_field "$status" active_task_count || echo 0)"
  collab_state=stopped
  if collab_healthy; then collab_state=running; fi

  if [ -z "$cur" ]; then
    drift="no current release; the stable environment runs from its checkout"
  else
    [ "$api_state" != running ] || [ "$api_commit" = "$cur_short" ] \
      || drift="${drift:+$drift; }api runs commit ${api_commit:-?}, current release is $cur_short"
    [ "$daemon_state" != running ] || [ "$daemon_commit" = "$cur_full" ] \
      || drift="${drift:+$drift; }daemon runs commit $(short_commit "$daemon_commit"), current release is $cur_short"
    [ "$api_state" = running ] || drift="${drift:+$drift; }api is not running"
    [ "$web_code" = 200 ] || drift="${drift:+$drift; }web answers HTTP ${web_code:-000}"
    if [ -n "$api_pid" ] && ! process_belongs_to_release "$api_pid" "$(cd "$cur" && pwd -P)"; then
      drift="${drift:+$drift; }api pid $api_pid does not run $current_id/bin/server"
    fi
    if [ -n "$web_pid" ] && ! process_belongs_to_release "$web_pid" "$(cd "$cur" && pwd -P)"; then
      drift="${drift:+$drift; }web pid $web_pid does not serve $current_id/web"
    fi
  fi
  last_backup="$(tail -1 "$RELEASES_DIR/promotions.log" 2>/dev/null | sed -n 's/.* backup=\(.*\)$/\1/p' || true)"

  if [ "$as_json" = 1 ]; then
    json_object \
      stable.name "$STABLE_NAME" stable.dir "$STABLE_DIR" stable.backend_port "n:$BACKEND_PORT" \
      stable.frontend_port "n:$FRONTEND_PORT" \
      current.id "${current_id:-null}" current.commit "${cur_full:-null}" current.short_commit "${cur_short:-null}" \
      previous.id "${previous_id:-null}" \
      components.api.state "$api_state" components.api.pid "${api_pid:-null}" components.api.commit "${api_commit:-null}" \
      components.web.http_status "n:${web_code:-0}" components.web.pid "${web_pid:-null}" \
      components.daemon.state "$daemon_state" components.daemon.pid "${daemon_pid:-null}" \
      components.daemon.commit "${daemon_commit:-null}" components.daemon.active_task_count "n:${daemon_active:-0}" \
      components.collab.state "$collab_state" \
      drift.detected "b:$([ -n "$drift" ] && echo true || echo false)" drift.reason "${drift:-null}" \
      last_backup "${last_backup:-null}"
    return 0
  fi
  printf '\n%s%s%s  %s%s%s\n' "$C_BOLD" "$STABLE_NAME" "$C_OFF" "$C_DIM" "$STABLE_DIR" "$C_OFF"
  printf '  current   %s%s\n' "${current_id:-none}" "${cur_short:+  (commit $cur_short)}"
  printf '  previous  %s\n' "${previous_id:-none}"
  printf '  api       %-8s pid %-8s commit %s\n' "$api_state" "${api_pid:--}" "${api_commit:--}"
  printf '  web       http %-4s pid %s\n' "${web_code:-000}" "${web_pid:--}"
  printf '  daemon    %-8s pid %-8s commit %s  active tasks %s\n' "$daemon_state" "${daemon_pid:--}" "$(short_commit "${daemon_commit:-unknown}")" "${daemon_active:-0}"
  printf '  collab    %s\n' "$collab_state"
  if [ -n "$drift" ]; then
    printf '  %sdrift%s     %s\n' "$C_RED" "$C_OFF" "$drift"
  else
    printf '  drift     none\n'
  fi
  [ -z "$last_backup" ] || [ "$last_backup" = none ] || printf '  backup    %s\n' "$last_backup"
}

# ------------------------------------------------------------------- sandbox ---

sandbox_path() { printf '%s/worktrees/%s' "$SELFDEV_DIR" "$1"; }

require_sandbox() {
  valid_slug "${1:-}" || die "Invalid sandbox name '${1:-}'. Use 1-40 lowercase letters, numbers or '-'."
  SANDBOX_SLUG="$1"
  SANDBOX_WT="$(sandbox_path "$1")"
  SANDBOX_BRANCH="selfdev/$1"
  [ -d "$SANDBOX_WT" ] || die "Sandbox '$1' does not exist ($SANDBOX_WT). Create it with: dock-engine.sh sandbox create $1"
}

# Everything that runs inside a sandbox sees neither the stable environment's env
# files nor its pnpm virtual store.
in_sandbox() {
  (cd "$SANDBOX_WT" && env -u ENV_FILE -u DESKTOP_ENV_FILE -u npm_config_virtual_store_dir \
    -u BACKEND_PORT -u API_PORT -u SERVER_PORT "$@")
}

# The database server of the stable environment is the only PostgreSQL this
# machine has; a sandbox gets its own database on it, never the stable one.
stable_database_url() {
  local name
  name="$(stable_find)"
  [ -n "$name" ] || return 0
  ( load_manifest "$name" && printf '%s' "$DATABASE_URL" )
}

# Containers without CAP_SYS_PTRACE set MULTICA_ALLOW_PROCESS_DUMP=true in the
# stable env so lsof can verify port ownership; sandboxes on the same host need
# the same flag or dev-env.sh rejects their own api listener.
stable_allow_process_dump() {
  local name env_path
  name="$(stable_find)"
  [ -n "$name" ] || return 0
  env_path="$(
    load_manifest "$name"
    case "${ENV_FILE:-}" in
      "") ;;
      /*) printf '%s' "$ENV_FILE" ;;
      *) printf '%s/%s' "$DIR" "$ENV_FILE" ;;
    esac
  )"
  [ -f "$env_path" ] || return 0
  ( set +u; set -a; . "$env_path" >/dev/null 2>&1; printf '%s' "${MULTICA_ALLOW_PROCESS_DUMP:-}" )
}

write_sandbox_env() {
  local file="$SANDBOX_WT/.env.worktree" stable_url sandbox_db sandbox_url stable_db allow_dump
  in_sandbox env WORKTREE_NAME="$SANDBOX_SLUG" bash scripts/init-worktree-env.sh .env.worktree >/dev/null
  stable_url="$(stable_database_url)"
  if [ -n "$stable_url" ]; then
    sandbox_db="$(sed -n 's/^POSTGRES_DB=//p' "$file" | head -1)"
    stable_db="$(database_url_name "$stable_url")"
    [ "$sandbox_db" != "$stable_db" ] || die "Refusing to give sandbox $SANDBOX_SLUG the stable database $stable_db."
    sandbox_url="$(database_url_with_name "$stable_url" "$sandbox_db")" || die "The stable DATABASE_URL is not a valid PostgreSQL URL."
    set_env_value "$file" DATABASE_URL "$sandbox_url"
    set_env_value "$file" POSTGRES_PORT "$(node -e 'process.stdout.write(new URL(process.argv[1]).port || "5432")' "$stable_url")"
    set_env_value "$file" POSTGRES_USER "$(node -e 'process.stdout.write(decodeURIComponent(new URL(process.argv[1]).username))' "$stable_url")"
    set_env_value "$file" POSTGRES_PASSWORD "$(node -e 'process.stdout.write(decodeURIComponent(new URL(process.argv[1]).password))' "$stable_url")"
  else
    warn "No stable environment is registered; the sandbox keeps the generated local PostgreSQL defaults."
  fi
  allow_dump="$(stable_allow_process_dump)"
  [ -z "$allow_dump" ] || set_env_value "$file" MULTICA_ALLOW_PROCESS_DUMP "$allow_dump"
  chmod 600 "$file"
}

cmd_sandbox_create() {
  local slug="${1:-}" base="$MAIN_BRANCH" install="${DOCK_SANDBOX_INSTALL:-1}"
  shift || true
  while [ $# -gt 0 ]; do
    case "$1" in
      --base) base="${2:-}"; [ -n "$base" ] || die "--base needs a ref."; shift 2 ;;
      --no-install) install=0; shift ;;
      *) die "Unknown flag for sandbox create: $1" ;;
    esac
  done
  valid_slug "$slug" || die "Invalid sandbox name '$slug'. Use 1-40 lowercase letters, numbers or '-'."
  need_tool git; need_tool node
  SANDBOX_SLUG="$slug"
  SANDBOX_WT="$(sandbox_path "$slug")"
  SANDBOX_BRANCH="selfdev/$slug"
  [ ! -e "$SANDBOX_WT" ] || die "Sandbox '$slug' already exists at $SANDBOX_WT."
  git -C "$SANDBOX_REPO" rev-parse --verify --quiet "$base^{commit}" >/dev/null || die "Base ref '$base' does not exist."
  ! git -C "$SANDBOX_REPO" show-ref --verify --quiet "refs/heads/$SANDBOX_BRANCH" \
    || die "Branch $SANDBOX_BRANCH already exists; pick another name or delete the branch."

  step "Creating sandbox $slug from $base"
  mkdir -p "$SELFDEV_DIR/worktrees"
  git -C "$SANDBOX_REPO" worktree add -q -b "$SANDBOX_BRANCH" "$SANDBOX_WT" "$base" \
    || die "git worktree add failed."

  if [ "$install" != 0 ]; then
    need_tool pnpm
    info "pnpm install --offline --frozen-lockfile (dependencies stay inside the sandbox)"
    if ! in_sandbox env CI=true pnpm install --offline --frozen-lockfile > "$SANDBOX_WT/.pnpm-install.log" 2>&1; then
      tail -10 "$SANDBOX_WT/.pnpm-install.log" | sed 's/^/    /' >&2
      git -C "$SANDBOX_REPO" worktree remove --force "$SANDBOX_WT" >/dev/null 2>&1 || true
      git -C "$SANDBOX_REPO" branch -D "$SANDBOX_BRANCH" >/dev/null 2>&1 || true
      die "Offline dependency install failed; the sandbox was removed. The shared pnpm store may lack a package."
    fi
    rm -f "$SANDBOX_WT/.pnpm-install.log"
  fi
  write_sandbox_env
  ok "sandbox $slug at $SANDBOX_WT on branch $SANDBOX_BRANCH"
  info "Next: dock-engine.sh sandbox up $slug"
}

cmd_sandbox_up() {
  local slug="${1:-}" components="api,web"
  shift || true
  while [ $# -gt 0 ]; do
    case "$1" in
      --components|-c) components="${2:-}"; shift 2 ;;
      *) die "Unknown flag for sandbox up: $1" ;;
    esac
  done
  require_sandbox "$slug"
  [ -f "$SANDBOX_WT/.env.worktree" ] || die "Sandbox $slug has no .env.worktree; recreate it."
  # --ttl hands an abandoned sandbox's database and profile to `make gc`.
  in_sandbox bash scripts/dev-env.sh up --components "$components" --ttl "$SANDBOX_TTL_HOURS"
}

cmd_sandbox_down() {
  require_sandbox "${1:-}"
  in_sandbox bash scripts/dev-env.sh down
}

cmd_sandbox_status() {
  require_sandbox "${1:-}"
  printf '%s  branch %s  HEAD %s%s\n' "$SANDBOX_WT" "$SANDBOX_BRANCH" \
    "$(git -C "$SANDBOX_WT" rev-parse --short HEAD)" \
    "$([ -z "$(git -C "$SANDBOX_WT" status --porcelain)" ] || printf '  (uncommitted changes)')"
  in_sandbox bash scripts/dev-env.sh status || true
}

# Without a command: checks that the sandbox serves its own build from its own
# database. With `-- <command>`: runs it with the sandbox environment, e.g.
# `-- pnpm exec playwright test`.
cmd_sandbox_test() {
  local slug="${1:-}" status_json backend frontend db head reported stable_db stable_url code
  shift || true
  require_sandbox "$slug"
  if [ "${1:-}" = "--" ]; then
    shift
    [ $# -gt 0 ] || die "sandbox test -- needs a command."
    in_sandbox bash scripts/dev-env.sh exec -- "$@"
    return $?
  fi
  [ $# -eq 0 ] || die "Unexpected argument '$1'. Put a command after --."
  status_json="$(in_sandbox bash scripts/dev-env.sh status --json)" || die "Sandbox $slug has no running environment; run 'sandbox up $slug'."
  backend="$(json_field "$status_json" backend_port)"
  frontend="$(json_field "$status_json" frontend_port)"
  db="$(json_field "$status_json" database)"
  head="$(git -C "$SANDBOX_WT" rev-parse --short HEAD)"
  stable_url="$(stable_database_url)"
  stable_db="$(database_url_name "$stable_url")"
  [ -z "$stable_db" ] || [ "$db" != "$stable_db" ] || die "Sandbox $slug uses the stable database $db."
  ok "sandbox database $db is not the stable one"
  [ "$(json_field "$status_json" components.api.state)" = running ] || die "api is not running in sandbox $slug."
  reported="$(json_field "$(curl --noproxy '*' -sf --max-time 5 "http://localhost:$backend/health" || true)" commit || true)"
  [ "$reported" = "$head" ] || die "api reports commit ${reported:-none}, the sandbox is at $head."
  ok "api /health reports $head"
  if [ "$(json_field "$status_json" components.web.state || true)" = running ]; then
    code="$(curl --noproxy '*' -sL --max-redirs 3 --max-time 15 -o /dev/null -w '%{http_code}' "http://localhost:$frontend/" || true)"
    [ "$code" = 200 ] || die "web answers HTTP ${code:-000}."
    ok "web answers HTTP 200"
  fi
  ok "sandbox $slug passed its smoke checks"
}

cmd_sandbox_destroy() {
  local slug="${1:-}" force=0 drop_branch=0
  shift || true
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) force=1; shift ;;
      --drop-branch) drop_branch=1; shift ;;
      *) die "Unknown flag for sandbox destroy: $1" ;;
    esac
  done
  require_sandbox "$slug"
  if [ "$force" != 1 ] && [ -n "$(git -C "$SANDBOX_WT" status --porcelain)" ]; then
    die "Sandbox $slug has uncommitted changes; commit them or pass --force."
  fi
  if [ -n "$(env_name_for_dir "$SANDBOX_WT" || true)" ]; then
    in_sandbox bash scripts/dev-env.sh destroy --yes || die "Could not destroy the environment of sandbox $slug; the worktree was kept."
  fi
  # Move the worktree aside on the same filesystem first so heavy node_modules
  # or lingering handles do not stall destroy; prune immediately and delete in
  # the background with stdio closed so caller pipes never hang.
  local wt_parent trash_dir
  wt_parent="$(dirname "$SANDBOX_WT")"
  trash_dir="${wt_parent}/.trash-${SANDBOX_SLUG}-$$-${RANDOM:-0}-$(date +%s)"
  if [ -e "$SANDBOX_WT" ] && mv "$SANDBOX_WT" "$trash_dir" 2>/dev/null; then
    if ! git -C "$SANDBOX_REPO" worktree prune >/dev/null 2>&1; then
      mv "$trash_dir" "$SANDBOX_WT" 2>/dev/null || true
      die "git worktree prune failed."
    fi
    (rm -rf "$trash_dir" </dev/null >/dev/null 2>&1 &) </dev/null >/dev/null 2>&1
  else
    git -C "$SANDBOX_REPO" worktree remove --force "$SANDBOX_WT" || die "git worktree remove failed."
  fi
  if [ "$drop_branch" = 1 ]; then
    git -C "$SANDBOX_REPO" branch -D "$SANDBOX_BRANCH" >/dev/null
    ok "deleted branch $SANDBOX_BRANCH"
  elif git -C "$SANDBOX_REPO" branch -d "$SANDBOX_BRANCH" >/dev/null 2>&1; then
    ok "deleted merged branch $SANDBOX_BRANCH"
  else
    info "kept $SANDBOX_BRANCH: it has commits $MAIN_BRANCH does not (--drop-branch deletes it)"
  fi
  ok "sandbox $slug destroyed"
}

# Fast-forwards the main branch where it is checked out. Anything that needs a
# real merge goes back to the sandbox as a rebase, so conflicts are resolved with
# the candidate's author, not by this script. Nothing is ever pushed.
cmd_sandbox_merge() {
  local slug="" assume_yes=0 main_wt old_short new_short reply
  while [ $# -gt 0 ]; do
    case "$1" in
      --yes|-y) assume_yes=1; shift ;;
      -*) die "Unknown flag for sandbox merge: $1" ;;
      *) [ -z "$slug" ] || die "sandbox merge takes one slug."; slug="$1"; shift ;;
    esac
  done
  require_sandbox "$slug"
  [ -z "$(git -C "$SANDBOX_WT" status --porcelain)" ] \
    || die "Sandbox $SANDBOX_SLUG has uncommitted changes; commit them first."
  main_wt="$(git -C "$SANDBOX_REPO" worktree list --porcelain \
    | awk -v ref="refs/heads/$MAIN_BRANCH" '$1 == "worktree" { path = substr($0, 10) } $1 == "branch" && $2 == ref { print path; exit }')"
  git -C "$SANDBOX_REPO" merge-base --is-ancestor "$MAIN_BRANCH" "$SANDBOX_BRANCH" \
    || die "$SANDBOX_BRANCH is not a fast-forward of $MAIN_BRANCH. Rebase it first: git -C $SANDBOX_WT rebase $MAIN_BRANCH"
  old_short="$(git -C "$SANDBOX_REPO" rev-parse --short "refs/heads/$MAIN_BRANCH")"
  new_short="$(git -C "$SANDBOX_WT" rev-parse --short HEAD)"
  if [ -n "$main_wt" ]; then
    [ -z "$(git -C "$main_wt" status --porcelain)" ] || die "The $MAIN_BRANCH checkout $main_wt has uncommitted changes."
    if [ "$assume_yes" != 1 ]; then
      if [ -t 0 ]; then
        printf "Fast-forward %s in checkout %s (%s -> %s)? [y/N] " "$MAIN_BRANCH" "$main_wt" "$old_short" "$new_short"
        read -r reply || reply=n
        case "$reply" in y|Y|yes|YES) ;; *) die "Cancelled." ;; esac
      else
        die "$MAIN_BRANCH is checked out at $main_wt ($old_short -> $new_short); pass --yes to fast-forward it."
      fi
    fi
    git -C "$main_wt" merge --ff-only -q "$SANDBOX_BRANCH" || die "Fast-forwarding $MAIN_BRANCH in $main_wt failed."
  else
    # No working tree to keep in step with the ref.
    git -C "$SANDBOX_REPO" update-ref "refs/heads/$MAIN_BRANCH" "$SANDBOX_BRANCH" \
      "$(git -C "$SANDBOX_REPO" rev-parse "refs/heads/$MAIN_BRANCH")" || die "Updating $MAIN_BRANCH failed."
  fi
  ok "$MAIN_BRANCH is now at $(git -C "$SANDBOX_REPO" rev-parse --short "$MAIN_BRANCH")${main_wt:+ in $main_wt} (not pushed)"
  info "The running stable environment is unchanged; build and promote a release to deploy it."
}

# ------------------------------------------------------------------- selfdev ---

# Lists porcelain status lines except untracked runtime-injected skill files.
# Tracked changes (even inside that dir) and all other untracked files remain visible.
sandbox_dirty_lines() {
  local wt=$1
  git -C "$wt" -c core.quotepath=false status --porcelain --untracked-files=all | awk '
    $0 == "" { next }
    $0 ~ /^\?\? \.agents\/skills\/multica-platform(\/|$)/ { next }
    { print }
  '
}

sandbox_rebase_in_progress() {
  local wt=$1 merge_dir apply_dir
  merge_dir="$(git -C "$wt" rev-parse --git-path rebase-merge 2>/dev/null || true)"
  apply_dir="$(git -C "$wt" rev-parse --git-path rebase-apply 2>/dev/null || true)"
  case "$merge_dir" in /*) ;; "") ;; *) merge_dir="$wt/$merge_dir" ;; esac
  case "$apply_dir" in /*) ;; "") ;; *) apply_dir="$wt/$apply_dir" ;; esac
  { [ -n "$merge_dir" ] && [ -e "$merge_dir" ]; } || { [ -n "$apply_dir" ] && [ -e "$apply_dir" ]; }
}

cmd_selfdev_ship() {
  local -a slugs=() merged_slugs=() promote_args=()
  local assume_yes=0 cleanup=0 promote=1 drain_timeout=""
  local seen=" " slug main_wt reply dirty head_branch
  local old_short new_short build_log build_rc release_dir release_id

  while [ $# -gt 0 ]; do
    case "$1" in
      --yes|-y) assume_yes=1; shift ;;
      --cleanup) cleanup=1; shift ;;
      --no-promote) promote=0; shift ;;
      --drain-timeout)
        drain_timeout="${2:-}"
        [ -n "$drain_timeout" ] || die "--drain-timeout needs a number of seconds."
        case "$drain_timeout" in *[!0-9]*) die "--drain-timeout needs a number of seconds." ;; esac
        shift 2
        ;;
      -*) die "Unknown flag for selfdev ship: $1" ;;
      *) slugs+=("$1"); shift ;;
    esac
  done
  [ "${#slugs[@]}" -gt 0 ] || die "selfdev ship needs at least one sandbox slug."
  need_tool git; need_tool node

  for slug in "${slugs[@]}"; do
    valid_slug "$slug" || die "Invalid sandbox name '$slug'. Use 1-40 lowercase letters, numbers or '-'."
    case "$seen" in
      *" $slug "*) die "Duplicate sandbox slug '$slug' in ship queue." ;;
    esac
    seen="$seen$slug "
  done

  step "1/4 Preflight"
  git -C "$SANDBOX_REPO" rev-parse --verify --quiet "refs/heads/$MAIN_BRANCH^{commit}" >/dev/null \
    || die "Branch '$MAIN_BRANCH' does not exist in $SANDBOX_REPO."
  main_wt="$(git -C "$SANDBOX_REPO" worktree list --porcelain \
    | awk -v ref="refs/heads/$MAIN_BRANCH" '$1 == "worktree" { path = substr($0, 10) } $1 == "branch" && $2 == ref { print path; exit }')"
  if [ -n "$main_wt" ]; then
    [ -z "$(git -C "$main_wt" status --porcelain)" ] \
      || die "The $MAIN_BRANCH checkout $main_wt has uncommitted changes."
  elif [ "$promote" = 1 ]; then
    die "Cannot build a release without a checkout of $MAIN_BRANCH; pass --no-promote or check out $MAIN_BRANCH."
  fi

  for slug in "${slugs[@]}"; do
    require_sandbox "$slug"
    head_branch="$(git -C "$SANDBOX_WT" rev-parse --abbrev-ref HEAD)"
    [ "$head_branch" = "$SANDBOX_BRANCH" ] \
      || die "Sandbox '$slug' is on branch '$head_branch', expected '$SANDBOX_BRANCH'."
    if sandbox_rebase_in_progress "$SANDBOX_WT"; then
      die "Sandbox '$slug' already has a rebase in progress."
    fi
    dirty="$(sandbox_dirty_lines "$SANDBOX_WT")"
    [ -z "$dirty" ] \
      || die "Sandbox '$slug' has uncommitted changes; commit them first."
    ok "sandbox $slug is clean on $SANDBOX_BRANCH"
  done

  if [ -n "$main_wt" ] && [ "$assume_yes" != 1 ]; then
    if [ -t 0 ]; then
      printf "Ship %s sandbox(es) (%s) into %s in %s? [y/N] " "${#slugs[@]}" "${slugs[*]}" "$MAIN_BRANCH" "$main_wt"
      read -r reply || reply=n
      case "$reply" in y|Y|yes|YES) ;; *) die "Cancelled." ;; esac
    else
      die "$MAIN_BRANCH is checked out at $main_wt; pass --yes to ship into it."
    fi
  fi

  step "2/4 Merge queue (${#slugs[@]} sandbox(es))"
  for slug in "${slugs[@]}"; do
    require_sandbox "$slug"
    if ! git -C "$SANDBOX_REPO" merge-base --is-ancestor "refs/heads/$MAIN_BRANCH" "refs/heads/$SANDBOX_BRANCH"; then
      info "rebasing $slug ($SANDBOX_BRANCH) onto $MAIN_BRANCH"
      if ! git -C "$SANDBOX_WT" rebase "refs/heads/$MAIN_BRANCH"; then
        git -C "$SANDBOX_WT" rebase --abort >/dev/null 2>&1 || true
        die "Rebase conflict in sandbox '$slug' ($SANDBOX_BRANCH) onto $MAIN_BRANCH; aborted rebase. $MAIN_BRANCH stays at $(git -C "$SANDBOX_REPO" rev-parse --short "refs/heads/$MAIN_BRANCH")${merged_slugs[*]:+ (already merged: ${merged_slugs[*]})}. Resolve conflicts in $SANDBOX_WT and retry."
      fi
      git -C "$SANDBOX_REPO" merge-base --is-ancestor "refs/heads/$MAIN_BRANCH" "refs/heads/$SANDBOX_BRANCH" \
        || die "Sandbox '$slug' is still not a fast-forward of $MAIN_BRANCH after rebase."
    fi

    old_short="$(git -C "$SANDBOX_REPO" rev-parse --short "refs/heads/$MAIN_BRANCH")"
    new_short="$(git -C "$SANDBOX_WT" rev-parse --short HEAD)"
    if [ "$old_short" = "$new_short" ] \
      && [ "$(git -C "$SANDBOX_REPO" rev-parse "refs/heads/$MAIN_BRANCH")" = "$(git -C "$SANDBOX_WT" rev-parse HEAD)" ]; then
      ok "$slug ($SANDBOX_BRANCH) is already in $MAIN_BRANCH at $new_short"
    elif [ -n "$main_wt" ]; then
      git -C "$main_wt" merge --ff-only -q "$SANDBOX_BRANCH" \
        || die "Fast-forwarding $MAIN_BRANCH in $main_wt failed for sandbox '$slug'."
      ok "merged $slug ($old_short -> $new_short) into $MAIN_BRANCH in $main_wt (not pushed)"
    else
      git -C "$SANDBOX_REPO" update-ref "refs/heads/$MAIN_BRANCH" "$SANDBOX_BRANCH" \
        "$(git -C "$SANDBOX_REPO" rev-parse "refs/heads/$MAIN_BRANCH")" \
        || die "Updating $MAIN_BRANCH failed for sandbox '$slug'."
      ok "merged $slug ($old_short -> $new_short) into $MAIN_BRANCH (not pushed)"
    fi
    merged_slugs+=("$slug")
  done

  if [ "$promote" = 1 ]; then
    step "3/4 Release build, promote, status"
    mkdir -p "$ENGINE_LOG_DIR"
    build_log="$ENGINE_LOG_DIR/selfdev-ship-build-$$.log"
    build_rc=0
    env DOCK_RUNTIME_HOME="$DOCK_RUNTIME_HOME" bash "${BASH_SOURCE[0]}" release build --source "$main_wt" | tee "$build_log" || build_rc=$?
    if [ "$build_rc" -ne 0 ]; then
      rm -f "$build_log"
      die "Release build failed; $MAIN_BRANCH is at $(git -C "$SANDBOX_REPO" rev-parse --short "refs/heads/$MAIN_BRANCH") (sandboxes were kept)."
    fi
    release_dir="$(tail -1 "$build_log")"
    rm -f "$build_log"
    [ -n "$release_dir" ] || die "Release build did not report a release directory."
    release_id="$(basename "$release_dir")"
    promote_args=("$release_id")
    [ -z "$drain_timeout" ] || promote_args+=(--drain-timeout "$drain_timeout")
    env DOCK_RUNTIME_HOME="$DOCK_RUNTIME_HOME" bash "${BASH_SOURCE[0]}" release promote "${promote_args[@]}" \
      || die "Release promote of $release_id failed; sandboxes were kept."
    cmd_release_status
  else
    step "3/4 Release skipped (--no-promote)"
    info "$MAIN_BRANCH is at $(git -C "$SANDBOX_REPO" rev-parse --short "refs/heads/$MAIN_BRANCH") (not pushed)"
  fi

  if [ "$cleanup" = 1 ]; then
    step "4/4 Cleanup (${#merged_slugs[@]} sandbox(es))"
    for slug in "${merged_slugs[@]}"; do
      require_sandbox "$slug"
      [ -z "$(sandbox_dirty_lines "$SANDBOX_WT")" ] \
        || die "Refusing to destroy sandbox '$slug': uncommitted changes appeared."
      cmd_sandbox_destroy "$slug" --force
      if git -C "$SANDBOX_REPO" show-ref --verify --quiet "refs/heads/$SANDBOX_BRANCH" \
        && git -C "$SANDBOX_REPO" merge-base --is-ancestor "refs/heads/$SANDBOX_BRANCH" "refs/heads/$MAIN_BRANCH"; then
        git -C "$SANDBOX_REPO" branch -D "$SANDBOX_BRANCH" >/dev/null
        ok "deleted merged branch $SANDBOX_BRANCH"
      fi
    done
  else
    step "4/4 Cleanup skipped (pass --cleanup to destroy merged sandboxes)"
  fi
}

# --------------------------------------------------------------------- main ---

usage() {
  cat <<'EOF'
Release slots and candidate sandboxes for AgentRelayDock.

  dock-engine.sh release build    [--source DIR]
  dock-engine.sh release promote  [RELEASE] [--drain-timeout SEC] [--force]
  dock-engine.sh release rollback [--restore-db BACKUP]
  dock-engine.sh release start
  dock-engine.sh release stop
  dock-engine.sh release status   [--json]

  dock-engine.sh sandbox create  SLUG [--base REF] [--no-install]
  dock-engine.sh sandbox up      SLUG [--components api,web]
  dock-engine.sh sandbox down|status SLUG
  dock-engine.sh sandbox test    SLUG [-- COMMAND...]
  dock-engine.sh sandbox destroy SLUG [--force] [--drop-branch]
  dock-engine.sh sandbox merge   SLUG [--yes]

  dock-engine.sh selfdev ship    SLUG [SLUG...] [--yes] [--cleanup] [--no-promote] [--drain-timeout SEC]

Paths: DOCK_RUNTIME_HOME (default $AGENTRELAYDOCK_RUNTIME_HOME or
~/.local/share/agentrelaydock), DOCK_STABLE_ENV, DOCK_STABLE_DIR.
Optional: DOCK_DAEMON_ENV_FILE (variables for the restarted daemon),
DOCK_COLLAB / DOCK_DAEMON = on|off|auto, DOCK_SMOKE_GATE = on|off.
EOF
}

main() {
  local group="${1:-}" verb="${2:-}"
  [ $# -gt 0 ] && shift || true
  [ $# -gt 0 ] && shift || true
  case "$group:$verb" in
    release:build) cmd_release_build "$@" ;;
    release:promote) cmd_release_promote "$@" ;;
    release:rollback) cmd_release_rollback "$@" ;;
    release:start) cmd_release_start "$@" ;;
    release:stop) cmd_release_stop "$@" ;;
    release:status) cmd_release_status "$@" ;;
    sandbox:create) cmd_sandbox_create "$@" ;;
    sandbox:up) cmd_sandbox_up "$@" ;;
    sandbox:down) cmd_sandbox_down "$@" ;;
    sandbox:status) cmd_sandbox_status "$@" ;;
    sandbox:test) cmd_sandbox_test "$@" ;;
    sandbox:destroy) cmd_sandbox_destroy "$@" ;;
    sandbox:merge) cmd_sandbox_merge "$@" ;;
    selfdev:ship) cmd_selfdev_ship "$@" ;;
    :*|-h:*|--help:*|help:*) usage ;;
    *) usage >&2; exit 2 ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi

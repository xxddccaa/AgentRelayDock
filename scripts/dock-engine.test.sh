#!/usr/bin/env bash
# Behaviour of scripts/dock-engine.sh against stub toolchains and stub services.
#
# Nothing here touches a real runtime: HOME and every DOCK_* path point into a
# throwaway directory, `go`, `pnpm`, `psql`, `pg_dump` and `pg_restore` are stubs
# that keep their "database" in files, and the api / web / daemon are small node
# processes. The release flow (build, promote, health gates, automatic
# rollback, manual rollback) and the sandbox flow run end to end on those.
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for tool in git node curl make tar lsof; do
  command -v "$tool" >/dev/null 2>&1 || { echo "skipping dock-engine tests: $tool is not installed"; exit 0; }
done

tmp_dir="$(cd "$(mktemp -d)" && pwd -P)"
cleanup() {
  pkill -f -- "$tmp_dir/stubs/" 2>/dev/null || true
  # A release's web is `node apps/web/server.js` from its own directory, so the
  # process is found by the working directory it was started in.
  local pid cwd
  for pid in $(pgrep -f 'node apps/web/server.js' 2>/dev/null || true); do
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
    case "$cwd" in "$tmp_dir"/*) kill "$pid" 2>/dev/null || true ;; esac
  done
  rm -rf "$tmp_dir"
}
trap cleanup EXIT

file_mode() {
  stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"
}

fail() {
  echo "FAIL: $*" >&2
  exit 1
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

# --------------------------------------------------------------- environment ---

# A shell that sourced the stable activate script exports all of this; the
# engine and its tests must be immune to it.
unset ENV_FILE DESKTOP_ENV_FILE AGENTRELAYDOCK_RUNTIME_HOME MULTICA_DEV_HOME MULTICA_DEV_PROFILES_HOME \
  MULTICA_DEV_WORKSPACES_PARENT MULTICA_DEV_TMPDIR MULTICA_DEV_WORKSPACE_NAME MULTICA_DEV_WORKSPACE_SLUG \
  MULTICA_DEV_DESKTOP_APP_DATA MULTICA_DEV_EMAIL WEB_MODE DOCK_STABLE_DIR DOCK_STABLE_ENV DOCK_COLLAB DOCK_DAEMON \
  GOFLAGS GOPROXY npm_config_virtual_store_dir MULTICA_TRUSTED_PROXIES \
  COMMIT BUILD_COMMIT VERSION DATE
export HOME="$tmp_dir/home"
mkdir -p "$HOME"
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.test GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.test
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

runtime="$tmp_dir/runtime"
export DOCK_RUNTIME_HOME="$runtime"
# A developer shell that exports a proxy sends even loopback traffic through it;
# the engine must exempt loopback or every health gate fails on a dead proxy.
export http_proxy="http://127.0.0.1:9/" https_proxy="http://127.0.0.1:9/"
unset no_proxy NO_PROXY
local_curl() { curl --noproxy '*' "$@"; }
export DOCK_POLL_INTERVAL=1 DOCK_GATE_TIMEOUT=8
export STUB_STATE="$tmp_dir/state" STUBS_DIR="$tmp_dir/stubs"
mkdir -p "$STUB_STATE/pg" "$STUB_STATE/daemon" "$STUBS_DIR" "$runtime/config" "$tmp_dir/bin"

# -------------------------------------------------------------------- stubs ---

cat > "$STUBS_DIR/server.js" <<'EOF'
const http = require("node:http");
const fs = require("node:fs");
const state = process.env.STUB_STATE;
const args = process.argv.slice(2);
const commit = args[args.indexOf("--commit") + 1] || "unknown";
const startedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
let database = "";
try { database = decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1)); } catch {}
fs.appendFileSync(`${state}/api-starts.log`, JSON.stringify({
  commit, pid: process.pid, cwd: process.cwd(), port: process.env.PORT, database,
  upload_dir: process.env.LOCAL_UPLOAD_DIR || "", collab: process.env.COLLAB_INTERNAL_URL ?? null,
  jwt_secret_set: Boolean(process.env.JWT_SECRET),
}) + "\n");
http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/health") {
    const lieFile = `${state}/api_lie_${commit}`;
    const lie = fs.existsSync(lieFile) ? fs.readFileSync(lieFile, "utf8").trim() : null;
    return send(200, { status: "ok", pid: process.pid, commit: lie || commit, started_at: startedAt });
  }
  const lockFile = process.env.MULTICA_GATE_LOCK_FILE || "";
  if (lockFile && fs.existsSync(lockFile)) {
    const isSafeRead = ["GET", "HEAD", "OPTIONS"].includes(req.method) && !["/ws", "/api/daemon/ws", "/collab"].includes(url.pathname);
    const isDaemonHandshake = req.method === "POST" && (url.pathname === "/api/daemon/register" || url.pathname === "/api/daemon/heartbeat");
    if (!isSafeRead && !isDaemonHandshake) {
      return send(503, { error: "engine promotion gate active; writes are paused" });
    }
  }
  if (req.method === "POST" && url.pathname === "/auth/send-code") return send(200, {});
  if (req.method === "POST" && url.pathname === "/auth/verify-code") return send(200, { token: "stub-jwt" });
  if (req.method === "POST" && url.pathname === "/api/tokens") return send(200, { token: "stub-pat" });
  if (req.method === "POST" && url.pathname === "/api/workspaces") return send(200, { id: "ws-stub" });
  if (req.method === "POST" && url.pathname === "/api/me/onboarding/complete") return send(200, {});
  if (req.method === "POST" && url.pathname === "/api/issues") {
    if (database) fs.appendFileSync(`${state}/pg/${database}.rows`, `issue-${commit}\n`);
    return send(201, { id: `issue-${commit}` });
  }
  if (req.method === "POST" && url.pathname === "/api/daemon/tasks/claim") return send(200, { tasks: [] });
  const auth = req.headers.authorization || "";
  const validAuth = auth === "Bearer stub-smoke-secret-token-9f8e7d" || auth === "Bearer stub-pat";
  if (req.method === "GET" && url.pathname === "/api/me") {
    const statusFile = `${state}/smoke_me_status_${commit}`;
    if (fs.existsSync(statusFile)) {
      return send(Number(fs.readFileSync(statusFile, "utf8").trim()), { error: "stub me failure" });
    }
    if (!validAuth) return send(401, { error: "unauthorized" });
    return send(200, { id: "user-stub", name: "Smoke User", email: "smoke@example.test" });
  }
  const relaysMatch = req.method === "GET" && url.pathname.match(/^\/api\/workspaces\/([^/]+)\/relays$/);
  if (relaysMatch) {
    const statusFile = `${state}/smoke_relays_status_${commit}`;
    if (fs.existsSync(statusFile)) {
      return send(Number(fs.readFileSync(statusFile, "utf8").trim()), { error: "stub relays failure" });
    }
    if (!validAuth) return send(401, { error: "unauthorized" });
    const bodyFile = `${state}/smoke_relays_body_${commit}`;
    if (fs.existsSync(bodyFile)) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(fs.readFileSync(bodyFile, "utf8"));
    }
    return send(200, { relays: [] });
  }
  const wsMatch = req.method === "GET" && url.pathname.match(/^\/api\/workspaces\/([^/]+)$/);
  if (wsMatch) {
    const statusFile = `${state}/smoke_ws_status_${commit}`;
    if (fs.existsSync(statusFile)) {
      return send(Number(fs.readFileSync(statusFile, "utf8").trim()), { error: "stub workspace failure" });
    }
    if (!validAuth) return send(401, { error: "unauthorized" });
    return send(200, { id: decodeURIComponent(wsMatch[1]), slug: "stable-ws" });
  }
  if (url.pathname === "/api/issues") return send(200, { total: 2, issues: [] });
  send(404, {});
}).listen(Number(process.env.PORT));
process.on("SIGTERM", () => {
  const lockFile = process.env.MULTICA_GATE_LOCK_FILE || "";
  if (lockFile) {
    fs.appendFileSync(`${state}/api-sigterm.log`, `${commit} lock_exists=${fs.existsSync(lockFile)}\n`);
  }
  process.exit(0);
});
EOF

cat > "$STUBS_DIR/web.js" <<'EOF'
const http = require("node:http");
const fs = require("node:fs");
const state = process.env.STUB_STATE;
const tag = process.env.WEB_TAG || "";
fs.appendFileSync(`${state}/web-starts.log`, JSON.stringify({
  tag, pid: process.pid, cwd: process.cwd(), port: process.env.PORT, remote_api_url: process.env.REMOTE_API_URL ?? null,
  hostname: process.env.HOSTNAME ?? null, node_env: process.env.NODE_ENV ?? null,
}) + "\n");
http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/me") {
    const statusFile = `${state}/web_me_status_${tag}`;
    if (fs.existsSync(statusFile)) {
      res.writeHead(Number(fs.readFileSync(statusFile, "utf8").trim()), { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "stub web proxy failure" }));
    }
    const bodyFile = `${state}/web_me_body_${tag}`;
    if (fs.existsSync(bodyFile)) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(fs.readFileSync(bodyFile, "utf8"));
    }
    const upstream = process.env.REMOTE_API_URL || "";
    if (!upstream) {
      res.writeHead(502, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "missing REMOTE_API_URL" }));
    }
    const target = new URL(req.url, upstream);
    const proxyReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers.authorization ? { authorization: req.headers.authorization } : {},
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", () => {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream error" }));
    });
    return proxyReq.end();
  }
  if (/^\/[^/]+\/issues$/.test(url.pathname)) {
    const statusFile = `${state}/web_issues_status_${tag}`;
    const bodyFile = `${state}/web_issues_body_${tag}`;
    const code = fs.existsSync(statusFile) ? Number(fs.readFileSync(statusFile, "utf8").trim()) : 200;
    const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, "utf8") : "<html><body>issues</body></html>";
    res.writeHead(code, { "content-type": "text/html" });
    return res.end(body);
  }
  const file = `${state}/web_status_${tag}`;
  const bodyFile = `${state}/web_body_${tag}`;
  res.writeHead(fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 200);
  res.end(fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, "utf8") : "ok");
}).listen(Number(process.env.PORT));
EOF

cat > "$STUBS_DIR/idle.js" <<'EOF'
setInterval(() => {}, 1 << 30);
EOF

cat > "$STUBS_DIR/migrate.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-}" = up ] || { echo "usage: migrate up" >&2; exit 2; }
db="$(node -e 'process.stdout.write(decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1)))')"
dir=""
for candidate in ./migrations ./server/migrations "$(dirname "$0")/../migrations"; do
  [ -d "$candidate" ] && { dir="$candidate"; break; }
done
[ -n "$dir" ] || { echo "migrations directory not found" >&2; exit 1; }
versions="$STUB_STATE/pg/$db.versions"
mkdir -p "$STUB_STATE/pg"
touch "$versions"
printf '%s db=%s exe=%s dir=%s\n' "$(date +%s)" "$db" "$0" "$(cd "$dir" && pwd -P)" >> "$STUB_STATE/migrate.log"
fail_after=-1
[ ! -f "$STUB_STATE/migrate_fail_after" ] || fail_after="$(cat "$STUB_STATE/migrate_fail_after")"
applied=0
for file in "$dir"/*.up.sql; do
  version="$(basename "$file" .up.sql)"
  grep -qx "$version" "$versions" && continue
  if [ "$fail_after" -ge 0 ] && [ "$applied" -ge "$fail_after" ]; then
    echo "migration $version failed" >&2
    exit 1
  fi
  echo "$version" >> "$versions"
  echo "row-from-$version" >> "$STUB_STATE/pg/$db.rows"
  applied=$((applied + 1))
done
echo Done.
EOF

cat > "$STUBS_DIR/multica.sh" <<'EOF'
#!/usr/bin/env bash
# usage: multica.sh <buildCommit> daemon <start|stop|status> [--profile P] ...
set -euo pipefail
commit=$1
shift
[ "${1:-}" = daemon ] || exit 0
sub=$2
shift 2
profile=default
while [ $# -gt 0 ]; do
  case "$1" in --profile) profile=$2; shift 2 ;; *) shift ;; esac
done
state="$STUB_STATE/daemon/$profile"
active() { cat "$STUB_STATE/active_tasks" 2>/dev/null || echo 0; }
case "$sub" in
  start)
    if [ -f "$state" ]; then exit 0; fi
    if command -v setsid >/dev/null 2>&1; then
      setsid nohup node "$STUBS_DIR/idle.js" >/dev/null 2>&1 < /dev/null &
    else
      nohup node "$STUBS_DIR/idle.js" >/dev/null 2>&1 < /dev/null &
    fi
    recorded_commit="$commit"
    [ ! -f "$STUB_STATE/daemon_lie" ] || recorded_commit="$(cat "$STUB_STATE/daemon_lie")"
    printf '%s %s\n' "$!" "$recorded_commit" > "$state"
    printf 'start commit=%s %s\n' "$commit" "$(env | grep -E '^(MULTICA_[A-Z0-9_]+_PATH|CODEX_HOME)=' | sort | tr '\n' ' ')" >> "$STUB_STATE/daemon-starts.log"
    echo "daemon started"
    ;;
  stop)
    if [ -f "$STUB_STATE/daemon_stop_fail" ] || [ -f "$STUB_STATE/daemon_stop_fail_${commit:0:7}" ]; then
      echo "refusing stub daemon stop" >&2
      exit 1
    fi
    if [ -f "$state" ]; then
      read -r pid _ < "$state"
      kill "$pid" 2>/dev/null || true
      rm -f "$state"
    fi
    ;;
  status)
    if [ -f "$state" ]; then
      read -r pid recorded < "$state"
      printf '{"status":"running","pid":%s,"cli_commit":"%s","active_task_count":%s}\n' "$pid" "$recorded" "$(active)"
    else
      printf '{"status":"stopped"}\n'
    fi
    ;;
esac
EOF

cat > "$tmp_dir/bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'go %s | GOPROXY=%s GOFLAGS=%s cwd=%s\n' "$*" "${GOPROXY-<unset>}" "${GOFLAGS-<unset>}" "$PWD" >> "$STUB_STATE/go.log"
flag_value() { local key=$1 flags=$2; sed -n "s/.*-X main\\.$key=\\([^ ]*\\).*/\\1/p" <<<"$flags"; }
case "${1:-}" in
  env) echo linux ;;
  build)
    shift
    ldflags="" out="" pkg=""
    while [ $# -gt 0 ]; do
      case "$1" in
        -ldflags) ldflags=$2; shift 2 ;;
        -o) out=$2; shift 2 ;;
        -trimpath) shift ;;
        *) pkg=$1; shift ;;
      esac
    done
    if [ -e "$STUB_STATE/go_build_fail" ]; then echo "stub compile error in $pkg" >&2; exit 1; fi
    mkdir -p "$(dirname "$out")"
    case "$pkg" in
      ./cmd/server) printf '#!/bin/sh\nexec node "%s/server.js" --commit "%s" "$@"\n' "$STUBS_DIR" "$(flag_value commit "$ldflags")" > "$out" ;;
      ./cmd/multica) printf '#!/bin/sh\nexec "%s/multica.sh" "%s" "$@"\n' "$STUBS_DIR" "$(flag_value buildCommit "$ldflags")" > "$out" ;;
      ./cmd/migrate) cp "$STUBS_DIR/migrate.sh" "$out" ;;
      *) echo "unexpected package $pkg" >&2; exit 1 ;;
    esac
    chmod +x "$out"
    ;;
  run)
    shift
    ldflags=""
    while [ $# -gt 0 ]; do
      case "$1" in -ldflags) ldflags=$2; shift 2 ;; *) break ;; esac
    done
    pkg=$1
    shift
    case "$pkg" in
      ./cmd/migrate) exec bash "$STUBS_DIR/migrate.sh" "$@" ;;
      ./cmd/server) exec node "$STUBS_DIR/server.js" --commit "$(flag_value commit "$ldflags")" ;;
      *) echo "unexpected package $pkg" >&2; exit 1 ;;
    esac
    ;;
  *) echo "unexpected go command: $*" >&2; exit 1 ;;
esac
EOF

cat > "$tmp_dir/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'pnpm %s | cwd=%s STANDALONE=%s ENV_FILE=%s DESKTOP_ENV_FILE=%s VSD=%s\n' "$*" "$PWD" "${STANDALONE:-}" \
  "${ENV_FILE-<unset>}" "${DESKTOP_ENV_FILE-<unset>}" "${npm_config_virtual_store_dir-<unset>}" >> "$STUB_STATE/pnpm.log"
case " $* " in
  *" install "*)
    if [ -e "$STUB_STATE/pnpm_install_fail" ]; then echo "ERR_PNPM_NO_OFFLINE_TARBALL" >&2; exit 1; fi
    mkdir -p node_modules
    ;;
  *" build "*)
    if [ "${STANDALONE:-}" = true ]; then
      tag="$(cat marker 2>/dev/null || true)"
      mkdir -p apps/web/.next/standalone/apps/web apps/web/.next/standalone/node_modules apps/web/.next/static/chunks
      printf 'process.env.WEB_TAG = "%s";\nrequire("%s/web.js");\n' "$tag" "$STUBS_DIR" > apps/web/.next/standalone/apps/web/server.js
      echo chunk > apps/web/.next/static/chunks/a.js
      echo dep > apps/web/.next/standalone/node_modules/dep.txt
    else
      mkdir -p apps/web/.next
      echo production > apps/web/.next/BUILD_ID
    fi
    ;;
  *" start "*)
    port=""
    while [ $# -gt 0 ]; do
      case "$1" in --port) port=$2; shift 2 ;; *) shift ;; esac
    done
    exec env PORT="$port" node "$STUBS_DIR/web.js"
    ;;
esac
EOF

cat > "$tmp_dir/bin/psql" <<'EOF'
#!/usr/bin/env bash
# Keeps databases as files under $STUB_STATE/pg; understands only the statements the tooling sends.
set -euo pipefail
sql=""
while [ $# -gt 0 ]; do
  case "$1" in -c|-tAc) sql=$2; shift 2 ;; *) shift ;; esac
done
pg="$STUB_STATE/pg"
printf '%s\n' "$sql" >> "$STUB_STATE/psql.log"
case "$sql" in
  *"FROM schema_migrations"*)
    [ -f "$pg/${PGDATABASE:-}.versions" ] || { echo "database ${PGDATABASE:-} does not exist" >&2; exit 2; }
    sort "$pg/$PGDATABASE.versions" ;;
  *"FROM pg_database"*)
    name="$(sed -n "s/.*datname='\\([^']*\\)'.*/\\1/p" <<<"$sql")"
    [ ! -f "$pg/$name.versions" ] || echo 1 ;;
  "CREATE DATABASE "*)
    name="$(sed -n 's/CREATE DATABASE "\([^"]*\)".*/\1/p' <<<"$sql")"
    : > "$pg/$name.versions"; : > "$pg/$name.rows" ;;
  "DROP DATABASE IF EXISTS "*)
    name="$(sed -n 's/DROP DATABASE IF EXISTS "\([^"]*\)".*/\1/p' <<<"$sql")"
    rm -f "$pg/$name.versions" "$pg/$name.rows" ;;
  *"RENAME TO"*)
    while IFS= read -r statement; do
      from="$(sed -n 's/ALTER DATABASE "\([^"]*\)" RENAME TO "\([^"]*\)"/\1/p' <<<"$statement")"
      to="$(sed -n 's/ALTER DATABASE "\([^"]*\)" RENAME TO "\([^"]*\)"/\2/p' <<<"$statement")"
      mv "$pg/$from.versions" "$pg/$to.versions"
      mv "$pg/$from.rows" "$pg/$to.rows"
    done < <(grep -oE 'ALTER DATABASE "[^"]+" RENAME TO "[^"]+"' <<<"$sql") ;;
  "SELECT 1") echo 1 ;;
esac
EOF

cat > "$tmp_dir/bin/pg_dump" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'pg_dump %s\n' "$*" >> "$STUB_STATE/pg_tools.log"
[ ! -e "$STUB_STATE/pg_dump_fail" ] || { echo "pg_dump: server version mismatch" >&2; exit 1; }
file=""
while [ $# -gt 0 ]; do
  case "$1" in --file) file=$2; shift 2 ;; *) shift ;; esac
done
pg="$STUB_STATE/pg"
# The backup is only a point-in-time snapshot if nothing writes after it. Both
# the pid file and the previously observed live api pid are checked so the test
# proves a real running api process was already dead before pg_dump ran.
api_pid="$(cat "${DOCK_TEST_STABLE_STATE_DIR}/api.pid" 2>/dev/null || true)"
watch_pid="$(cat "$STUB_STATE/watch_api_pid" 2>/dev/null || true)"
api_alive=false
[ -z "$api_pid" ] || ! kill -0 "$api_pid" 2>/dev/null || api_alive=true
watch_alive=false
[ -z "$watch_pid" ] || ! kill -0 "$watch_pid" 2>/dev/null || watch_alive=true
printf 'dump api_pid=%s api_alive=%s watch_pid=%s watch_alive=%s\n' "$api_pid" "$api_alive" "$watch_pid" "$watch_alive" >> "$STUB_STATE/pg_tools.log"
{ echo STUBDUMP; echo "--versions"; cat "$pg/$PGDATABASE.versions"; echo "--rows"; cat "$pg/$PGDATABASE.rows" 2>/dev/null || true; } > "$file"
EOF

cat > "$tmp_dir/bin/pg_restore" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'pg_restore %s\n' "$*" >> "$STUB_STATE/pg_tools.log"
if [ "$1" = --list ]; then
  # Mirrors postgresql-common's pg_wrapper, which falls back to an older
  # default cluster when pg_restore is invoked without the target PGPORT.
  [ "${PGPORT:-}" = 5999 ] || { echo "pg_restore: wrong PGPORT (${PGPORT:-unset})" >&2; exit 1; }
  head -1 "$2" | grep -qx STUBDUMP
  exit $?
fi
dump="${*: -1}"
db=""
while [ $# -gt 0 ]; do
  case "$1" in --dbname) db=$2; shift 2 ;; *) shift ;; esac
done
pg="$STUB_STATE/pg"
sed -n '/^--versions$/,/^--rows$/p' "$dump" | sed '1d;$d' > "$pg/$db.versions"
sed -n '/^--rows$/,$p' "$dump" | sed '1d' > "$pg/$db.rows"
EOF
chmod +x "$tmp_dir"/bin/* "$STUBS_DIR"/*.sh
export PATH="$tmp_dir/bin:$PATH"

# --------------------------------------------------------------- fixtures ---

free_port() { node -e 'const s=require("net").createServer();s.listen(0,()=>{console.log(s.address().port);s.close()})'; }

backend_port="$(free_port)"
frontend_port="$(free_port)"
stable_db=multica_stable_test
stable_env="$runtime/config/development.env"
stable_checkout="$tmp_dir/stable"
mkdir -p "$stable_checkout/scripts"
cp "$root_dir/scripts/dev-env.sh" "$root_dir/scripts/local-env.sh" "$root_dir/scripts/init-worktree-env.sh" "$stable_checkout/scripts/"
cp "$root_dir/Makefile" "$stable_checkout/Makefile"
cat > "$stable_env" <<EOF
APP_ENV=development
MULTICA_ALLOW_PROCESS_DUMP=true
POSTGRES_DB=$stable_db
DATABASE_URL=postgres://stable_user:secretpw@127.0.0.1:5999/$stable_db?sslmode=disable
PORT=$backend_port
FRONTEND_PORT=$frontend_port
JWT_SECRET=stable-jwt-secret-value
LOCAL_UPLOAD_DIR=\${AGENTRELAYDOCK_RUNTIME_HOME}/data/uploads
LOCAL_UPLOAD_BASE_URL=http://localhost:\${PORT}
EOF
chmod 600 "$stable_env"
printf '001_init\n002_users\n' > "$STUB_STATE/pg/$stable_db.versions"
echo row-seed > "$STUB_STATE/pg/$stable_db.rows"

mkdir -p "$runtime/dev/envs/stable-960/logs" "$runtime/profiles/stable-test"
smoke_secret_token="stub-smoke-secret-token-9f8e7d"
printf '{"token":"%s","workspace_id":"ws-stable-test"}\n' "$smoke_secret_token" > "$runtime/profiles/stable-test/config.json"
chmod 600 "$runtime/profiles/stable-test/config.json"
export DOCK_TEST_STABLE_STATE_DIR="$runtime/dev/envs/stable-960"
{
  printf 'NAME=stable-960\n'
  printf 'DIR=%q\n' "$stable_checkout"
  printf 'CREATED_AT=2026-01-01T00:00:00Z\nOWNER=human\nTTL_HOURS=0\nEXPIRES_AT=\n'
  printf 'ENV_FILE=%q\n' "$stable_env"
  printf 'OFFSET=960\nBACKEND_PORT=%s\nFRONTEND_PORT=%s\nCOLLAB_PORT=%s\n' "$backend_port" "$frontend_port" "$(free_port)"
  printf 'DB_NAME=%s\n' "$stable_db"
  printf 'DATABASE_URL=%q\n' "postgres://stable_user:secretpw@127.0.0.1:5999/$stable_db?sslmode=disable"
  printf 'PROFILE=stable-test\n'
  printf 'WORKSPACES_ROOT=%q\n' "$runtime/workspaces/stable-test"
  printf 'DESKTOP_RENDERER_PORT=%s\nDESKTOP_APP_SUFFIX=stable-960\n' "$(free_port)"
} > "$runtime/dev/envs/stable-960/manifest.env"
manifest_sum="$(cksum < "$runtime/dev/envs/stable-960/manifest.env")"
stable_env_sum="$(cksum < "$stable_env")"

src="$tmp_dir/src"
mkdir -p "$src/server/migrations" "$src/scripts" "$src/apps/web/public"
cp "$root_dir/scripts/local-env.sh" "$src/scripts/local-env.sh"
printf 'lock\n' > "$src/pnpm-lock.yaml"
printf 'sum\n' > "$src/server/go.sum"
printf 'licence\n' > "$src/LICENSE"
printf 'notice\n' > "$src/NOTICE"
printf 'asset\n' > "$src/apps/web/public/x.txt"
git -C "$src" init -q -b main

# commit_src LABEL [VERSION...]: one commit that adds the migrations and tags the web build.
commit_src() {
  local label=$1 version
  shift
  printf '%s\n' "$label" > "$src/marker"
  for version in "$@"; do
    printf 'SELECT 1;\n' > "$src/server/migrations/$version.up.sql"
    printf 'SELECT 1;\n' > "$src/server/migrations/$version.down.sql"
  done
  git -C "$src" add -A
  git -C "$src" commit -q -m "release $label"
}

out="$tmp_dir/out"
engine() { bash "$root_dir/scripts/dock-engine.sh" "$@"; }

state_versions() { sort "$STUB_STATE/pg/$1.versions" | tr '\n' ' ' | sed 's/ $//'; }
api_commit_now() { json_get "$(local_curl -sf --max-time 3 "http://localhost:$backend_port/health")" commit; }
json_get() { node -e 'let v=JSON.parse(process.argv[1]);for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }
manifest_value() { json_get "$(cat "$1/manifest.json")" "$2"; }
current_id() { basename "$(readlink "$runtime/releases/current")"; }
previous_id() { basename "$(readlink "$runtime/releases/previous" 2>/dev/null)" 2>/dev/null || true; }
daemon_json() { cat "$STUB_STATE/daemon/stable-test" 2>/dev/null; }
daemon_commit_now() { awk '{print $2}' "$STUB_STATE/daemon/stable-test"; }
release_dir_of() { printf '%s/releases/%s' "$runtime" "$1"; }
backup_count() { ls "$runtime/backups"/*.dump 2>/dev/null | wc -l | tr -d ' '; }
latest_backup() { ls -t "$runtime/backups"/*.dump | head -1; }
assert_stable_files_untouched() {
  [ "$(cksum < "$stable_env")" = "$stable_env_sum" ] || fail "$1: the stable env file was rewritten"
  [ "$(cksum < "$runtime/dev/envs/stable-960/manifest.env")" = "$manifest_sum" ] || fail "$1: the stable manifest was rewritten"
}
assert_no_secret() {
  ! grep -rFq -- secretpw "$out" || fail "$1: the database password reached the output"
  ! grep -Fq -- secretpw "$STUB_STATE/pg_tools.log" 2>/dev/null || fail "$1: the database password reached a tool's argv"
  ! grep -rFq -- "$smoke_secret_token" "$out" || fail "$1: the profile token reached the output"
  ! grep -Fq -- "$smoke_secret_token" "$STUB_STATE/api-starts.log" 2>/dev/null || fail "$1: the profile token reached api-starts.log"
  ! grep -Fq -- "$smoke_secret_token" "$STUB_STATE/daemon-starts.log" 2>/dev/null || fail "$1: the profile token reached daemon-starts.log"
  ! grep -Fq -- "$smoke_secret_token" "$runtime/releases/promotions.log" 2>/dev/null || fail "$1: the profile token reached promotions.log"
}

# ------------------------------------------------------------- release build ---

commit_src A 001_init 002_users 003_teams
commit_a="$(git -C "$src" rev-parse HEAD)"
short_a="$(git -C "$src" rev-parse --short HEAD)"

# A build error leaves nothing behind: no release directory, no half-built tree.
touch "$STUB_STATE/go_build_fail"
status=0
engine release build --source "$src" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "release build succeeded although go build failed"
require_contains "$out" "go build server failed"
[ -z "$(ls -A "$runtime/releases" 2>/dev/null | grep -v '^\.engine' || true)" ] || fail "a failed build left $(ls -A "$runtime/releases")"
rm -f "$STUB_STATE/go_build_fail"

# A release comes from a commit, not from whatever is in the working tree.
printf 'edit\n' >> "$src/marker"
status=0
engine release build --source "$src" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "release build accepted a dirty checkout"
require_contains "$out" "uncommitted changes"
git -C "$src" checkout -q -- marker

: > "$STUB_STATE/go.log"
engine release build --source "$src" > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "release build failed"; }
release_a="$(tail -1 "$out")"
[ -d "$release_a" ] || fail "release build did not print the release directory"
[ "$(dirname "$release_a")" = "$runtime/releases" ] || fail "release $release_a is outside the releases directory"
for binary in server multica migrate; do
  [ -x "$release_a/bin/$binary" ] || fail "release has no executable bin/$binary"
done
[ "$(manifest_value "$release_a" commit)" = "$commit_a" ] || fail "manifest commit is not the built commit"
[ "$(manifest_value "$release_a" short_commit)" = "$short_a" ] || fail "manifest short_commit is wrong"
[ "$(manifest_value "$release_a" migration_head)" = 003_teams ] || fail "manifest migration_head = $(manifest_value "$release_a" migration_head)"
[ "$(manifest_value "$release_a" source_dir)" = "$src" ] || fail "manifest source_dir is wrong"
[ -n "$(manifest_value "$release_a" version)" ] && [ -n "$(manifest_value "$release_a" built_at)" ] || fail "manifest lacks version or built_at"
[[ "$(manifest_value "$release_a" lock_hash)" =~ ^[0-9a-f]{64}$ ]] || fail "manifest lock_hash is not a sha256"
for version in 001_init 002_users 003_teams; do
  [ -f "$release_a/migrations/$version.up.sql" ] || fail "release lacks migrations/$version.up.sql"
done
[ -f "$release_a/web/apps/web/server.js" ] || fail "release has no web/apps/web/server.js"
[ -f "$release_a/web/apps/web/.next/static/chunks/a.js" ] || fail "release web lacks .next/static"
[ -f "$release_a/web/apps/web/public/x.txt" ] || fail "release web lacks public/"
[ -f "$release_a/web/LICENSE" ] && [ -f "$release_a/web/NOTICE" ] || fail "release web lacks LICENSE/NOTICE"
[ -f "$release_a/web/node_modules/dep.txt" ] || fail "release web lacks the traced node_modules"
version_a="$(manifest_value "$release_a" version)"
[[ "$version_a" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-[0-9]+-g[0-9a-f]+ ]] || fail "manifest version '$version_a' is not git-describe format"
for flag in "-X main.commit=$short_a" "-X main.buildCommit=$commit_a" "-X main.version=$version_a" "-X main.date="; do
  grep -Fq -- "$flag" "$STUB_STATE/go.log" || fail "go build was not given $flag"
done
grep -Eq -- '-X main\.version=v[0-9]+\.[0-9]+\.[0-9]+-[0-9]+-g[0-9a-f]+' "$STUB_STATE/go.log" || fail "go build main.version is not git-describe format"
grep -Fq 'GOPROXY=off' "$STUB_STATE/go.log" || fail "go build was allowed to download modules"
grep -Fq 'install --offline --frozen-lockfile' "$STUB_STATE/pnpm.log" || fail "web dependencies were not installed offline from the lockfile"
grep -Fq 'STANDALONE=true' "$STUB_STATE/pnpm.log" || fail "web was not built with STANDALONE=true"
grep -q 'VSD=<unset>' "$STUB_STATE/pnpm.log" || fail "the web build inherited the stable pnpm virtual store"
[ ! -e "$runtime/releases/current" ] || fail "building a release moved the current link"
ls -d "$runtime/releases"/.build-* >/dev/null 2>&1 && fail "a finished build left its work directory"
echo "✓ release build produces a self-contained release and fails closed"

# -------------------------------------------------------- first promotion (A) ---

printf 'MULTICA_CLAUDE_PATH=%s/fake-claude\n' "$tmp_dir" > "$tmp_dir/daemon.env"
export DOCK_DAEMON_ENV_FILE="$tmp_dir/daemon.env"
export ENV_FILE="$stable_env"
DOCK_DAEMON=on engine release promote "$(basename "$release_a")" > "$out" 2>&1 \
  || { sed 's/^/  /' "$out" >&2; fail "first promote failed"; }
require_contains "$out" "$(basename "$release_a") is the current release"
assert_no_secret "first promote"
assert_stable_files_untouched "first promote"
[ "$(current_id)" = "$(basename "$release_a")" ] || fail "current does not point at the promoted release"
[ -z "$(previous_id)" ] || fail "the first promote created a previous link"
[ "$(api_commit_now)" = "$short_a" ] || fail "api reports $(api_commit_now), want $short_a"
[ "$(daemon_commit_now)" = "$commit_a" ] || fail "daemon runs $(daemon_commit_now), want $commit_a"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] || fail "web does not answer 200"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "migrations were not applied: $(state_versions "$stable_db")"
[ "$(backup_count)" = 1 ] || fail "promote took $(backup_count) backups, want 1"
backup_a="$(latest_backup)"
[ "$(tr '\n' ' ' < "$backup_a.migrations" | sed 's/ $//')" = "001_init 002_users" ] || fail "backup recorded $(cat "$backup_a.migrations")"
[ "$(file_mode "$backup_a")" = 600 ] || fail "backup is readable beyond its owner"
grep -Fq "exe=$release_a/bin/migrate" "$STUB_STATE/migrate.log" || fail "migrations ran from $(tail -1 "$STUB_STATE/migrate.log"), not the new release's bin/migrate"
grep -Fq "dir=$release_a/migrations" "$STUB_STATE/migrate.log" || fail "migrate used a migrations directory other than the release's"
api_start="$(tail -1 "$STUB_STATE/api-starts.log")"
[ "$(json_get "$api_start" cwd)" = "$release_a" ] || fail "api runs in $(json_get "$api_start" cwd), not its release"
[ "$(json_get "$api_start" port)" = "$backend_port" ] || fail "api listens on the wrong port"
[ "$(json_get "$api_start" database)" = "$stable_db" ] || fail "api uses database $(json_get "$api_start" database)"
[ "$(json_get "$api_start" upload_dir)" = "$runtime/data/uploads" ] || fail "api upload dir is $(json_get "$api_start" upload_dir)"
[ "$(json_get "$api_start" jwt_secret_set)" = true ] || fail "api did not receive the stable env file"
web_start="$(tail -1 "$STUB_STATE/web-starts.log")"
[ "$(json_get "$web_start" cwd)" = "$release_a/web" ] || fail "web runs in $(json_get "$web_start" cwd)"
[ "$(json_get "$web_start" remote_api_url)" = "http://localhost:$backend_port" ] || fail "web proxies to $(json_get "$web_start" remote_api_url)"
[ "$(json_get "$web_start" port)" = "$frontend_port" ] || fail "web listens on the wrong port"
[ "$(json_get "$web_start" node_env)" = production ] || fail "web is not in production mode"
grep -Fq "MULTICA_CLAUDE_PATH=$tmp_dir/fake-claude" "$STUB_STATE/daemon-starts.log" || fail "the daemon env file was not applied"
grep -Fq " ok " "$runtime/releases/promotions.log" || fail "promotions.log lacks the promotion"

engine release status > "$out" 2>&1 || fail "release status failed"
require_contains "$out" "current   $(basename "$release_a")"
require_contains "$out" "drift     none"
engine release status --json > "$out" 2>&1 || fail "release status --json failed"
[ "$(json_get "$(cat "$out")" current.commit)" = "$commit_a" ] || fail "status json current.commit is wrong"
[ "$(json_get "$(cat "$out")" components.api.commit)" = "$short_a" ] || fail "status json api commit is wrong"
[ "$(json_get "$(cat "$out")" components.daemon.commit)" = "$commit_a" ] || fail "status json daemon commit is wrong"
[ "$(json_get "$(cat "$out")" drift.detected)" = false ] || fail "status reports drift on a clean promote"
[ -n "$(json_get "$(cat "$out")" components.api.pid)" ] && [ -n "$(json_get "$(cat "$out")" components.web.pid)" ] || fail "status lacks pids"
assert_no_secret "status"
echo "✓ promote runs the new release end to end and release status agrees"

# -------------------------------------------------- backup under a stopped stack ---

# The dump is taken after the old api is stopped: a write it still accepted
# after the dump would be rolled away by the restore, after the client had been
# told it succeeded.
dump_line="$(grep '^dump ' "$STUB_STATE/pg_tools.log" | tail -1)"
case "$dump_line" in
  *"api_alive=false"*) ;;
  *) fail "the backup ran while the old api was serving writes ($dump_line)" ;;
esac
echo "✓ the pre-upgrade backup is taken with the api stopped"

# ------------------------------------------------------ promote B: the drain ---

commit_src B 004_billing
commit_b="$(git -C "$src" rev-parse HEAD)"
short_b="$(git -C "$src" rev-parse --short HEAD)"
engine release build --source "$src" > "$out" 2>&1 || fail "build of B failed"
release_b="$(tail -1 "$out")"
id_b="$(basename "$release_b")"

# Active tasks that never finish stop the promote before anything is touched.
echo 2 > "$STUB_STATE/active_tasks"
backups_before="$(backup_count)"
status=0
engine release promote "$id_b" --drain-timeout 2 > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "promote went ahead with active tasks"
require_contains "$out" "active task(s) did not finish"
require_contains "$out" "Aborted before touching anything"
[ "$(current_id)" = "$(basename "$release_a")" ] || fail "an aborted drain moved current"
[ "$(api_commit_now)" = "$short_a" ] || fail "an aborted drain restarted the api"
[ "$(backup_count)" = "$backups_before" ] || fail "an aborted drain took a backup"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "an aborted drain migrated"

# A failing pre-upgrade backup aborts before touching migrations or links and
# brings the old stack back cleanly.
echo 0 > "$STUB_STATE/active_tasks"
live_a_pid="$(cat "$DOCK_TEST_STABLE_STATE_DIR/api.pid" 2>/dev/null || true)"
[ -n "$live_a_pid" ] && kill -0 "$live_a_pid" 2>/dev/null || fail "expected running api pid before pg_dump_fail test"
touch "$STUB_STATE/pg_dump_fail"
status=0
engine release promote "$id_b" > "$out" 2>&1 || status=$?
rm -f "$STUB_STATE/pg_dump_fail"
[ "$status" -ne 0 ] || fail "promote went ahead when pg_dump failed"
require_contains "$out" "pre-upgrade backup"
require_contains "$out" "failed and was rolled back"
[ "$(current_id)" = "$(basename "$release_a")" ] || fail "failed backup moved current"
[ "$(api_commit_now)" = "$short_a" ] || fail "failed backup did not restart the old api"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "failed backup migrated"

# Tasks that finish while it waits let it proceed; the carried daemon env must
# survive the restart although the operator file is gone.
live_a_pid="$(cat "$DOCK_TEST_STABLE_STATE_DIR/api.pid" 2>/dev/null || true)"
[ -n "$live_a_pid" ] && kill -0 "$live_a_pid" 2>/dev/null || fail "expected running api pid before promote B"
printf '%s\n' "$live_a_pid" > "$STUB_STATE/watch_api_pid"
rm -f "$DOCK_DAEMON_ENV_FILE"
echo 2 > "$STUB_STATE/active_tasks"
(sleep 2; echo 0 > "$STUB_STATE/active_tasks") &
engine release promote "$id_b" --drain-timeout 20 > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "promote after the drain failed"; }
wait
require_contains "$out" "waiting for"
require_contains "$out" "$id_b is the current release"
dump_line="$(grep '^dump ' "$STUB_STATE/pg_tools.log" | tail -1)"
case "$dump_line" in
  *"api_alive=false watch_pid=$live_a_pid watch_alive=false"*) ;;
  *) fail "promote B did not prove old api pid=$live_a_pid was stopped before dump ($dump_line)" ;;
esac
rm -f "$STUB_STATE/watch_api_pid"
[ "$(current_id)" = "$id_b" ] && [ "$(previous_id)" = "$(basename "$release_a")" ] || fail "links are $(current_id)/$(previous_id) after promoting B"
[ "$(api_commit_now)" = "$short_b" ] || fail "api reports $(api_commit_now), want $short_b"
[ "$(daemon_commit_now)" = "$commit_b" ] || fail "daemon runs $(daemon_commit_now), want $commit_b"
b_api_pid="$(cat "$DOCK_TEST_STABLE_STATE_DIR/api.pid")"
post_code="$(local_curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$backend_port/api/issues" || true)"
[ "$post_code" = 201 ] || fail "writes stayed blocked after promote B gates passed (HTTP $post_code)"
[ "$(cat "$DOCK_TEST_STABLE_STATE_DIR/api.pid")" = "$b_api_pid" ] || fail "api restarted after lifting the gate lock"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams 004_billing" ] || fail "B's migration was not applied"
[ "$(backup_count)" = 2 ] || fail "promote B took $(( $(backup_count) - 1 )) new backups, want 1"
backup_b="$(latest_backup)"
[ "$(tr '\n' ' ' < "$backup_b.migrations" | sed 's/ $//')" = "001_init 002_users 003_teams" ] || fail "B's backup recorded $(cat "$backup_b.migrations")"
[ "$(tail -1 "$STUB_STATE/daemon-starts.log" | grep -c "MULTICA_CLAUDE_PATH=$tmp_dir/fake-claude")" = 1 ] || fail "the daemon lost its runtime selection across the restart"
! pgrep -f "$release_a/web" >/dev/null 2>&1 || true
assert_no_secret "promote B"
assert_stable_files_untouched "promote B"
echo "✓ promote waits for the daemon to drain and keeps its runtime selection"

# --------------------------------------------- failure: gate, schema changed ---

commit_src C 005_audit
short_c="$(git -C "$src" rev-parse --short HEAD)"
engine release build --source "$src" > "$out" 2>&1 || fail "build of C failed"
id_c="$(basename "$(tail -1 "$out")")"
echo "deadbee" > "$STUB_STATE/api_lie_$short_c"
before_rows="$(cat "$STUB_STATE/pg/$stable_db.rows")"
status=0
engine release promote "$id_c" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "promote succeeded although the api reported another commit"
require_contains "$out" "gate failed: api /health reports commit $short_c"
require_contains "$out" "restoring the pre-upgrade backup"
require_contains "$out" "failed and was rolled back"
assert_no_secret "failed gate"
[ "$(current_id)" = "$id_b" ] && [ "$(previous_id)" = "$(basename "$release_a")" ] || fail "links are $(current_id)/$(previous_id) after the failed promote of C"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams 004_billing" ] || fail "the database was not restored: $(state_versions "$stable_db")"
[ "$(cat "$STUB_STATE/pg/$stable_db.rows")" = "$before_rows" ] || fail "the restored database lost or gained rows"
ls "$STUB_STATE/pg"/"${stable_db}"_aside_*.versions >/dev/null 2>&1 || fail "the replaced database was not kept aside"
grep -Fq '005_audit' "$STUB_STATE"/pg/"${stable_db}"_aside_*.versions || fail "the aside database is not the failed upgrade's"
[ "$(api_commit_now)" = "$short_b" ] || fail "the old api was not restarted (reports $(api_commit_now))"
[ "$(daemon_commit_now)" = "$commit_b" ] || fail "the old daemon was not restarted"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] || fail "the old web was not restarted"
grep -Fq " failed " "$runtime/releases/promotions.log" || fail "promotions.log does not record the failure"
engine release status --json > "$out" 2>&1
[ "$(json_get "$(cat "$out")" drift.detected)" = false ] || fail "drift after a rolled-back promote: $(json_get "$(cat "$out")" drift.reason)"
rm -f "$STUB_STATE/api_lie_$short_c"
echo "✓ a failed health gate rolls back the stack and restores the pre-upgrade database"

# ------------------------------- failure: migration dies half way, with --force ---

commit_src D 006_reports 007_exports
short_d="$(git -C "$src" rev-parse --short HEAD)"
engine release build --source "$src" > "$out" 2>&1 || fail "build of D failed"
id_d="$(basename "$(tail -1 "$out")")"
echo 1 > "$STUB_STATE/migrate_fail_after"
echo 2 > "$STUB_STATE/active_tasks"
status=0
engine release promote "$id_d" --force --drain-timeout 1 > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "promote succeeded although a migration failed"
require_contains "$out" "--force interrupts them"
require_contains "$out" "Migration failed"
require_contains "$out" "restoring the pre-upgrade backup"
[ "$(current_id)" = "$id_b" ] || fail "current moved although the migration failed"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams 004_billing" ] || fail "a half-applied migration was not undone: $(state_versions "$stable_db")"
[ "$(api_commit_now)" = "$short_b" ] || fail "the old api was not restarted after the migration failure"
rm -f "$STUB_STATE/migrate_fail_after"
echo 0 > "$STUB_STATE/active_tasks"
echo "✓ a half-applied migration is undone from the backup, and --force proceeds past active tasks"

# ------------------- failure: web gate with an unchanged schema keeps the data ---

# E is built from B's commit on a side branch, so its migrations are the ones the
# database already has: the only thing that can fail is code.
git -C "$src" checkout -q -b code-only "$commit_b"
commit_src E
short_e="$(git -C "$src" rev-parse --short HEAD)"
engine release build --source "$src" > "$out" 2>&1 || fail "build of E failed"
git -C "$src" checkout -q main
id_e="$(basename "$(tail -1 "$out")")"
[ "$(manifest_value "$(tail -1 "$out")" migration_head)" = 004_billing ] || fail "E was supposed to change code only"
echo 503 > "$STUB_STATE/web_status_E"
psql_before="$(wc -l < "$STUB_STATE/psql.log")"
rows_before_e="$(cat "$STUB_STATE/pg/$stable_db.rows")"
probe_out="$tmp_dir/gate-write-probe"
: > "$probe_out"
(
  deadline=$(( $(date +%s) + 15 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if [ "$(api_commit_now 2>/dev/null || true)" = "$short_e" ]; then
      write_code="$(local_curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$backend_port/api/issues" || true)"
      claim_code="$(local_curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$backend_port/api/daemon/tasks/claim" || true)"
      printf 'write=%s claim=%s\n' "$write_code" "$claim_code" > "$probe_out"
      exit 0
    fi
    sleep 0.2
  done
  echo "write=timeout claim=timeout" > "$probe_out"
) &
probe_pid=$!
status=0
engine release promote "$id_e" > "$out" 2>&1 || status=$?
wait "$probe_pid" || true
[ "$status" -ne 0 ] || fail "promote succeeded although web answered 503"
require_contains "$out" "gate failed: web answers HTTP 200"
require_contains "$out" "schema_migrations is unchanged"
[ "$(cat "$probe_out")" = "write=503 claim=503" ] || fail "writes were not isolated during health gates: $(cat "$probe_out")"
[ "$(tail -1 "$STUB_STATE/api-sigterm.log" 2>/dev/null || true)" = "$short_e lock_exists=true" ] || fail "gate lock was removed before the doomed api stopped: $(tail -1 "$STUB_STATE/api-sigterm.log" 2>/dev/null || true)"
[ "$(cat "$STUB_STATE/pg/$stable_db.rows")" = "$rows_before_e" ] || fail "a write leaked into the database during the failing gate"
! tail -n +"$((psql_before + 1))" "$STUB_STATE/psql.log" | grep -q 'CREATE DATABASE' || fail "a code-only failure restored the database"
[ "$(current_id)" = "$id_b" ] && [ "$(api_commit_now)" = "$short_b" ] || fail "the old release was not brought back after the web failure"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] || fail "the old web is not serving after the rollback"
rm -f "$STUB_STATE/web_status_E"
echo "✓ a failed gate with an unchanged schema leaves the database alone and isolates writes during gates"

# When stop_stack fails during rollback, the gate lock file stays on disk for
# any lingering component, while the recovered old api starts unlocked.
echo "wrong-commit" > "$STUB_STATE/daemon_lie"
touch "$STUB_STATE/daemon_stop_fail_$short_e"
status=0
engine release promote "$id_e" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "promote succeeded although daemon reported wrong commit"
require_contains "$out" "kept $runtime/releases/.promote-gate.lock because a failed component could not be stopped"
[ -f "$runtime/releases/.promote-gate.lock" ] || fail "engine_unlock deleted the gate lock after stop_stack failed"
[ "$(api_commit_now)" = "$short_b" ] || fail "the old api did not restart after stop_stack partial failure"
recovered_post="$(local_curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$backend_port/api/issues" || true)"
[ "$recovered_post" = 201 ] || fail "recovered old api inherited MULTICA_GATE_LOCK_FILE (HTTP $recovered_post)"
rm -f "$STUB_STATE/daemon_stop_fail_$short_e" "$STUB_STATE/daemon_lie" "$runtime/releases/.promote-gate.lock"
"$release_b/bin/multica" daemon stop --force --profile stable-test >/dev/null 2>&1 || true
MULTICA_CLAUDE_PATH="$tmp_dir/fake-claude" "$release_b/bin/multica" daemon start --profile stable-test >/dev/null 2>&1
echo "✓ partial stop_stack rollback preserves the gate lock on disk without locking the recovered api"

# ---------------------------------------------------- business smoke gate ---

assert_smoke_rollback() {
  local label=$1 expected_detail=$2
  local status=0
  engine release promote "$id_e" > "$out" 2>&1 || status=$?
  [ "$status" -ne 0 ] || fail "$label: promote unexpectedly succeeded"
  require_contains "$out" "gate failed: business smoke checks pass"
  require_contains "$out" "$expected_detail"
  require_contains "$out" "failed and was rolled back"
  assert_no_secret "$label"
  [ "$(current_id)" = "$id_b" ] && [ "$(previous_id)" = "$(basename "$release_a")" ] \
    || fail "$label: links are $(current_id)/$(previous_id) after rollback"
  [ "$(api_commit_now)" = "$short_b" ] || fail "$label: old api did not restart (got $(api_commit_now))"
  [ "$(daemon_commit_now)" = "$commit_b" ] || fail "$label: old daemon did not restart"
  [ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] \
    || fail "$label: old web did not restart"
  [ "$(tail -1 "$STUB_STATE/api-sigterm.log" 2>/dev/null || true)" = "$short_e lock_exists=true" ] \
    || fail "$label: gate lock was removed before the doomed api stopped"
}

echo 401 > "$STUB_STATE/smoke_me_status_$short_e"
assert_smoke_rollback "smoke /api/me 401" "GET api /api/me returned HTTP 401"
rm -f "$STUB_STATE/smoke_me_status_$short_e"

echo 500 > "$STUB_STATE/smoke_me_status_$short_e"
assert_smoke_rollback "smoke /api/me 500" "GET api /api/me returned HTTP 500"
rm -f "$STUB_STATE/smoke_me_status_$short_e"

echo 500 > "$STUB_STATE/smoke_relays_status_$short_e"
assert_smoke_rollback "smoke relays 500" "GET api /api/workspaces/ws-stable-test/relays returned HTTP 500"
rm -f "$STUB_STATE/smoke_relays_status_$short_e"

printf '{not-json' > "$STUB_STATE/smoke_relays_body_$short_e"
assert_smoke_rollback "smoke relays invalid JSON" "returned invalid JSON"
rm -f "$STUB_STATE/smoke_relays_body_$short_e"

printf '{"relays":"nope"}' > "$STUB_STATE/smoke_relays_body_$short_e"
assert_smoke_rollback "smoke relays missing array" "missing relays array"
rm -f "$STUB_STATE/smoke_relays_body_$short_e"

echo 500 > "$STUB_STATE/web_me_status_E"
assert_smoke_rollback "smoke web proxy /api/me 500" "GET web /api/me returned HTTP 500"
rm -f "$STUB_STATE/web_me_status_E"

echo 500 > "$STUB_STATE/web_issues_status_E"
assert_smoke_rollback "smoke web /stable-ws/issues 500" "GET web /stable-ws/issues returned HTTP 500"
rm -f "$STUB_STATE/web_issues_status_E"

printf '<html><body>__next_error__</body></html>' > "$STUB_STATE/web_issues_body_E"
assert_smoke_rollback "smoke web /stable-ws/issues __next_error__" "contains __next_error__"
rm -f "$STUB_STATE/web_issues_body_E"

printf '<html><body>Application error: a client-side exception has occurred</body></html>' > "$STUB_STATE/web_issues_body_E"
assert_smoke_rollback "smoke web /stable-ws/issues Application error" "contains Application error"
rm -f "$STUB_STATE/web_issues_body_E"

# Missing profile config fails closed instead of silently skipping the smoke gate.
mv "$runtime/profiles/stable-test/config.json" "$tmp_dir/config.json.bak"
status=0
engine release promote "$id_e" > "$out" 2>&1 || status=$?
mv "$tmp_dir/config.json.bak" "$runtime/profiles/stable-test/config.json"
[ "$status" -ne 0 ] || fail "smoke missing config: promote unexpectedly succeeded"
require_contains "$out" "profile config unreadable"
require_contains "$out" "failed and was rolled back"
assert_no_secret "smoke missing config"
[ "$(current_id)" = "$id_b" ] && [ "$(api_commit_now)" = "$short_b" ] \
  || fail "smoke missing config: old release was not restored"

# Explicit opt-out via DOCK_SMOKE_GATE=off bypasses the business smoke gate.
echo 500 > "$STUB_STATE/smoke_me_status_$short_e"
DOCK_SMOKE_GATE=off engine release promote "$id_e" > "$out" 2>&1 \
  || { sed 's/^/  /' "$out" >&2; fail "DOCK_SMOKE_GATE=off promote failed"; }
require_contains "$out" "business smoke gate disabled (DOCK_SMOKE_GATE=off)"
require_contains "$out" "$id_e is the current release"
assert_no_secret "DOCK_SMOKE_GATE=off"
[ "$(current_id)" = "$id_e" ] && [ "$(api_commit_now)" = "$short_e" ] \
  || fail "DOCK_SMOKE_GATE=off did not promote E"
rm -f "$STUB_STATE/smoke_me_status_$short_e"
engine release rollback > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "rollback from E back to B failed"; }
[ "$(current_id)" = "$id_b" ] && [ "$(previous_id)" = "$id_e" ] \
  || fail "rollback from E left links $(current_id)/$(previous_id)"
# Restore previous -> release_a so the manual rollback checks below start from B/A.
ln -sfn "$(basename "$release_a")" "$runtime/releases/previous"
echo "✓ business smoke gate rolls back on API/proxy/web failures without leaking tokens and supports DOCK_SMOKE_GATE=off"

# ------------------------------------------------------------ manual rollback ---

# An unreadable backup is refused before anything is stopped.
status=0
engine release rollback --restore-db "$tmp_dir/missing.dump" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "rollback accepted a missing backup"
require_contains "$out" "does not exist"
[ "$(api_commit_now)" = "$short_b" ] || fail "a refused rollback stopped the stack"

engine release rollback > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "rollback failed"; }
require_contains "$out" "Only the code goes back"
require_contains "$out" "$(basename "$release_a") is the current release again"
[ "$(current_id)" = "$(basename "$release_a")" ] && [ "$(previous_id)" = "$id_b" ] || fail "rollback links are $(current_id)/$(previous_id)"
[ "$(api_commit_now)" = "$short_a" ] || fail "rollback left the api on $(api_commit_now)"
[ "$(daemon_commit_now)" = "$commit_a" ] || fail "rollback left the daemon on $(daemon_commit_now)"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams 004_billing" ] || fail "a code-only rollback touched the database"
assert_no_secret "rollback"

# Going forward again, then back with the snapshot taken before B.
DOCK_DAEMON=auto engine release promote "$id_b" > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "re-promote of B failed"; }
[ "$(current_id)" = "$id_b" ] || fail "re-promote did not select B"
engine release rollback --restore-db "$backup_b" > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "rollback with --restore-db failed"; }
require_contains "$out" "restored $stable_db from $backup_b"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "--restore-db left $(state_versions "$stable_db")"
[ "$(api_commit_now)" = "$short_a" ] || fail "rollback with --restore-db left the api on $(api_commit_now)"
echo "✓ rollback returns to the previous release and restores data only when asked"

# -------------------------------------------------- release stop / start ---

stop_start_backups_before="$(backup_count)"
stop_start_versions_before="$(state_versions "$stable_db")"
stop_start_current_before="$(current_id)"
engine release stop > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "release stop failed"; }
require_contains "$out" "preserving database and releases/current"
[ "$(current_id)" = "$stop_start_current_before" ] || fail "release stop changed releases/current"
[ "$(state_versions "$stable_db")" = "$stop_start_versions_before" ] || fail "release stop altered database versions"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$backend_port/health" || true)" != 200 ] || fail "release stop left api running"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/" || true)" != 200 ] || fail "release stop left web running"
[ ! -f "$STUB_STATE/daemon/stable-test" ] || fail "release stop left daemon running"
assert_no_secret "release stop"

# release start brings api/web/daemon back from releases/current without
# taking a backup, running migrations, or re-promoting.
engine release start > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "release start failed"; }
require_contains "$out" "started from $stop_start_current_before"
require_contains "$out" "business smoke checks pass"
[ "$(current_id)" = "$stop_start_current_before" ] || fail "release start moved releases/current"
[ "$(api_commit_now)" = "$short_a" ] || fail "release start brought up api commit $(api_commit_now), want $short_a"
[ "$(daemon_commit_now)" = "$commit_a" ] || fail "release start brought up daemon commit $(daemon_commit_now), want $commit_a"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] || fail "release start did not bring up web"
[ "$(backup_count)" = "$stop_start_backups_before" ] || fail "release start unexpectedly took a backup"
[ "$(state_versions "$stable_db")" = "$stop_start_versions_before" ] || fail "release start unexpectedly changed database versions"
assert_no_secret "release start"

# Second release start is idempotent.
engine release start > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "idempotent release start failed"; }
require_contains "$out" "is already running"

# Reject unknown flags and missing current link.
status=0
engine release start --bogus > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "release start accepted unknown flag"
status=0
engine release stop --bogus > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "release stop accepted unknown flag"
rm -f "$runtime/releases/current"
status=0
engine release start > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "release start succeeded without releases/current"
require_contains "$out" "no current release"
ln -sfn "$stop_start_current_before" "$runtime/releases/current"
echo "✓ release stop and release start preserve DB/current and recover the stack idempotently"

# ----------------------------------------------------- drift and mutual exclusion ---

web_pid="$(lsof -nP -iTCP:"$frontend_port" -sTCP:LISTEN -t | head -1)"
kill "$web_pid"
sleep 1
engine release status --json > "$out" 2>&1
[ "$(json_get "$(cat "$out")" drift.detected)" = true ] || fail "status did not report the stopped web as drift"
require_contains "$out" "web answers HTTP"

mkdir "$runtime/releases/.engine.lock"
sleep 30 &
holder=$!
echo "$holder" > "$runtime/releases/.engine.lock/pid"
status=0
engine release promote "$id_b" > "$out" 2>&1 || status=$?
kill "$holder" 2>/dev/null || true
rm -rf "$runtime/releases/.engine.lock"
[ "$status" -ne 0 ] || fail "promote ran while another release operation held the lock"
require_contains "$out" "Another release operation"
echo "✓ status reports drift and promote is mutually exclusive"

# ------------------------------------------- a link that cannot be swapped rolls back ---

# `mv -fT` is what makes the swap atomic, and `ln -sfn` is its fallback; when
# both fail (a busy link on a mounted filesystem) the swap used to die under
# `set -e` and leave the stack stopped with the database migrated. The promote
# must roll that back instead.
mkdir -p "$tmp_dir/bin-real"
for tool in ln mv; do
  real="$(command -v "$tool")"
  cp "$real" "$tmp_dir/bin-real/$tool" 2>/dev/null || true
  cat > "$tmp_dir/bin/$tool" <<EOF2
#!/usr/bin/env bash
last="\${*: -1}"
if [ -e "$STUB_STATE/link_swap_fail" ] && [[ "\$last" == */current ]]; then
  echo "$tool: cannot replace \$last" >&2
  exit 1
fi
exec "$tmp_dir/bin-real/$tool" "\$@"
EOF2
  chmod +x "$tmp_dir/bin/$tool"
done
touch "$STUB_STATE/link_swap_fail"
commit_src F 008_linkfail
engine release build --source "$src" > "$out" 2>&1 || fail "build of F failed"
id_f="$(basename "$(tail -1 "$out")")"
status=0
engine release promote "$id_f" > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "promote succeeded although the current link could not be swapped"
require_contains "$out" "failed and was rolled back"
# The last rollback left A current and B previous; the failed promote must not
# move either of them.
[ "$(current_id)" = "$(basename "$release_a")" ] && [ "$(previous_id)" = "$id_b" ] || fail "a failed link swap left links $(current_id)/$(previous_id)"
[ "$(api_commit_now)" = "$short_a" ] || fail "a failed link swap left the api on $(api_commit_now)"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$frontend_port/")" = 200 ] || fail "a failed link swap left the web down"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "a failed link swap left the database migrated: $(state_versions "$stable_db")"
rm -f "$STUB_STATE/link_swap_fail"
echo "✓ a link that cannot be swapped rolls the promote back"

# --------------------------------------------- an identical commit is still drift ---

# A release built from the same commit as another has the same /health commit,
# so only the stamped release directory can tell them apart. If the stamp held
# the mutable `current` path, repointing the link would make the old process
# look correct.
running_id="$(current_id)"
twin_id="$(date -u +%Y%m%dT%H%M%SZ)-twin"
cp -a "$(release_dir_of "$running_id")" "$runtime/releases/$twin_id"
ln -sfn "$twin_id" "$runtime/releases/current"
engine release status --json > "$out" 2>&1 || fail "release status failed on the twin"
[ "$(json_get "$(cat "$out")" drift.detected)" = true ] || fail "an api running an identical commit from another release was not drift: $(json_get "$(cat "$out")" drift.reason)"
require_contains "$out" "does not run $twin_id/bin/server"
ln -sfn "$running_id" "$runtime/releases/current"
engine release status --json > "$out" 2>&1 || fail "release status failed after the link was restored"
[ "$(json_get "$(cat "$out")" drift.detected)" = false ] || fail "drift stayed after the link was restored: $(json_get "$(cat "$out")" drift.reason)"
echo "✓ a process from another release of the same commit is reported as drift"

# --------------------------------------------------------------- the engine in a hostile shell ---

# Every call above ran with ENV_FILE exported. The stable files must be exactly as they were.
assert_stable_files_untouched "engine runs"
# Even when the caller only exempts 127.0.0.1 (omitting localhost), loopback
# probes to http://localhost must still bypass the proxy.
no_proxy=127.0.0.1 NO_PROXY=127.0.0.1 engine release status --json > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "release status failed with no_proxy=127.0.0.1"; }
[ "$(json_get "$(cat "$out")" drift.detected)" = false ] || fail "unexpected drift with no_proxy=127.0.0.1"
status=0
DOCK_STABLE_ENV="$tmp_dir/not-the-stable.env" engine release status > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "the engine managed an environment that does not own DOCK_STABLE_ENV"
require_contains "$out" "No registered environment owns the stable env file"
echo "✓ the engine ignores an exported ENV_FILE and refuses unknown stable env files"

# -------------------------------------------------------------------- sandbox ---

sandbox_repo="$tmp_dir/sandbox-repo"
mkdir -p "$sandbox_repo/scripts" "$sandbox_repo/server/migrations" "$sandbox_repo/apps/desktop"
cp "$root_dir/Makefile" "$sandbox_repo/Makefile"
cp "$root_dir/scripts/dev-env.sh" "$root_dir/scripts/local-env.sh" "$root_dir/scripts/init-worktree-env.sh" "$sandbox_repo/scripts/"
for version in 001_init 002_users; do printf 'SELECT 1;\n' > "$sandbox_repo/server/migrations/$version.up.sql"; done
touch "$sandbox_repo/apps/desktop/.gitkeep"
printf '.env*\nnode_modules/\n.next/\n' > "$sandbox_repo/.gitignore"
git -C "$sandbox_repo" init -q -b main
git -C "$sandbox_repo" add -A
git -C "$sandbox_repo" commit -q -m base
export DOCK_SANDBOX_REPO="$sandbox_repo"
sandbox_wt="$runtime/selfdev/worktrees/probe"

for bad in "../escape" "Upper" "-flag" ""; do
  status=0
  engine sandbox create "$bad" > "$out" 2>&1 || status=$?
  [ "$status" -ne 0 ] || fail "sandbox create accepted the name '$bad'"
done

: > "$STUB_STATE/pnpm.log"
export DESKTOP_ENV_FILE="$runtime/config/desktop.env" npm_config_virtual_store_dir="$runtime/dependencies"
engine sandbox create probe > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "sandbox create failed"; }
unset DESKTOP_ENV_FILE npm_config_virtual_store_dir
[ -d "$sandbox_wt" ] || fail "no worktree at $sandbox_wt"
[ "$(git -C "$sandbox_wt" rev-parse --abbrev-ref HEAD)" = selfdev/probe ] || fail "the sandbox is on $(git -C "$sandbox_wt" rev-parse --abbrev-ref HEAD)"
[ "$(git -C "$sandbox_wt" rev-parse HEAD)" = "$(git -C "$sandbox_repo" rev-parse main)" ] || fail "the sandbox did not start at main"
install_line="$(grep 'pnpm install' "$STUB_STATE/pnpm.log" | tail -1)"
for expected in "--offline" "--frozen-lockfile" "cwd=$sandbox_wt" "ENV_FILE=<unset>" "DESKTOP_ENV_FILE=<unset>" "VSD=<unset>"; do
  case "$install_line" in *"$expected"*) ;; *) fail "pnpm install ran as '$install_line', missing $expected" ;; esac
done
sandbox_env="$sandbox_wt/.env.worktree"
[ -f "$sandbox_env" ] && [ "$(file_mode "$sandbox_env")" = 600 ] || fail "the sandbox env file is missing or readable beyond its owner"
sandbox_db="$(sed -n 's/^POSTGRES_DB=//p' "$sandbox_env")"
[ -n "$sandbox_db" ] && [ "$sandbox_db" != "$stable_db" ] || fail "the sandbox database is '$sandbox_db'"
grep -Fq "/$sandbox_db?" "$sandbox_env" || fail "the sandbox DATABASE_URL does not name its own database"
! grep -Fq "$stable_db" "$sandbox_env" || fail "the sandbox env names the stable database"
! grep -Fq stable-jwt-secret-value "$sandbox_env" || fail "the sandbox env carries the stable JWT secret"
grep -Fxq 'MULTICA_ALLOW_PROCESS_DUMP=true' "$sandbox_env" || fail "the sandbox env did not inherit MULTICA_ALLOW_PROCESS_DUMP"
[ -z "$(git -C "$sandbox_wt" status --porcelain)" ] || fail "creating a sandbox dirtied its worktree"

status=0
engine sandbox create probe > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "sandbox create replaced an existing sandbox"
require_contains "$out" "already exists"

# The stable shell exports its env file; the sandbox must not adopt it.
engine sandbox up probe --components api,web > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "sandbox up failed"; }
# dev-env.sh may reallocate the slot on startup if the cksum-derived port was busy.
sandbox_db="$(sed -n 's/^POSTGRES_DB=//p' "$sandbox_env")"
[ -n "$sandbox_db" ] && [ "$sandbox_db" != "$stable_db" ] || fail "sandbox up rewrote database to '$sandbox_db'"
assert_no_secret "sandbox up"
assert_stable_files_untouched "sandbox up"
# Probed directly, with the test's own hostile proxy removed: this reads the
# registry, it does not exercise the engine's loopback exemption.
sandbox_status="$(cd "$sandbox_wt" && env -u ENV_FILE -u http_proxy -u https_proxy -u all_proxy \
  -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY \
  MULTICA_DEV_HOME="$runtime/dev" MULTICA_DEV_PROFILES_HOME="$runtime/profiles" bash scripts/dev-env.sh status --json)"
[ "$(json_get "$sandbox_status" database)" = "$sandbox_db" ] || fail "the sandbox registered database $(json_get "$sandbox_status" database)"
[ "$(json_get "$sandbox_status" backend_port)" != "$backend_port" ] || fail "the sandbox took the stable backend port"
[ "$(json_get "$sandbox_status" frontend_port)" != "$frontend_port" ] || fail "the sandbox took the stable frontend port"
[ "$(json_get "$sandbox_status" profile)" != stable-test ] || fail "the sandbox took the stable profile"
[ "$(json_get "$sandbox_status" env_file)" = .env.worktree ] || fail "the sandbox env file is $(json_get "$sandbox_status" env_file)"
[ "$(json_get "$sandbox_status" components.api.state)" = running ] || fail "the sandbox api is not running"
[ "$(json_get "$sandbox_status" components.web.state)" = running ] || fail "the sandbox web is not running"
[ "$(state_versions "$sandbox_db")" = "001_init 002_users" ] || fail "the sandbox database is not freshly migrated: $(state_versions "$sandbox_db")"
[ "$(state_versions "$stable_db")" = "001_init 002_users 003_teams" ] || fail "the sandbox changed the stable database"
[ "$(api_commit_now)" = "$short_a" ] || fail "the sandbox disturbed the stable api"

engine sandbox status probe > "$out" 2>&1 || fail "sandbox status failed"
require_contains "$out" "selfdev/probe"
engine sandbox test probe > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "sandbox test failed"; }
require_contains "$out" "is not the stable one"
require_contains "$out" "passed its smoke checks"
engine sandbox test probe -- sh -c 'printf "%s" "$PORT"' > "$out" 2>&1 || fail "sandbox test -- failed"
[ "$(cat "$out")" = "$(json_get "$sandbox_status" backend_port)" ] || fail "sandbox test -- ran with PORT=$(cat "$out"), not the sandbox's"

engine sandbox down probe > "$out" 2>&1 || fail "sandbox down failed"
[ "$(local_curl -s -o /dev/null -w '%{http_code}' "http://localhost:$(json_get "$sandbox_status" backend_port)/health" || true)" != 200 ] || fail "sandbox down left the api running"
[ "$(api_commit_now)" = "$short_a" ] || fail "sandbox down stopped the stable api"

# merge: refuses a dirty or diverged sandbox, never pushes.
echo change > "$sandbox_wt/feature.txt"
status=0
engine sandbox merge probe > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "merge accepted a dirty sandbox"
require_contains "$out" "uncommitted changes"
git -C "$sandbox_wt" add feature.txt
git -C "$sandbox_wt" commit -q -m "add feature"
main_before="$(git -C "$sandbox_repo" rev-parse main)"
git -C "$sandbox_repo" commit -q --allow-empty -m "main moves"
status=0
engine sandbox merge probe > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "merge accepted a sandbox that is not a fast-forward of main"
require_contains "$out" "Rebase it first"
git -C "$sandbox_wt" rebase -q main
status=0
engine sandbox merge probe < /dev/null > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "merge silently fast-forwarded an external checkout without --yes"
require_contains "$out" "$sandbox_repo"
require_contains "$out" "pass --yes"
[ "$(git -C "$sandbox_repo" rev-parse main)" != "$(git -C "$sandbox_wt" rev-parse HEAD)" ] || fail "refused merge still advanced main"
engine sandbox merge probe --yes > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "merge failed"; }
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$(git -C "$sandbox_wt" rev-parse HEAD)" ] || fail "main did not advance to the sandbox's commit"
[ -f "$sandbox_repo/feature.txt" ] || fail "the merge did not reach main's working tree"
[ -z "$(git -C "$sandbox_repo" remote)" ] || fail "the test repository unexpectedly has a remote"
# `push` as a git subcommand, not the word inside a message: "(not pushed)" is
# exactly the reassurance the merge prints.
if grep -En '^[^#]*\bgit\b[^#]*[[:space:]]push([[:space:];]|$)' "$root_dir/scripts/dock-engine.sh" >/dev/null; then
  fail "dock-engine.sh contains a git push"
fi

# destroy: environment, database, profile and worktree go; the stable ones stay.
engine sandbox destroy probe > "$out" 2>&1 || { sed 's/^/  /' "$out" >&2; fail "sandbox destroy failed"; }
[ ! -e "$sandbox_wt" ] || fail "destroy left the worktree"
[ ! -f "$STUB_STATE/pg/$sandbox_db.versions" ] || fail "destroy left the sandbox database"
[ -f "$STUB_STATE/pg/$stable_db.versions" ] || fail "destroy dropped the stable database"
[ -z "$(ls "$runtime/dev/envs" | grep -v '^stable-960$')" ] || fail "destroy left a registry entry: $(ls "$runtime/dev/envs")"
git -C "$sandbox_repo" show-ref --verify --quiet refs/heads/selfdev/probe && fail "destroy kept a merged branch"
assert_stable_files_untouched "sandbox destroy"

# An install that cannot be satisfied offline removes the half-made sandbox.
touch "$STUB_STATE/pnpm_install_fail"
status=0
engine sandbox create broken > "$out" 2>&1 || status=$?
rm -f "$STUB_STATE/pnpm_install_fail"
[ "$status" -ne 0 ] || fail "sandbox create succeeded although the offline install failed"
require_contains "$out" "Offline dependency install failed"
[ ! -e "$runtime/selfdev/worktrees/broken" ] || fail "a failed create left its worktree"
git -C "$sandbox_repo" show-ref --verify --quiet refs/heads/selfdev/broken && fail "a failed create left its branch"
echo "✓ sandboxes get their own worktree, database, ports and profile, and cannot reach the stable ones"

# --------------------------------------------------------------- selfdev ship ---

# Basic argument & preflight guards.
status=0
engine selfdev ship > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship succeeded without slugs"
require_contains "$out" "at least one sandbox slug"

status=0
engine selfdev ship dup dup --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted duplicate slugs"
require_contains "$out" "Duplicate sandbox slug"

status=0
engine selfdev ship nonexistent --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted a missing sandbox"
require_contains "$out" "does not exist"

status=0
engine selfdev ship ship-bad --drain-timeout abc --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted non-numeric --drain-timeout"
require_contains "$out" "number of seconds"

status=0
engine selfdev ship ship-bad --bogus > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted unknown flag"
require_contains "$out" "Unknown flag"

# 1. Single sandbox fast-forward pass-through (ignoring untracked runtime skill dir) + cleanup.
engine sandbox create ship-one --no-install > "$out" 2>&1 || fail "sandbox create ship-one failed"
ship_one_wt="$runtime/selfdev/worktrees/ship-one"
echo "one" > "$ship_one_wt/ship-one.txt"
git -C "$ship_one_wt" add ship-one.txt
git -C "$ship_one_wt" commit -q -m "ship one"
ship_one_sha="$(git -C "$ship_one_wt" rev-parse HEAD)"
# Runtime-injected untracked .agents/skills/multica-platform must be ignored.
mkdir -p "$ship_one_wt/.agents/skills/multica-platform"
echo "# skill" > "$ship_one_wt/.agents/skills/multica-platform/SKILL.md"

# Without --yes on non-interactive stdin, refuse before modifying main.
main_before_ship="$(git -C "$sandbox_repo" rev-parse main)"
status=0
engine selfdev ship ship-one --no-promote < /dev/null > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship proceeded without --yes on non-interactive stdin"
require_contains "$out" "pass --yes"
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$main_before_ship" ] || fail "refused ship moved main"

# Unrelated untracked file must still be rejected.
echo "stray" > "$ship_one_wt/stray.txt"
status=0
engine selfdev ship ship-one --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted stray untracked file"
require_contains "$out" "uncommitted changes"
rm -f "$ship_one_wt/stray.txt"

# Dirty main checkout must be rejected.
echo "dirty" > "$sandbox_repo/main-dirty.txt"
status=0
engine selfdev ship ship-one --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship accepted dirty main checkout"
require_contains "$out" "uncommitted changes"
rm -f "$sandbox_repo/main-dirty.txt"

engine selfdev ship ship-one --yes --no-promote --cleanup > "$out" 2>&1 \
  || { sed 's/^/  /' "$out" >&2; fail "single sandbox ship failed"; }
require_contains "$out" "(not pushed)"
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$ship_one_sha" ] || fail "main did not advance to ship-one"
[ -f "$sandbox_repo/ship-one.txt" ] || fail "ship-one.txt missing from main checkout"
[ ! -e "$ship_one_wt" ] || fail "cleanup left ship-one worktree"
git -C "$sandbox_repo" show-ref --verify --quiet refs/heads/selfdev/ship-one && fail "cleanup left selfdev/ship-one branch"

# Tracked modification inside .agents/skills/multica-platform/ must NOT be ignored.
engine sandbox create ship-skill-dirty --no-install > "$out" 2>&1 || fail "sandbox create ship-skill-dirty failed"
ship_skill_wt="$runtime/selfdev/worktrees/ship-skill-dirty"
mkdir -p "$ship_skill_wt/.agents/skills/multica-platform"
echo "v1" > "$ship_skill_wt/.agents/skills/multica-platform/SKILL.md"
git -C "$ship_skill_wt" add .agents/skills/multica-platform/SKILL.md
git -C "$ship_skill_wt" commit -q -m "track skill file"
echo "v2" > "$ship_skill_wt/.agents/skills/multica-platform/SKILL.md"
status=0
engine selfdev ship ship-skill-dirty --yes --no-promote > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship ignored tracked modification inside multica-platform skill dir"
require_contains "$out" "uncommitted changes"
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$ship_one_sha" ] || fail "tracked dirty skill check moved main"
engine sandbox destroy ship-skill-dirty --force --drop-branch > "$out" 2>&1 || fail "destroy ship-skill-dirty failed"

# 2. Multi-sandbox serial queue with automatic rebase onto main + cleanup.
# Also test deleting merged branches when DOCK_SANDBOX_REPO is not on main.
side_wt="$tmp_dir/side-wt"
git -C "$sandbox_repo" worktree add -q -b side-branch "$side_wt" main
engine sandbox create ship-a --no-install > "$out" 2>&1 || fail "sandbox create ship-a failed"
engine sandbox create ship-b --no-install > "$out" 2>&1 || fail "sandbox create ship-b failed"
ship_a_wt="$runtime/selfdev/worktrees/ship-a"
ship_b_wt="$runtime/selfdev/worktrees/ship-b"
echo "a" > "$ship_a_wt/a.txt"
git -C "$ship_a_wt" add a.txt
git -C "$ship_a_wt" commit -q -m "add a"
echo "b" > "$ship_b_wt/b.txt"
git -C "$ship_b_wt" add b.txt
git -C "$ship_b_wt" commit -q -m "add b"
mkdir -p "$ship_b_wt/.agents/skills/multica-platform"
echo "# skill" > "$ship_b_wt/.agents/skills/multica-platform/SKILL.md"

DOCK_SANDBOX_REPO="$side_wt" engine selfdev ship ship-a ship-b --yes --no-promote --cleanup > "$out" 2>&1 \
  || { sed 's/^/  /' "$out" >&2; fail "multi-sandbox ship failed"; }
git -C "$sandbox_repo" worktree remove --force "$side_wt"
git -C "$sandbox_repo" branch -D side-branch >/dev/null
require_contains "$out" "rebasing ship-b (selfdev/ship-b) onto main"
[ -f "$sandbox_repo/a.txt" ] && [ -f "$sandbox_repo/b.txt" ] || fail "multi-sandbox ship did not merge both commits"
[ -z "$(git -C "$sandbox_repo" rev-list --merges "$ship_one_sha..main")" ] || fail "multi-sandbox ship created a merge commit"
[ ! -e "$ship_a_wt" ] && [ ! -e "$ship_b_wt" ] || fail "cleanup left multi-sandbox worktrees"
git -C "$sandbox_repo" show-ref --verify --quiet refs/heads/selfdev/ship-a && fail "cleanup left selfdev/ship-a branch"
git -C "$sandbox_repo" show-ref --verify --quiet refs/heads/selfdev/ship-b && fail "cleanup left selfdev/ship-b branch"

# 3. Conflict during rebase auto-aborts and keeps main unpolluted (no cleanup).
echo "base" > "$sandbox_repo/shared.txt"
git -C "$sandbox_repo" add shared.txt
git -C "$sandbox_repo" commit -q -m "add shared base"
shared_base_sha="$(git -C "$sandbox_repo" rev-parse main)"

engine sandbox create ship-ok --no-install > "$out" 2>&1 || fail "sandbox create ship-ok failed"
engine sandbox create ship-conflict --no-install > "$out" 2>&1 || fail "sandbox create ship-conflict failed"
ship_ok_wt="$runtime/selfdev/worktrees/ship-ok"
ship_cf_wt="$runtime/selfdev/worktrees/ship-conflict"
echo "from ok" > "$ship_ok_wt/shared.txt"
git -C "$ship_ok_wt" add shared.txt
git -C "$ship_ok_wt" commit -q -m "ok edits shared"
ship_ok_sha="$(git -C "$ship_ok_wt" rev-parse HEAD)"
echo "from conflict" > "$ship_cf_wt/shared.txt"
git -C "$ship_cf_wt" add shared.txt
git -C "$ship_cf_wt" commit -q -m "conflict edits shared"
ship_cf_sha="$(git -C "$ship_cf_wt" rev-parse HEAD)"

status=0
engine selfdev ship ship-ok ship-conflict --yes --no-promote --cleanup > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "selfdev ship succeeded despite rebase conflict"
require_contains "$out" "Rebase conflict in sandbox 'ship-conflict'"
require_contains "$out" "aborted rebase"
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$ship_ok_sha" ] || fail "conflict polluted main (expected $ship_ok_sha)"
[ "$(cat "$sandbox_repo/shared.txt")" = "from ok" ] || fail "conflict corrupted shared.txt on main"
[ -z "$(git -C "$sandbox_repo" status --porcelain)" ] || fail "conflict dirtied main checkout"
[ "$(git -C "$ship_cf_wt" rev-parse HEAD)" = "$ship_cf_sha" ] || fail "conflict changed ship-conflict HEAD"
[ -z "$(git -C "$ship_cf_wt" status --porcelain)" ] || fail "conflict left ship-conflict dirty or mid-rebase"
[ -d "$ship_cf_wt" ] && [ -d "$ship_ok_wt" ] || fail "conflict prematurely ran cleanup"

# Single conflicting sandbox against an already-advanced main leaves main SHA untouched.
main_before_single_cf="$(git -C "$sandbox_repo" rev-parse main)"
status=0
engine selfdev ship ship-conflict --yes --no-promote --cleanup > "$out" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "single conflicting sandbox unexpectedly shipped"
require_contains "$out" "Rebase conflict in sandbox 'ship-conflict'"
[ "$(git -C "$sandbox_repo" rev-parse main)" = "$main_before_single_cf" ] || fail "single conflict moved main"
[ "$(git -C "$ship_cf_wt" rev-parse HEAD)" = "$ship_cf_sha" ] || fail "single conflict altered ship-conflict HEAD"
engine sandbox destroy ship-ok --force --drop-branch > "$out" 2>&1 || fail "destroy ship-ok failed"
engine sandbox destroy ship-conflict --force --drop-branch > "$out" 2>&1 || fail "destroy ship-conflict failed"

# 4. End-to-end release build -> promote -> status + cleanup gated on promote success.
old_sandbox_repo="$DOCK_SANDBOX_REPO"
ship_rel_repo="$tmp_dir/ship-rel-repo"
cp -a "$src" "$ship_rel_repo"
cp "$root_dir/scripts/init-worktree-env.sh" "$ship_rel_repo/scripts/"
printf '.env*\n' > "$ship_rel_repo/.gitignore"
git -C "$ship_rel_repo" add scripts/init-worktree-env.sh .gitignore
git -C "$ship_rel_repo" commit -q -m "ship test harness"
export DOCK_SANDBOX_REPO="$ship_rel_repo"
engine sandbox create ship-rel --no-install > "$out" 2>&1 || fail "sandbox create ship-rel failed"
ship_rel_wt="$runtime/selfdev/worktrees/ship-rel"
printf 'SHIPREL\n' > "$ship_rel_wt/marker"
git -C "$ship_rel_wt" add marker
git -C "$ship_rel_wt" commit -q -m "release SHIPREL"
ship_rel_sha="$(git -C "$ship_rel_wt" rev-parse HEAD)"
ship_rel_short="$(git -C "$ship_rel_wt" rev-parse --short HEAD)"

engine selfdev ship ship-rel --yes --cleanup > "$out" 2>&1 \
  || { sed 's/^/  /' "$out" >&2; fail "selfdev ship with promote failed"; }
require_contains "$out" "3/4 Release build, promote, status"
require_contains "$out" "is the current release"
require_contains "$out" "drift     none"
assert_no_secret "selfdev ship promote"
[ "$(git -C "$ship_rel_repo" rev-parse main)" = "$ship_rel_sha" ] || fail "selfdev ship promote did not advance main"
[ "$(api_commit_now)" = "$ship_rel_short" ] || fail "api reports $(api_commit_now), want $ship_rel_short"
[ ! -e "$ship_rel_wt" ] || fail "selfdev ship --cleanup left ship-rel worktree"
git -C "$ship_rel_repo" show-ref --verify --quiet refs/heads/selfdev/ship-rel && fail "selfdev ship --cleanup left selfdev/ship-rel branch"

# Failed promote rolls back and preserves the sandbox even when --cleanup is passed.
engine sandbox create ship-rel-fail --no-install > "$out" 2>&1 || fail "sandbox create ship-rel-fail failed"
ship_rel_fail_wt="$runtime/selfdev/worktrees/ship-rel-fail"
printf 'SHIPFAIL\n' > "$ship_rel_fail_wt/marker"
git -C "$ship_rel_fail_wt" add marker
git -C "$ship_rel_fail_wt" commit -q -m "release SHIPFAIL"
echo 503 > "$STUB_STATE/web_status_SHIPFAIL"
status=0
engine selfdev ship ship-rel-fail --yes --cleanup > "$out" 2>&1 || status=$?
rm -f "$STUB_STATE/web_status_SHIPFAIL"
[ "$status" -ne 0 ] || fail "selfdev ship succeeded despite failing promote gate"
require_contains "$out" "failed and was rolled back"
require_contains "$out" "sandboxes were kept"
[ "$(api_commit_now)" = "$ship_rel_short" ] || fail "failed ship promote did not roll back api"
[ -d "$ship_rel_fail_wt" ] || fail "failed ship promote deleted ship-rel-fail worktree"
git -C "$ship_rel_repo" show-ref --verify --quiet refs/heads/selfdev/ship-rel-fail || fail "failed ship promote deleted selfdev/ship-rel-fail branch"
engine sandbox destroy ship-rel-fail --force --drop-branch > "$out" 2>&1 || fail "destroy ship-rel-fail failed"

# ERR-trap-triggered promote failure (unswappable releases/current link) must
# still roll back and preserve the sandbox when invoked through selfdev ship.
engine sandbox create ship-rel-linkfail --no-install > "$out" 2>&1 || fail "sandbox create ship-rel-linkfail failed"
ship_rel_lf_wt="$runtime/selfdev/worktrees/ship-rel-linkfail"
printf 'SHIPLINKFAIL\n' > "$ship_rel_lf_wt/marker"
git -C "$ship_rel_lf_wt" add marker
git -C "$ship_rel_lf_wt" commit -q -m "release SHIPLINKFAIL"
prev_current_id="$(current_id)"
touch "$STUB_STATE/link_swap_fail"
status=0
engine selfdev ship ship-rel-linkfail --yes --cleanup > "$out" 2>&1 || status=$?
rm -f "$STUB_STATE/link_swap_fail"
[ "$status" -ne 0 ] || fail "selfdev ship succeeded although releases/current could not be swapped"
require_contains "$out" "unexpected error during the swap"
require_contains "$out" "failed and was rolled back"
require_contains "$out" "sandboxes were kept"
[ "$(current_id)" = "$prev_current_id" ] || fail "ERR-trap ship rollback moved current to $(current_id), want $prev_current_id"
[ "$(api_commit_now)" = "$ship_rel_short" ] || fail "ERR-trap ship rollback did not restore api (got $(api_commit_now), want $ship_rel_short)"
[ -d "$ship_rel_lf_wt" ] || fail "ERR-trap ship rollback deleted ship-rel-linkfail worktree"
git -C "$ship_rel_repo" show-ref --verify --quiet refs/heads/selfdev/ship-rel-linkfail || fail "ERR-trap ship rollback deleted selfdev/ship-rel-linkfail branch"
engine sandbox destroy ship-rel-linkfail --force --drop-branch > "$out" 2>&1 || fail "destroy ship-rel-linkfail failed"
export DOCK_SANDBOX_REPO="$old_sandbox_repo"
echo "✓ selfdev ship handles single/multi-sandbox rebase queues, conflict abort, promote gates and guarded cleanup"

# ------------------------------------------------- non-/proc (macOS/BSD) helpers ---

(
  # shellcheck source=scripts/dock-engine.sh
  . "$root_dir/scripts/dock-engine.sh"
  export DOCK_PROC_ROOT="$tmp_dir/no-proc"

  rel_root="$tmp_dir/macos-rel"
  rel_a="$rel_root/release a"
  rel_b="$rel_root/release b"
  rel_a_link="$rel_root/link-a"
  mkdir -p "$rel_a/bin" "$rel_a/web/apps/web" "$rel_a/web-other" "$rel_b/bin" "$rel_b/web"
  printf '#!/bin/sh\n' > "$rel_a/bin/server"
  printf '#!/bin/sh\n' > "$rel_b/bin/server"
  ln -s "$rel_a" "$rel_a_link"

  # 1. Real subprocess with symlinked DOCK_RELEASE_DIR (including a space)
  child_pid="$(DOCK_RELEASE_DIR="$rel_a_link" node -e '
    const cp = require("node:child_process");
    const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { stdio: "ignore", detached: true });
    process.stdout.write(String(c.pid));
    c.unref();
  ')"
  sleep 0.2
  trap 'kill "$child_pid" 2>/dev/null || true' EXIT
  process_belongs_to_release "$child_pid" "$rel_a" || fail "macOS branch failed to match symlinked DOCK_RELEASE_DIR"
  if process_belongs_to_release "$child_pid" "$rel_b"; then
    fail "macOS branch matched wrong release for DOCK_RELEASE_DIR"
  fi
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true

  # 2. Real subprocess matching only via lsof cwd=<release>/web
  child_pid="$(env -u DOCK_RELEASE_DIR node -e '
    const cp = require("node:child_process");
    const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { cwd: process.argv[1], stdio: "ignore", detached: true });
    process.stdout.write(String(c.pid));
    c.unref();
  ' "$rel_a/web")"
  sleep 0.2
  process_belongs_to_release "$child_pid" "$rel_a" || fail "macOS branch failed to match lsof cwd"
  if process_belongs_to_release "$child_pid" "$rel_b"; then
    fail "macOS branch matched wrong release for lsof cwd"
  fi
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true

  # 2b. Real subprocess with Next.js standalone cwd=<release>/web/apps/web
  child_pid="$(env -u DOCK_RELEASE_DIR node -e '
    const cp = require("node:child_process");
    const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { cwd: process.argv[1], stdio: "ignore", detached: true });
    process.stdout.write(String(c.pid));
    c.unref();
  ' "$rel_a/web/apps/web")"
  sleep 0.2
  process_belongs_to_release "$child_pid" "$rel_a" || fail "macOS branch failed to match standalone lsof cwd under web/"
  if process_belongs_to_release "$child_pid" "$rel_b"; then
    fail "macOS branch matched wrong release for standalone lsof cwd under web/"
  fi
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true

  # 2c. Sibling directory web-other must not match web/ prefix
  child_pid="$(env -u DOCK_RELEASE_DIR node -e '
    const cp = require("node:child_process");
    const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { cwd: process.argv[1], stdio: "ignore", detached: true });
    process.stdout.write(String(c.pid));
    c.unref();
  ' "$rel_a/web-other")"
  sleep 0.2
  if process_belongs_to_release "$child_pid" "$rel_a"; then
    fail "macOS branch matched sibling web-other directory as release web/"
  fi
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true

  # 3. Real subprocess allowlisted env capture without leaking secrets
  child_pid="$(env -i PATH="$PATH" \
    MULTICA_CLAUDE_PATH="$tmp_dir/my tools/claude" \
    MULTICA_CLAUDE_ARGS="--model opus --effort=high" \
    MULTICA_CODEX_MODEL="o3-pro" \
    MULTICA_XDCODE_ENDPOINT="http://127.0.0.1:9999/v1" \
    MULTICA_ALLOW_PROCESS_DUMP="true" \
    CODEX_HOME="$tmp_dir/codex" \
    XDCODE_HOME="$tmp_dir/xdcode" \
    JWT_SECRET="super-secret-jwt" \
    DATABASE_URL="postgres://user:pass@127.0.0.1/db" \
    TOKEN="raw-token-value" \
    MULTICA_TOKEN="mc-token-value" \
    node -e '
      const cp = require("node:child_process");
      const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { stdio: "ignore", detached: true });
      process.stdout.write(String(c.pid));
      c.unref();
    ')"
  sleep 0.2
  capture_daemon_env "$child_pid"
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true
  captured="$(printf '%s\n' "${DAEMON_CARRY_ENV[@]}")"
  for expected in \
    "MULTICA_CLAUDE_PATH=$tmp_dir/my tools/claude" \
    "MULTICA_CLAUDE_ARGS=--model opus --effort=high" \
    "MULTICA_CODEX_MODEL=o3-pro" \
    "MULTICA_XDCODE_ENDPOINT=http://127.0.0.1:9999/v1" \
    "MULTICA_ALLOW_PROCESS_DUMP=true" \
    "CODEX_HOME=$tmp_dir/codex" \
    "XDCODE_HOME=$tmp_dir/xdcode"; do
    printf '%s\n' "$captured" | grep -Fxq -- "$expected" || fail "macOS capture_daemon_env missed '$expected' (got: $captured)"
  done
  for secret in JWT_SECRET DATABASE_URL TOKEN MULTICA_TOKEN super-secret-jwt raw-token-value mc-token-value; do
    if printf '%s\n' "$captured" | grep -Fq -- "$secret"; then
      fail "macOS capture_daemon_env leaked '$secret'"
    fi
  done

  # 4. Deterministic hook tests for bin/server (txt & cmdline) and argv spoofing
  child_pid="$(node -e '
    const cp = require("node:child_process");
    const c = cp.spawn("node", ["-e", "setInterval(()=>{}, 10000)"], { stdio: "ignore", detached: true });
    process.stdout.write(String(c.pid));
    c.unref();
  ')"
  sleep 0.1
  process_ps_command() { printf '%s' "node wrapper.js DOCK_RELEASE_DIR=$rel_a MULTICA_CLAUDE_PATH=/from/argv"; }
  process_ps_eww() { printf '%s' "node wrapper.js DOCK_RELEASE_DIR=$rel_a MULTICA_CLAUDE_PATH=/from/argv DOCK_RELEASE_DIR=$rel_b JWT_SECRET=nope MULTICA_CLAUDE_PATH=/from/env"; }
  process_lsof_paths() { printf 'p%s\nfcwd\nn%s\nftxt\nn/usr/bin/node\n' "$1" "$rel_b"; }
  if process_belongs_to_release "$child_pid" "$rel_a"; then
    fail "macOS branch let argv spoof DOCK_RELEASE_DIR"
  fi
  process_belongs_to_release "$child_pid" "$rel_b" || fail "macOS branch failed to match hooked DOCK_RELEASE_DIR"
  capture_daemon_env "$child_pid"
  [ "${#DAEMON_CARRY_ENV[@]}" -eq 1 ] && [ "${DAEMON_CARRY_ENV[0]}" = "MULTICA_CLAUDE_PATH=/from/env" ] \
    || fail "macOS capture_daemon_env did not strip argv prefix (${DAEMON_CARRY_ENV[*]-})"

  # Empty or mismatched `ps ww` output must fail closed on env parsing (without breaking lsof).
  process_ps_command() { :; }
  process_ps_eww() { printf '%s' "node wrapper.js DOCK_RELEASE_DIR=$rel_a MULTICA_CLAUDE_PATH=/from/argv"; }
  process_lsof_paths() { printf 'p%s\nfcwd\nn%s/web\nftxt\nn/usr/bin/node\n' "$1" "$rel_b"; }
  if process_belongs_to_release "$child_pid" "$rel_a"; then
    fail "macOS branch parsed argv as DOCK_RELEASE_DIR when ps ww returned empty"
  fi
  process_belongs_to_release "$child_pid" "$rel_b" || fail "macOS branch broke lsof cwd fallback when ps ww returned empty"
  capture_daemon_env "$child_pid"
  [ "${#DAEMON_CARRY_ENV[@]}" -eq 0 ] \
    || fail "macOS capture_daemon_env extracted env when ps ww returned empty (${DAEMON_CARRY_ENV[*]-})"

  process_ps_command() { printf '%s' "other cmd"; }
  if process_belongs_to_release "$child_pid" "$rel_a"; then
    fail "macOS branch parsed argv as DOCK_RELEASE_DIR when ps ww prefix mismatched"
  fi
  capture_daemon_env "$child_pid"
  [ "${#DAEMON_CARRY_ENV[@]}" -eq 0 ] \
    || fail "macOS capture_daemon_env extracted env when ps ww prefix mismatched (${DAEMON_CARRY_ENV[*]-})"

  process_ps_command() { printf '%s' "node wrapper.js"; }
  process_ps_eww() { printf '%s' "node wrapper.js FOO=bar"; }
  process_lsof_paths() { printf 'p%s\nfcwd\nn%s\nftxt\nn%s/bin/server\n' "$1" "$tmp_dir" "$rel_a_link"; }
  process_belongs_to_release "$child_pid" "$rel_a" || fail "macOS branch failed to match symlinked lsof txt bin/server"
  if process_belongs_to_release "$child_pid" "$rel_b"; then
    fail "macOS branch matched wrong release for lsof txt"
  fi

  process_ps_command() { printf '%s' "$rel_a/bin/server --port 8080"; }
  process_ps_eww() { printf '%s' "$rel_a/bin/server --port 8080 FOO=bar"; }
  process_lsof_paths() { printf 'p%s\nfcwd\nn%s\nftxt\nn/bin/sh\n' "$1" "$tmp_dir"; }
  process_belongs_to_release "$child_pid" "$rel_a" || fail "macOS branch failed to match cmdline bin/server"
  if process_belongs_to_release "$child_pid" "$rel_b"; then
    fail "macOS branch matched wrong release for cmdline bin/server"
  fi
  kill "$child_pid" 2>/dev/null || true
  wait "$child_pid" 2>/dev/null || true
)
echo "✓ non-/proc (macOS/BSD) drift detection and daemon env capture verified"

# ------------------------------------ atomic destroy & daemon start failure ---

(
  # shellcheck source=scripts/dock-engine.sh
  . "$root_dir/scripts/dock-engine.sh"

  # 1. start_daemon_release must propagate non-zero exit status past `| sed`
  # and print the tail of daemon.log immediately for diagnostics.
  fail_rel="$tmp_dir/daemon-fail-rel"
  PROFILE="daemon-fail-test"
  DAEMON_ENV_FILE="$tmp_dir/no-daemon.env"
  DAEMON_CARRY_ENV=()
  CLEAN_ENV=(env)
  WORKSPACES_ROOT="$tmp_dir/workspaces"
  mkdir -p "$fail_rel/bin" "$MULTICA_DEV_PROFILES_HOME/$PROFILE"
  cat > "$fail_rel/bin/multica" <<'EOF'
#!/usr/bin/env bash
echo "daemon boom line" >&2
exit 42
EOF
  chmod +x "$fail_rel/bin/multica"
  printf 'old line\nlast fatal daemon log line\n' > "$MULTICA_DEV_PROFILES_HOME/$PROFILE/daemon.log"

  daemon_log_out="$tmp_dir/daemon-fail.out"
  set +e
  set +o pipefail
  start_daemon_release "$fail_rel" > "$daemon_log_out" 2>&1
  daemon_status=$?
  set -euo pipefail
  [ "$daemon_status" -eq 42 ] || fail "start_daemon_release masked exit status: got $daemon_status, want 42"
  require_contains "$daemon_log_out" "daemon start exited with status 42"
  require_contains "$daemon_log_out" "last fatal daemon log line"

  # 2. cmd_sandbox_destroy atomically moves worktree aside, prunes, cleans up in
  # the background without hanging caller pipes, and falls back when mv fails.
  destroy_repo="$tmp_dir/destroy-repo"
  destroy_wt_parent="$tmp_dir/destroy-wt"
  mkdir -p "$destroy_repo" "$destroy_wt_parent"
  git -C "$destroy_repo" init -q -b main
  git -C "$destroy_repo" config user.name test
  git -C "$destroy_repo" config user.email test@example.invalid
  echo init > "$destroy_repo/README.md"
  git -C "$destroy_repo" add README.md
  git -C "$destroy_repo" commit -q -m init

  wt_atomic="$destroy_wt_parent/atomic"
  git -C "$destroy_repo" worktree add -q -b selfdev/atomic "$wt_atomic" main
  env_name_for_dir() { return 1; }
  SANDBOX_REPO="$destroy_repo"
  MAIN_BRANCH="main"
  require_sandbox() {
    SANDBOX_SLUG="$1"
    SANDBOX_WT="$destroy_wt_parent/$1"
    SANDBOX_BRANCH="selfdev/$1"
  }
  destroy_log_out="$tmp_dir/destroy-atomic.out"
  destroy_out="$(cmd_sandbox_destroy atomic 2>&1)"
  printf '%s\n' "$destroy_out" > "$destroy_log_out"
  [ ! -e "$wt_atomic" ] || fail "atomic destroy left worktree path behind"
  ! git -C "$destroy_repo" worktree list --porcelain | grep -Fq "worktree $wt_atomic" || fail "atomic destroy did not prune worktree metadata"
  ! git -C "$destroy_repo" show-ref --verify --quiet refs/heads/selfdev/atomic || fail "atomic destroy kept merged branch"
  require_contains "$destroy_log_out" "sandbox atomic destroyed"
  waited=0
  while [ "$waited" -lt 20 ]; do
    ls -A "$destroy_wt_parent" | grep -q '^\.trash-atomic-' || break
    sleep 0.1
    waited=$((waited + 1))
  done
  if ls -A "$destroy_wt_parent" | grep -q '^\.trash-atomic-'; then
    fail "atomic destroy left trash directory behind"
  fi

  wt_fallback="$destroy_wt_parent/fallback"
  git -C "$destroy_repo" worktree add -q -b selfdev/fallback "$wt_fallback" main
  mv() { return 1; }
  cmd_sandbox_destroy fallback >/dev/null 2>&1 || fail "fallback destroy failed when mv failed"
  unset -f mv
  [ ! -e "$wt_fallback" ] || fail "fallback destroy left worktree path behind"
  ! git -C "$destroy_repo" show-ref --verify --quiet refs/heads/selfdev/fallback || fail "fallback destroy kept merged branch"
)
echo "✓ atomic sandbox destroy (with fallback) and fail-fast daemon start verified"

# ----------------------------------------------------------- nothing leaked out ---

[ ! -e "$HOME/.local/share/agentrelaydock" ] || fail "something wrote the default runtime home under HOME"
assert_stable_files_untouched "end of run"

echo "✓ dock-engine.sh release and sandbox behaviour verified"

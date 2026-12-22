#!/bin/bash
# Shared helpers for DevServer lifecycle, service, migration and backup scripts.
# Source this file: `source "$(dirname "$0")/_lib.sh"`

# ── Paths ─────────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
DS_LOG_DIR="${ROOT}/logs"
WORKER_DIR="${ROOT}/apps/worker"
WEB_DIR="${ROOT}/apps/web"
DOCKER_DIR="${ROOT}/docker"

mkdir -p "${DS_LOG_DIR}/tasks"

# ── Env ───────────────────────────────────────────────────────────────────────
if [[ -f "${ROOT}/.env" ]]; then
  set -a; source "${ROOT}/.env"; set +a
fi

WORKER_PORT="${WORKER_PORT:-8000}"
WEB_PORT="${WEB_PORT:-${PORT:-3200}}"
# Export so `npm run dev` / `node server.js` (server.ts) bind to it.
export WEB_PORT

# ── Output ────────────────────────────────────────────────────────────────────
red()    { printf '\033[31m%s\033[0m\n' "$*"; }
green()  { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
bold()   { printf '\033[1m%s\033[0m\n' "$*"; }

# ── Mode parsing ──────────────────────────────────────────────────────────────
# Usage: MODE="$(parse_mode "$@")"
parse_mode() {
  local mode="dev"
  for arg in "$@"; do
    case "$arg" in
      --dev)    mode="dev" ;;
      --prod)   mode="prod" ;;
      --docker) mode="docker" ;;
    esac
  done
  echo "$mode"
}

# ── OS detection ──────────────────────────────────────────────────────────────
OS_NAME="$(uname -s)"
IS_MACOS=0
IS_LINUX=0
case "$OS_NAME" in
  Darwin) IS_MACOS=1 ;;
  Linux)  IS_LINUX=1 ;;
esac

# ── Worker venv ───────────────────────────────────────────────────────────────
# The one Python the worker runs on (requires-python in apps/worker/pyproject.toml).
WORKER_PYTHON="3.14"

# Make sure apps/worker/.venv exists and runs WORKER_PYTHON. A venv made by
# another version cannot hold the worker's dependencies, so it is rebuilt.
ensure_worker_venv() {
  local venv="${WORKER_DIR}/.venv"
  if [[ -d "$venv" ]]; then
    if "${venv}/bin/python" -c "import sys; sys.exit('%d.%d' % sys.version_info[:2] != '${WORKER_PYTHON}')" 2>/dev/null; then
      return 0
    fi
    yellow "  Rebuilding the worker venv: it does not run Python ${WORKER_PYTHON}."
  else
    echo "  Creating Python ${WORKER_PYTHON} venv..."
  fi
  if command -v uv >/dev/null 2>&1; then
    (cd "${WORKER_DIR}" && uv venv --quiet --clear --python "${WORKER_PYTHON}")
  elif command -v "python${WORKER_PYTHON}" >/dev/null 2>&1; then
    "python${WORKER_PYTHON}" -m venv --clear "$venv"
  else
    red "Python ${WORKER_PYTHON} not found. Install it, or install uv (https://docs.astral.sh/uv), which downloads it."
    return 1
  fi
}

# ── Process / port helpers ────────────────────────────────────────────────────
is_running() {
  local pid_file="$1"
  [[ -f "$pid_file" ]] && kill -0 "$(cat "$pid_file" 2>/dev/null)" 2>/dev/null
}

# List PIDs listening on a TCP port (cross-platform: prefers lsof, falls back to ss).
pids_on_port() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN -t 2>/dev/null | sort -u
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | awk -v p=":${port} " '$0 ~ p { while (match($0, /pid=[0-9]+/)) { print substr($0, RSTART+4, RLENGTH-4); $0 = substr($0, RSTART+RLENGTH) } }' | sort -u
  fi
}

# True when PID belongs to THIS checkout: its command line names a path under
# the repo root (worker venv, web node_modules, --app-dir ...) or its working
# directory is inside the repo (`node server.js` run from apps/web). Anything
# else on our ports — Docker Desktop's port forwarder publishing a container,
# another checkout, an unrelated service — is not ours to kill.
DS_ROOT_REAL="$(cd "$ROOT" && pwd -P)"
is_devserver_pid() {
  local pid="$1" cmd cwd r
  cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  [[ -n "$cmd" ]] || return 1
  for r in "$ROOT" "$DS_ROOT_REAL"; do
    case "$cmd" in *"$r"/*) return 0 ;; esac
  done
  if [[ -e "/proc/${pid}/cwd" ]]; then
    cwd="$(readlink "/proc/${pid}/cwd" 2>/dev/null || true)"
  elif command -v lsof >/dev/null 2>&1; then
    cwd="$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)"
  else
    cwd=""
  fi
  [[ -n "$cwd" ]] || return 1
  for r in "$ROOT" "$DS_ROOT_REAL"; do
    case "$cwd" in "$r"|"$r"/*) return 0 ;; esac
  done
  return 1
}

# PIDs listening on a TCP port that belong to this checkout (see above).
devserver_pids_on_port() {
  local pid
  for pid in $(pids_on_port "$1"); do
    if is_devserver_pid "$pid"; then echo "$pid"; fi
  done
}

# Describe whatever holds a port, one "pid: command" line each — for messages.
describe_port_holders() {
  local pid
  for pid in $(pids_on_port "$1"); do
    printf '  pid %s: %s\n' "$pid" "$(ps -o command= -p "$pid" 2>/dev/null || echo '?')"
  done
}

# Kill the DevServer processes listening on the given TCP port (best-effort,
# no error if free). Foreign listeners are left alone, see is_devserver_pid.
kill_port() {
  local port="$1"
  local pids
  pids="$(devserver_pids_on_port "$port")"
  if [[ -n "$pids" ]]; then
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    sleep 1
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
}

port_busy() {
  local port="$1"
  # Prefer `ss` — it lists listeners across all users without sudo. `lsof`
  # without root only sees the caller's own sockets, which hides host
  # PostgreSQL (running as the `postgres` user) from our detection.
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk -v p=":${port}\$" '$4 ~ p { found=1 } END { exit !found }'
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
  else
    # Last-resort probe via bash TCP
    (exec 3<>/dev/tcp/127.0.0.1/"${port}") 2>/dev/null && exec 3<&- 3>&-
  fi
}

# Sweep stray devserver processes spawned from the project tree.
#
# Targets BINARY paths inside the worker venv and the web node_modules — not the
# broad "apps/" substring — so we don't accidentally match an unrelated shell
# whose command line happens to mention the project path (e.g. a `pgrep` test).
#
# Matches things like:
#   /home/serg/devserver/apps/worker/.venv/bin/python3 ... uvicorn ...
#   node /home/serg/devserver/apps/web/node_modules/.bin/tsx server.ts
#   node --require .../apps/web/node_modules/tsx/dist/preflight.cjs ...
#
# Portable across Linux (procps pgrep) and macOS (BSD pgrep): the patterns are
# literal substrings except for `\.` which is a literal dot in both BRE and ERE.
sweep_orphans() {
  local patterns=(
    "${WORKER_DIR}/\\.venv/bin"
    "${WEB_DIR}/node_modules"
  )
  local signal pids p
  for signal in TERM KILL; do
    pids=""
    for p in "${patterns[@]}"; do
      pids+=" $(pgrep -f "$p" 2>/dev/null | grep -vx "$$" || true)"
    done
    pids="$(echo "$pids" | tr ' ' '\n' | sort -u | grep -v '^$' || true)"
    [[ -z "$pids" ]] && return 0
    # shellcheck disable=SC2086
    kill -"${signal}" $pids 2>/dev/null || true
    sleep 1
  done
}

# ── PostgreSQL client dispatch ────────────────────────────────────────────────
# pg_cmd TOOL DBNAME [ARGS...] — run a PostgreSQL client tool (psql, pg_dump,
# pg_restore) against DBNAME the way the caller's MODE asks:
#   • MODE=docker       → inside the bundled ${PG_CONTAINER} container
#   • PGHOST+PGUSER set → over TCP with the PG* vars (.env)
#   • Linux             → peer auth as the postgres system user
#   • otherwise         → the current user (Homebrew PostgreSQL on macOS)
# stdin is passed through in every mode, so `pg_cmd psql db < file.sql` and
# `pg_cmd pg_restore db [flags] < dump` behave the same locally and in Docker.
pg_cmd() {
  local tool="$1" db="$2"
  shift 2
  if [[ "${MODE:-local}" == "docker" ]]; then
    docker exec -i "${PG_CONTAINER:-${DEVSERVER_STACK:-devserver}-postgres}" \
      "$tool" -U "${PGUSER:-devserver}" -d "$db" "$@"
  elif [[ -n "${PGHOST:-}" && -n "${PGUSER:-}" ]]; then
    PGPASSWORD="${PGPASSWORD:-}" "$tool" \
      -h "$PGHOST" -p "${PGPORT:-5432}" -U "$PGUSER" -d "$db" "$@"
  elif [[ "$IS_LINUX" == 1 ]]; then
    sudo -u postgres "$tool" -d "$db" "$@"
  else
    "$tool" -d "$db" "$@"
  fi
}

# ── Docker helpers ────────────────────────────────────────────────────────────
docker_running() {
  docker ps --format '{{.Names}}' 2>/dev/null \
    | grep -qxE "${DEVSERVER_STACK:-devserver}-(web|worker|postgres)"
}

# Decide whether to bring in the host-db override. Rules:
#   1. DEVSERVER_HOST_DB=1 forces host-db (explicit opt-in).
#   2. DEVSERVER_HOST_DB=0 forces bundled DB (explicit opt-out).
#   3. Otherwise, on Linux/macOS auto-detect: if something is already
#      listening on port 5432 on the host (not our own containers),
#      the bundled postgres would collide, so fall back to host-db.
#   4. Windows (Git Bash / WSL) always uses bundled.
docker_use_host_db() {
  case "${DEVSERVER_HOST_DB:-}" in
    1|true|yes) return 0 ;;
    0|false|no) return 1 ;;
  esac
  [[ "$IS_LINUX" == 1 || "$IS_MACOS" == 1 ]] || return 1
  local port="${PGPORT:-5432}"
  # Skip the detection if our own bundled-DB container is the one holding
  # the port — tearing down will free it and the user probably wants the
  # bundled DB back.
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "${DEVSERVER_STACK:-devserver}-postgres"; then
    return 1
  fi
  port_busy "$port"
}

# True when the docker topology is "worker on host": Postgres + web run in
# Docker and the worker runs as a host process. This is the DEFAULT. Set
# DEVSERVER_COMPOSE=all-in-docker to run the full bundled stack (worker in a
# container) instead.
docker_is_host_worker() {
  [[ "${DEVSERVER_COMPOSE:-host-worker}" != "all-in-docker" ]]
}

# Echoes the `-f` arguments for `docker compose`. Call sites use:
#   docker compose $(docker_compose_files) up -d --build
#
#   • host-worker (default) → the self-contained docker-compose.host-worker.yml
#     (Postgres + web only; no worker service). The host-db override is NOT
#     layered here — that override references the `worker` service, which this
#     file deliberately omits.
#   • all-in-docker         → docker-compose.yml, plus the host-db override
#     when appropriate.
docker_compose_files() {
  if docker_is_host_worker; then
    printf -- '-f %s ' "${DOCKER_DIR}/docker-compose.host-worker.yml"
    return
  fi
  printf -- '-f %s ' "${DOCKER_DIR}/docker-compose.yml"
  if [[ -f "${DOCKER_DIR}/docker-compose.host-db.yml" ]] && docker_use_host_db; then
    printf -- '-f %s ' "${DOCKER_DIR}/docker-compose.host-db.yml"
  fi
}

# Decide whether the bundled Postgres container should run. It should UNLESS
# the deployment points at a DB outside the container:
#   • host-worker topology  → bundled unless DEVSERVER_HOST_DB opts out
#   • all-in-docker topology → bundled unless docker_use_host_db() (env/autodetect)
# The Settings/Setup-wizard Database card writes DEVSERVER_HOST_DB=1 for the
# Host-OS / External modes, so selecting those there flows straight through.
docker_use_bundled_db() {
  if docker_is_host_worker; then
    case "${DEVSERVER_HOST_DB:-}" in
      1|true|yes) return 1 ;;
      *) return 0 ;;
    esac
  fi
  docker_use_host_db && return 1
  return 0
}

# Echoes `--profile bundled-db` when the bundled Postgres should start. The
# bundled postgres service is gated behind that compose profile.
docker_compose_profiles() {
  if docker_use_bundled_db; then
    printf -- '--profile bundled-db '
  fi
}

docker_down() {
  if docker_running; then
    echo "Stopping docker stack..."
    # Always enable the bundled-db profile on teardown so the postgres
    # container is removed even if it was started in a previous run whose
    # DB mode differed. Harmless when the service isn't present.
    # shellcheck disable=SC2046
    (cd "$DOCKER_DIR" && docker compose $(docker_compose_files) --profile bundled-db down) || return 1
    green "  Docker stack stopped"
  fi
}

# ── Host stop ─────────────────────────────────────────────────────────────────
# Tears down host worker + web exhaustively:
#   1. SIGTERM the tracked pid files
#   2. Free the dev ports (lsof/ss → kill)
#   3. Sweep any orphan spawned from the devserver tree (path-based)
#   4. Verify ports are actually free; SIGKILL anything still bound
stop_host() {
  local stopped=0

  # 1. Tracked pids
  for entry in "Worker:${DS_LOG_DIR}/worker.pid" "Web:${DS_LOG_DIR}/web.pid"; do
    local name="${entry%%:*}" pid_file="${entry#*:}"
    if [[ -f "$pid_file" ]]; then
      local pid; pid="$(cat "$pid_file" 2>/dev/null || true)"
      if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        green "  Stopped ${name} (pid ${pid})"
        stopped=1
      fi
      rm -f "$pid_file"
    fi
  done

  # 2 + 3. Always free ports and sweep orphans, regardless of pidfile state.
  #   The pidfile only tracks the immediate parent — `npm run dev` spawns
  #   `node tsx server.ts` which detaches and survives parent SIGTERM.
  if port_busy "$WORKER_PORT"; then kill_port "$WORKER_PORT"; stopped=1; fi
  if port_busy "$WEB_PORT";    then kill_port "$WEB_PORT";    stopped=1; fi
  if pgrep -f "${WORKER_DIR}/\\.venv/bin" >/dev/null 2>&1 \
     || pgrep -f "${WEB_DIR}/node_modules" >/dev/null 2>&1; then
    sweep_orphans
    stopped=1
  fi

  # 4. Verify. If anything is still bound, escalate to SIGKILL on the holders.
  local still_busy=0
  for port in "$WORKER_PORT" "$WEB_PORT"; do
    if port_busy "$port"; then
      local stragglers
      stragglers="$(devserver_pids_on_port "$port")"
      if [[ -n "$stragglers" ]]; then
        # shellcheck disable=SC2086
        kill -KILL $stragglers 2>/dev/null || true
        sleep 1
      fi
      port_busy "$port" && still_busy=1
    fi
  done

  if [[ "$still_busy" == 1 ]]; then
    red "Failed to free ports ${WORKER_PORT}/${WEB_PORT}. Holders (non-DevServer processes are never killed):"
    describe_port_holders "$WORKER_PORT"
    describe_port_holders "$WEB_PORT"
    return 1
  fi

  [[ "$stopped" == 1 ]] && green "Host processes stopped" || echo "No host processes were running"
  return 0
}

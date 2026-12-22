#!/bin/bash
# DevServer v2 — Local setup script
# Prerequisites: PostgreSQL 16+, Node.js 22+, Python 3.14
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
source "${SCRIPT_DIR}/_lib.sh"

echo "═══════════════════════════════════════════"
echo "  DevServer v2 — Local Setup"
echo "═══════════════════════════════════════════"

# --- Check prerequisites ---
echo ""
echo "Checking prerequisites..."

check_cmd() {
    if ! command -v "$1" &>/dev/null; then
        echo "  ✗ $1 not found. Please install $2"
        return 1
    fi
    echo "  ✓ $1 found: $(command -v "$1")"
}

# The worker runs on exactly one Python (WORKER_PYTHON in _lib.sh): a distro's
# default `python3` is often older, Homebrew's is often too new. uv downloads the
# right one; without uv it has to be installed. Checked here so it does not
# surface later as an opaque resolver error.
check_python() {
    if command -v uv &>/dev/null; then
        echo "  ✓ uv found: it provides Python ${WORKER_PYTHON}"
    elif command -v "python${WORKER_PYTHON}" &>/dev/null; then
        echo "  ✓ python found: $(command -v "python${WORKER_PYTHON}")"
    else
        echo "  ✗ Python ${WORKER_PYTHON} not found. Install it, or uv (https://docs.astral.sh/uv)"
        echo "    On Ubuntu/Debian: sudo add-apt-repository ppa:deadsnakes/ppa && sudo apt install python${WORKER_PYTHON}-venv"
        return 1
    fi
}

check_cmd node "Node.js 22+ (https://nodejs.org)" || exit 1
check_python || exit 1
check_cmd psql "PostgreSQL 16+ (https://postgresql.org)" || exit 1
check_cmd claude "Claude Code CLI (npm install -g @anthropic-ai/claude-code)" || true

# --- Environment ---
echo ""
if [[ ! -f "${PROJECT_ROOT}/.env" ]]; then
    echo "Creating .env from template..."
    cp "${PROJECT_ROOT}/config/.env.example" "${PROJECT_ROOT}/.env"
    echo "  ⚠  Edit .env with your credentials before continuing!"
    echo "     ${PROJECT_ROOT}/.env"
    exit 0
fi
echo "  ✓ .env exists"

# Load env
set -a
source "${PROJECT_ROOT}/.env"
set +a

# --- Database ---
echo ""
echo "Running database migrations..."
"${SCRIPT_DIR}/migrate.sh" local

# --- Python worker ---
echo ""
echo "Setting up Python worker..."
cd "${PROJECT_ROOT}/apps/worker"
ensure_worker_venv
if command -v uv &>/dev/null; then
    VIRTUAL_ENV="${WORKER_DIR}/.venv" uv pip install --quiet -e .
else
    .venv/bin/python -m pip install --quiet -e .
fi
echo "  ✓ Python worker dependencies installed"

# --- Next.js web ---
echo ""
echo "Setting up Next.js web app..."
cd "${PROJECT_ROOT}/apps/web"
npm install --prefer-offline
echo "  ✓ Web app dependencies installed"

# --- Runtime directories ---
mkdir -p "${PROJECT_ROOT}/worktrees" "${PROJECT_ROOT}/logs/tasks"

echo ""
echo "═══════════════════════════════════════════"
echo "  Setup complete!"
echo ""
echo "  Start the worker:"
echo "    cd apps/worker && source .venv/bin/activate"
echo "    PYTHONPATH=src uvicorn src.main:app --host 127.0.0.1 --port 8000"
echo ""
echo "  Start the web dashboard:"
echo "    cd apps/web && npm run dev"
echo ""
echo "  Dashboard: http://localhost:${WEB_PORT:-3200}"
echo "  Worker API: http://localhost:8000"
echo "═══════════════════════════════════════════"

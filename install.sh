#!/usr/bin/env bash
# SM Call & SMS Bridge — One-Liner Installer & Host Setup (Steelmoth Official Plugin #1)
#
# Usage (public repo):
#   curl -fsSL https://raw.githubusercontent.com/canarybuilds/SM-Call-SMS-Bridge/main/install.sh | bash
#
# Usage (private repo via GitHub CLI):
#   gh api repos/canarybuilds/SM-Call-SMS-Bridge/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
#
# Flags / env overrides:
#   --yes | NONINTERACTIVE=1     Accept defaults without prompting
#   --gpu | USE_GPU=1            Enable optional NVIDIA CUDA GPU compose overlay
#   --dir <path>                 Install directory (default: $HOME/sm-call-sms-bridge)
#   --port <port>                Bridge HTTP port (default: 8090)
#   BRIDGE_SHARED_SECRET=<hex>   Optional custom shared secret (auto-generated if omitted)

set -euo pipefail

REPO_SLUG="${STEELMOTH_BRIDGE_REPO:-canarybuilds/SM-Call-SMS-Bridge}"
REPO_URL="${STEELMOTH_BRIDGE_URL:-https://github.com/${REPO_SLUG}.git}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/sm-call-sms-bridge}"
NONINTERACTIVE="${NONINTERACTIVE:-0}"
USE_GPU="${USE_GPU:-0}"
BRIDGE_PORT_ARG="${BRIDGE_PORT:-}"
BRIDGE_SECRET_ARG="${BRIDGE_SHARED_SECRET:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) NONINTERACTIVE=1; shift ;;
    --gpu) USE_GPU=1; shift ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --port) BRIDGE_PORT_ARG="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

echo ""
echo "================================================================"
echo "  SM Call & SMS Bridge — Self-Hosted SIP Calls & SMS Installer"
echo "================================================================"
echo ""

# 1. Verify Docker + Compose (auto-use sudo if current user cannot access docker.sock)
if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is required. Install Docker first: https://docs.docker.com/engine/install/" >&2
  exit 1
fi
DOCKER_CMD=(docker)
if ! docker info >/dev/null 2>&1; then
  if command -v sudo >/dev/null 2>&1 && sudo docker info >/dev/null 2>&1; then
    echo "Note: current user is not in the 'docker' group — using 'sudo docker' for Docker commands."
    DOCKER_CMD=(sudo docker)
  else
    echo "Error: cannot connect to Docker daemon (unix:///var/run/docker.sock)." >&2
    echo "Fix: add your user to the docker group ('sudo usermod -aG docker \$USER' and re-login) or run with sudo." >&2
    exit 1
  fi
fi
if ! "${DOCKER_CMD[@]}" compose version >/dev/null 2>&1; then
  echo "Error: Docker Compose v2 ('docker compose') is required." >&2
  exit 1
fi

# 2. Resolve or clone repository
if [ -f "./docker-compose.yml" ] && [ -f "./scripts/init-env.sh" ] && [ -d "./bridge" ]; then
  TARGET_DIR="$(pwd)"
  echo "[1/4] Using existing Voice Bridge directory: ${TARGET_DIR}"
else
  TARGET_DIR="${INSTALL_DIR}"
  if [ -d "${TARGET_DIR}/.git" ]; then
    echo "[1/4] Updating existing checkout in ${TARGET_DIR}..."
    git -C "${TARGET_DIR}" pull --ff-only || true
  else
    echo "[1/4] Downloading Steelmoth Voice Bridge to ${TARGET_DIR}..."
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      gh repo clone "${REPO_SLUG}" "${TARGET_DIR}"
    elif command -v git >/dev/null 2>&1; then
      git clone "${REPO_URL}" "${TARGET_DIR}"
    else
      echo "Error: git (or gh CLI) is required to download ${REPO_SLUG}." >&2
      exit 1
    fi
  fi
fi

cd "${TARGET_DIR}"

# 3. Interactive host-level setup (only when a TTY is available and not --yes)
ask() {
  local prompt="$1" default_val="$2" reply=""
  if [ "${NONINTERACTIVE}" = "1" ] || [ ! -r /dev/tty ]; then
    printf '%s' "${default_val}"
    return
  fi
  printf '%s [%s]: ' "${prompt}" "${default_val}" > /dev/tty
  IFS= read -r reply < /dev/tty || reply=""
  printf '%s' "${reply:-$default_val}"
}

echo "[2/4] Configuring host environment..."
if [ -z "${BRIDGE_PORT_ARG}" ]; then
  EXISTING_PORT=""
  if [ -f .env ]; then
    EXISTING_PORT="$(grep -E '^BRIDGE_PORT=' .env | head -n1 | cut -d= -f2- || true)"
  fi
  BRIDGE_PORT_ARG="$(ask 'Bridge HTTP port' "${EXISTING_PORT:-8090}")"
fi

if [ "${NONINTERACTIVE}" != "1" ] && [ -r /dev/tty ] && [ "${USE_GPU}" != "1" ]; then
  GPU_ANS="$(ask 'Enable NVIDIA CUDA GPU acceleration? (y/N — default CPU-only, 0 MB VRAM)' 'N')"
  case "${GPU_ANS}" in
    y|Y|yes|YES) USE_GPU=1 ;;
  esac
fi

if [ ! -f .env ] && [ -z "${BRIDGE_SECRET_ARG}" ] && [ "${NONINTERACTIVE}" != "1" ] && [ -r /dev/tty ]; then
  CUSTOM_SEC="$(ask 'Shared secret (press Enter to auto-generate a secure 64-char secret)' 'auto')"
  if [ "${CUSTOM_SEC}" != "auto" ] && [ -n "${CUSTOM_SEC}" ]; then
    BRIDGE_SECRET_ARG="${CUSTOM_SEC}"
  fi
fi

OVERRIDE_BRIDGE_PORT="${BRIDGE_PORT_ARG}" \
OVERRIDE_BRIDGE_SHARED_SECRET="${BRIDGE_SECRET_ARG}" \
  bash ./scripts/init-env.sh

# Read final port & shared secret from .env
BRIDGE_PORT_FINAL="$(grep -E '^BRIDGE_PORT=' .env | head -n1 | cut -d= -f2- | tr -d '[:space:]')"
BRIDGE_PORT_FINAL="${BRIDGE_PORT_FINAL:-8090}"
BRIDGE_SECRET_FINAL="$(grep -E '^BRIDGE_SHARED_SECRET=' .env | head -n1 | cut -d= -f2- | tr -d '[:space:]')"

# 4. Build and start Docker services
echo "[3/4] Starting Voice Bridge Docker services (first run downloads Whisper + Kokoro CPU models)..."
if [ "${USE_GPU}" = "1" ]; then
  "${DOCKER_CMD[@]}" compose -f docker-compose.yml -f docker-compose.gpu.yml up -d --build
else
  "${DOCKER_CMD[@]}" compose up -d --build
fi

# 5. Wait for bridge-api /health to respond
echo "[4/4] Waiting for Voice Bridge health check on http://127.0.0.1:${BRIDGE_PORT_FINAL}/health ..."
HEALTHY=0
for _ in $(seq 1 45); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${BRIDGE_PORT_FINAL}/health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 2
done

LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"

echo ""
echo "================================================================"
if [ "${HEALTHY}" = "1" ]; then
  echo "  SM Call & SMS Bridge is RUNNING and ready for setup!"
else
  echo "  SM Call & SMS Bridge started (still warming up models)."
  echo "  Check logs with: docker compose -f \"${TARGET_DIR}/docker-compose.yml\" logs -f"
fi
echo "================================================================"
echo ""
echo "  Bridge URL (same host):  http://127.0.0.1:${BRIDGE_PORT_FINAL}"
if [ -n "${LAN_IP}" ]; then
  echo "  Bridge URL (LAN host):   http://${LAN_IP}:${BRIDGE_PORT_FINAL}"
fi
echo "  MCP Endpoint (SMS):      http://127.0.0.1:${BRIDGE_PORT_FINAL}/mcp"
echo "  Plugin Manifest:         http://127.0.0.1:${BRIDGE_PORT_FINAL}/plugin.json"
echo "  Shared Secret:           ${BRIDGE_SECRET_FINAL}"
echo ""
echo "  Next steps in Steelmoth UI (no .env editing required):"
echo "    1. Open Steelmoth -> Settings -> Connections -> Plugins"
echo "    2. Find 'SM Call & SMS Bridge', enter the Bridge URL + Shared Secret,"
echo "       click 'Detect', and click 'Install Plugin' (wires both Calls & SMS)."
echo "    3. Or configure SIP details under Settings -> Connections -> Calls."
echo ""

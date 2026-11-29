#!/usr/bin/env bash
# Generate a chmod 600 .env with strong random secrets, prepare data/, and render config/livekit.yaml + config/sip.yaml.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

rand_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    node -e "console.log(require('node:crypto').randomBytes($1).toString('hex'))"
  fi
}

mkdir -p data
chmod 700 data

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  BRIDGE_SEC="${OVERRIDE_BRIDGE_SHARED_SECRET:-$(rand_hex 32)}"
  INTERNAL_SEC="$(rand_hex 24)"
  LK_SECRET="$(rand_hex 24)"
  BRIDGE_PORT_VAL="${OVERRIDE_BRIDGE_PORT:-8090}"
  sed -i \
    -e "s|^BRIDGE_PORT=.*|BRIDGE_PORT=${BRIDGE_PORT_VAL}|" \
    -e "s|^BRIDGE_SHARED_SECRET=.*|BRIDGE_SHARED_SECRET=${BRIDGE_SEC}|" \
    -e "s|^BRIDGE_INTERNAL_SECRET=.*|BRIDGE_INTERNAL_SECRET=${INTERNAL_SEC}|" \
    -e "s|^LIVEKIT_API_SECRET=.*|LIVEKIT_API_SECRET=${LK_SECRET}|" \
    .env
  chmod 600 .env
  echo "Created chmod 600 .env with fresh 64-char BRIDGE_SHARED_SECRET and LiveKit credentials."
else
  chmod 600 .env
  if [ -n "${OVERRIDE_BRIDGE_PORT:-}" ]; then
    sed -i -e "s|^BRIDGE_PORT=.*|BRIDGE_PORT=${OVERRIDE_BRIDGE_PORT}|" .env
  fi
  if [ -n "${OVERRIDE_BRIDGE_SHARED_SECRET:-}" ]; then
    sed -i -e "s|^BRIDGE_SHARED_SECRET=.*|BRIDGE_SHARED_SECRET=${OVERRIDE_BRIDGE_SHARED_SECRET}|" .env
  fi
  echo "Keeping existing .env (verified chmod 600)."
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

render_tpl() {
  local src="$1" dst="$2"
  sed \
    -e "s|__REDIS_ADDRESS__|${REDIS_ADDRESS:-127.0.0.1:6379}|g" \
    -e "s|__LIVEKIT_API_KEY__|${LIVEKIT_API_KEY:-steelmothlk}|g" \
    -e "s|__LIVEKIT_API_SECRET__|${LIVEKIT_API_SECRET}|g" \
    -e "s|__LIVEKIT_URL__|${LIVEKIT_URL:-ws://127.0.0.1:7880}|g" \
    "$src" > "$dst"
  chmod 600 "$dst"
}

render_tpl config/livekit.yaml.template config/livekit.yaml
render_tpl config/sip.yaml.template config/sip.yaml

echo "Rendered config/livekit.yaml and config/sip.yaml."
echo "Next: start the bridge (docker compose up -d --build), then open Steelmoth Settings > Your agents > Calls > Self-hosted SIP Voice Bridge and click Detect Voice Bridge."

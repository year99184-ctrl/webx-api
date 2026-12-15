#!/system/bin/sh
# Run the whole PHANTOM AI stack on the phone, loopback only:
#   Ollama -> local WEBX backend -> outbound bridge
# No port is opened to the LAN or the internet. The SPA is served by the
# backend at http://127.0.0.1:${PORT}/.
#
# By default the phone's Ollama is started. To use a remote Ollama through a
# private tunnel, set OLLAMA_URL_OVERRIDE and PHANTOM_SKIP_LOCAL_OLLAMA=1;
# agent/start-cloud.sh does this for the InstaBox box.
#
# Usage: ./agent/start-local.sh
# Stop with Ctrl+C; the backend and bridge are stopped with this script.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/webx"
LOCAL_ENV="$CONFIG_DIR/local.env"
PHANTOM_ENV="${PHANTOM_ENV_FILE:-$CONFIG_DIR/phantom.env}"
LOG_DIR="${WEBX_LOG_DIR:-$HOME/.local/share/webx}"
BACKEND_LOG="$LOG_DIR/local-backend.log"
BRIDGE_LOG="$LOG_DIR/phantom-bridge.log"
mkdir -p "$CONFIG_DIR" "$LOG_DIR"
chmod 700 "$CONFIG_DIR" "$LOG_DIR"

LOCK_FILE="$LOG_DIR/stack.lock"
if [ -f "$LOCK_FILE" ]; then
  OTHER_PID="$(cat "$LOCK_FILE" 2>/dev/null || true)"
  if [ -n "$OTHER_PID" ] && kill -0 "$OTHER_PID" 2>/dev/null; then
    echo "The local WEBX stack is already running (pid $OTHER_PID)." >&2
    echo "Stop it with: kill $OTHER_PID" >&2
    exit 1
  fi
fi
echo $$ > "$LOCK_FILE"

random_hex() {
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
}

# Create private local configuration on first run. Secrets are never printed.
if [ ! -f "$LOCAL_ENV" ]; then
  umask 077
  DATA_KEY="$(random_hex)"
  PORT_VALUE="${PORT:-3400}"
  cat > "$LOCAL_ENV" <<EOF
# WEBX local stack. Loopback only; do not expose this port.
PORT=$PORT_VALUE
WEBX_HOST=127.0.0.1
WEBX_LOGIN_GATE=0
WEBX_ALLOW_PRIVATE=1
WEBX_REQUIRE_DOMAIN_VERIFICATION=0
WEBX_DATA_DIR=$HOME/.local/share/webx/data
WEBX_DATA_KEY=$DATA_KEY
PHANTOM_BACKEND_URL=http://127.0.0.1:$PORT_VALUE
EOF
  chmod 600 "$LOCAL_ENV"
  echo "Created $LOCAL_ENV"
fi

if [ ! -f "$PHANTOM_ENV" ]; then
  umask 077
  AGENT_TOKEN="$(random_hex)"
  cat > "$PHANTOM_ENV" <<EOF
PHANTOM_AGENT_TOKEN=$AGENT_TOKEN
OLLAMA_URL=http://127.0.0.1:11434
PHANTOM_MODEL=phantom-ai
PHANTOM_MAX_TOKENS=512
PHANTOM_TIMEOUT_MS=240000
EOF
  chmod 600 "$PHANTOM_ENV"
  echo "Created $PHANTOM_ENV"
fi

set -a
# shellcheck disable=SC1090
. "$PHANTOM_ENV"
# local.env wins, so the bridge always follows this backend's port.
# shellcheck disable=SC1090
. "$LOCAL_ENV"
set +a

PORT="${PORT:-3400}"
WEBX_HOST="${WEBX_HOST:-127.0.0.1}"
OLLAMA_URL="${OLLAMA_URL_OVERRIDE:-${OLLAMA_URL:-http://127.0.0.1:11434}}"
PHANTOM_BACKEND_URL="${PHANTOM_BACKEND_URL:-http://127.0.0.1:$PORT}"
export PORT WEBX_HOST OLLAMA_URL PHANTOM_BACKEND_URL
export PHANTOM_AGENT_TOKEN PHANTOM_MODEL PHANTOM_MAX_TOKENS PHANTOM_TIMEOUT_MS
export WEBX_LOGIN_GATE WEBX_ALLOW_PRIVATE WEBX_REQUIRE_DOMAIN_VERIFICATION
export WEBX_DATA_DIR WEBX_DATA_KEY

if [ "$WEBX_HOST" != "127.0.0.1" ] && [ "$WEBX_HOST" != "::1" ] && [ "$WEBX_HOST" != "localhost" ]; then
  echo "Refusing to start: local.env must bind loopback, not $WEBX_HOST." >&2
  exit 1
fi
if [ -z "${PHANTOM_AGENT_TOKEN:-}" ] || [ "${#PHANTOM_AGENT_TOKEN}" -lt 32 ]; then
  echo "PHANTOM_AGENT_TOKEN must be at least 32 characters (see $PHANTOM_ENV)." >&2
  exit 1
fi

command -v node >/dev/null 2>&1 || { echo "Node.js is not installed." >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is not installed." >&2; exit 1; }
if [ "${PHANTOM_SKIP_LOCAL_OLLAMA:-0}" != "1" ]; then
  command -v ollama >/dev/null 2>&1 || { echo "Ollama is not installed." >&2; exit 1; }
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null || true
fi

if [ "${PHANTOM_SKIP_LOCAL_OLLAMA:-0}" = "1" ]; then
  echo "Using external Ollama at $OLLAMA_URL (local Ollama is not started)."
elif ! curl -fsS --max-time 3 "$OLLAMA_URL/api/version" >/dev/null 2>&1; then
  echo "Starting Ollama on 127.0.0.1:11434 (log: $LOG_DIR/ollama.log)"
  OLLAMA_MODELS="${OLLAMA_MODELS:-$HOME/.ollama/models}" \
    nohup ollama serve >>"$LOG_DIR/ollama.log" 2>&1 &
  for _ in $(seq 1 40); do
    curl -fsS --max-time 2 "$OLLAMA_URL/api/version" >/dev/null 2>&1 && break
    sleep 0.5
  done
fi

if ! curl -fsS --max-time 3 "$OLLAMA_URL/api/version" >/dev/null 2>&1; then
  echo "Ollama is not reachable at $OLLAMA_URL." >&2
  if [ "${PHANTOM_SKIP_LOCAL_OLLAMA:-0}" != "1" ]; then
    echo "Check $LOG_DIR/ollama.log" >&2
  fi
  exit 1
fi

if ! curl -fsS --max-time 10 "$OLLAMA_URL/api/tags" | grep -q '"phantom-ai'; then
  echo "Model phantom-ai is not available at $OLLAMA_URL. Run:" >&2
  echo "  ollama create phantom-ai -f /storage/emulated/0/ai/phantom-ai/Modelfile" >&2
  exit 1
fi

BACKEND_PID=""
BACKEND_LOOP_PID=""
STARTED_BACKEND=""
BRIDGE_PID=""
BRIDGE_LOOP_PID=""
rm -f "$LOG_DIR/backend.pid"
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$BRIDGE_LOOP_PID" ] && kill -0 "$BRIDGE_LOOP_PID" 2>/dev/null; then
    kill "$BRIDGE_LOOP_PID" 2>/dev/null || true
  fi
  if [ -n "$BRIDGE_PID" ] && kill -0 "$BRIDGE_PID" 2>/dev/null; then
    kill "$BRIDGE_PID" 2>/dev/null || true
  fi
  if [ -f "$LOG_DIR/bridge.pid" ]; then
    CURRENT_BRIDGE="$(cat "$LOG_DIR/bridge.pid" 2>/dev/null || true)"
    [ -n "$CURRENT_BRIDGE" ] && kill "$CURRENT_BRIDGE" 2>/dev/null || true
    rm -f "$LOG_DIR/bridge.pid"
  fi
  if [ -n "$BACKEND_LOOP_PID" ] && kill -0 "$BACKEND_LOOP_PID" 2>/dev/null; then
    kill "$BACKEND_LOOP_PID" 2>/dev/null || true
  fi
  if [ -n "$STARTED_BACKEND" ] && [ -f "$LOG_DIR/backend.pid" ]; then
    CURRENT_BACKEND="$(cat "$LOG_DIR/backend.pid" 2>/dev/null || true)"
    [ -n "$CURRENT_BACKEND" ] && kill "$CURRENT_BACKEND" 2>/dev/null || true
    rm -f "$LOG_DIR/backend.pid"
  fi
  rm -f "$LOCK_FILE"
  wait 2>/dev/null || true
  echo "Stopped local WEBX stack."
}
trap cleanup EXIT INT TERM

if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  echo "A backend is already answering on http://127.0.0.1:$PORT; reusing it."
else
  echo "Starting WEBX backend on http://127.0.0.1:$PORT (log: $BACKEND_LOG)"
  STARTED_BACKEND=1
  (
    while true; do
      echo "[$(date -Is)] backend start" >>"$BACKEND_LOG"
      ( cd "$ROOT" && exec node server.js ) >>"$BACKEND_LOG" 2>&1 &
      BACKEND_PID=$!
      echo "$BACKEND_PID" > "$LOG_DIR/backend.pid"
      wait "$BACKEND_PID"
      code=$?
      echo "[$(date -Is)] backend exited ($code); restarting in 3s" >>"$BACKEND_LOG"
      sleep 3
    done
  ) &
  BACKEND_LOOP_PID=$!
  READY=""
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then READY=1; break; fi
    sleep 0.5
  done
  if [ -z "$READY" ]; then
    echo "Backend did not become healthy. Last log lines:" >&2
    tail -n 20 "$BACKEND_LOG" >&2 || true
    exit 1
  fi
fi

echo "Local site: http://127.0.0.1:$PORT/"
echo "PHANTOM status: http://127.0.0.1:$PORT/api/ai/status"
echo "Ollama: $OLLAMA_URL"
echo "Bridge log: $BRIDGE_LOG"
echo "Press Ctrl+C to stop the backend and bridge."

(
  while true; do
    echo "[$(date -Is)] bridge start" >>"$BRIDGE_LOG"
    node "$ROOT/agent/phantom-bridge.js" >>"$BRIDGE_LOG" 2>&1 &
    BRIDGE_PID=$!
    echo "$BRIDGE_PID" > "$LOG_DIR/bridge.pid"
    wait "$BRIDGE_PID"
    code=$?
    echo "[$(date -Is)] bridge exited ($code); restarting in 5s" >>"$BRIDGE_LOG"
    sleep 5
  done
) &
BRIDGE_LOOP_PID=$!

wait "$BRIDGE_LOOP_PID"

#!/data/data/com.termux/files/usr/bin/bash
# Start Ollama (if needed) and keep the PHANTOM AI bridge alive on the phone.
# Usage: ./agent/start-phantom.sh
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${PHANTOM_ENV_FILE:-$HOME/.config/webx/phantom.env}"
LOG_DIR="${PHANTOM_LOG_DIR:-$HOME/.local/share/webx}"
OLLAMA_LOG="$LOG_DIR/ollama.log"
BRIDGE_LOG="$LOG_DIR/phantom-bridge.log"
OLLAMA_URL="${OLLAMA_URL:-http://127.0.0.1:11434}"

mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
else
  echo "Missing $ENV_FILE" >&2
  echo "Copy agent/phantom.env.example there and fill in the token." >&2
  exit 1
fi

if [ -z "${PHANTOM_AGENT_TOKEN:-}" ] || [ "${#PHANTOM_AGENT_TOKEN}" -lt 32 ]; then
  echo "PHANTOM_AGENT_TOKEN must be at least 32 characters." >&2
  exit 1
fi
if [ -z "${PHANTOM_BACKEND_URL:-}" ]; then
  echo "PHANTOM_BACKEND_URL is missing (for example wss://your-service.onrender.com)." >&2
  exit 1
fi

command -v ollama >/dev/null 2>&1 || {
  echo "Ollama is not installed. Run: pkg install -y ollama" >&2
  exit 1
}

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null || true
fi

# Start Ollama only when the local API is not already answering.
if ! curl -fsS --max-time 3 "$OLLAMA_URL/api/version" >/dev/null 2>&1; then
  echo "Starting Ollama on 127.0.0.1:11434 (log: $OLLAMA_LOG)"
  OLLAMA_MODELS="${OLLAMA_MODELS:-$HOME/.ollama/models}" \
    nohup ollama serve >>"$OLLAMA_LOG" 2>&1 &
  for _ in $(seq 1 40); do
    curl -fsS --max-time 2 "$OLLAMA_URL/api/version" >/dev/null 2>&1 && break
    sleep 0.5
  done
fi

if ! curl -fsS --max-time 3 "$OLLAMA_URL/api/version" >/dev/null 2>&1; then
  echo "Ollama did not start. Check $OLLAMA_LOG" >&2
  exit 1
fi

if ! curl -fsS --max-time 10 "$OLLAMA_URL/api/tags" | grep -q '"phantom-ai'; then
  echo "Model phantom-ai is not imported. Run: ollama create phantom-ai -f ~/phantom-ai/Modelfile" >&2
  exit 1
fi

export PHANTOM_BACKEND_URL PHANTOM_AGENT_TOKEN OLLAMA_URL
export PHANTOM_MODEL="${PHANTOM_MODEL:-phantom-ai}"
export PHANTOM_MAX_TOKENS="${PHANTOM_MAX_TOKENS:-512}"
export PHANTOM_TIMEOUT_MS="${PHANTOM_TIMEOUT_MS:-240000}"

cd "$ROOT" || exit 1
echo "PHANTOM bridge starting. Log: $BRIDGE_LOG"
while true; do
  echo "[$(date -Is)] bridge start" >>"$BRIDGE_LOG"
  node agent/phantom-bridge.js 2>&1 | tee -a "$BRIDGE_LOG"
  code=$?
  echo "[$(date -Is)] bridge exited ($code); restarting in 5s" >>"$BRIDGE_LOG"
  sleep 5
done

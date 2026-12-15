#!/system/bin/sh
# Run the WEBX stack against PHANTOM AI on an InstaBox cloud box.
#
# The phone opens an authenticated SSH tunnel to the box. Ollama stays bound to
# the box's 127.0.0.1 and no Ollama port is published. The backend and the
# outbound bridge are the same as start-local.sh.
#
# Usage: ./agent/start-cloud.sh
# Stop with Ctrl+C; the tunnel, backend and bridge are stopped together.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/webx"
LOG_DIR="${WEBX_LOG_DIR:-$HOME/.local/share/webx}"
TUNNEL_LOG="$LOG_DIR/cloud-tunnel.log"
TUNNEL_PID_FILE="$LOG_DIR/cloud-tunnel.pid"
CLOUD_PID_FILE="$LOG_DIR/cloud-stack.pid"
BOX="${PHANTOM_BOX:-phantom-ai}"
LOCAL_PORT="${PHANTOM_TUNNEL_PORT:-11435}"
REMOTE_PORT="${PHANTOM_REMOTE_PORT:-11434}"
DNS_FILE="$HOME/.config/instabox/net/resolv.conf"

mkdir -p "$CONFIG_DIR" "$LOG_DIR"
chmod 700 "$CONFIG_DIR" "$LOG_DIR"

command -v instabox >/dev/null 2>&1 || { echo "InstaBox CLI is not installed." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Node.js is not installed." >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is not installed." >&2; exit 1; }

# Android has no /etc/resolv.conf, so the Go-based InstaBox CLI cannot resolve
# api.instabox.sh. Bind a private resolver file into proot for CLI calls.
USE_PROOT=0
if [ ! -r /etc/resolv.conf ]; then
  command -v proot >/dev/null 2>&1 || { echo "proot is required for InstaBox DNS on this device." >&2; exit 1; }
  mkdir -p "$(dirname "$DNS_FILE")"
  if [ ! -f "$DNS_FILE" ]; then
    umask 077
    printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions timeout:5 attempts:2\n' > "$DNS_FILE"
    chmod 600 "$DNS_FILE"
  fi
  USE_PROOT=1
fi

ib() {
  if [ "$USE_PROOT" = 1 ]; then
    proot -b "$DNS_FILE:/etc/resolv.conf" instabox "$@"
  else
    instabox "$@"
  fi
}

if ! ib whoami >/dev/null 2>&1; then
  echo "InstaBox is not signed in. Run: instabox login" >&2
  exit 1
fi

STATE="$(ib get "$BOX" --json 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);console.log(j.state||'')}catch{console.log('')}})")"
if [ "$STATE" != "running" ]; then
  echo "Box $BOX is ${STATE:-unknown}; resuming it."
  if ! ib resume "$BOX"; then
    echo "Could not resume $BOX. Check: instabox get $BOX" >&2
    exit 1
  fi
fi

kill_tunnel() {
  TUNNEL_PID="$1"
  [ -n "$TUNNEL_PID" ] || return 0
  # proot starts ssh as a child; stop the ssh process before proot, or the
  # forwarding process can survive after proot exits.
  for CHILD in $(pgrep -P "$TUNNEL_PID" 2>/dev/null || true); do
    kill "$CHILD" 2>/dev/null || true
  done
  kill "$TUNNEL_PID" 2>/dev/null || true
  sleep 1
  for CHILD in $(pgrep -P "$TUNNEL_PID" 2>/dev/null || true); do
    kill -9 "$CHILD" 2>/dev/null || true
  done
  kill -9 "$TUNNEL_PID" 2>/dev/null || true
}

echo $$ > "$CLOUD_PID_FILE"
STARTED_TUNNEL=0
cleanup() {
  trap - EXIT INT TERM
  if [ "$STARTED_TUNNEL" = 1 ] && [ -f "$TUNNEL_PID_FILE" ]; then
    kill_tunnel "$(cat "$TUNNEL_PID_FILE" 2>/dev/null || true)"
    rm -f "$TUNNEL_PID_FILE"
  fi
  rm -f "$CLOUD_PID_FILE"
}
trap cleanup EXIT INT TERM

if curl -fsS --max-time 3 "http://127.0.0.1:$LOCAL_PORT/api/version" >/dev/null 2>&1; then
  echo "Reusing existing tunnel on 127.0.0.1:$LOCAL_PORT; it will be left running."
else
  if [ -f "$TUNNEL_PID_FILE" ]; then
    OLD_PID="$(cat "$TUNNEL_PID_FILE" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      echo "An old tunnel is still running (pid $OLD_PID); stopping it." >&2
      kill_tunnel "$OLD_PID"
    fi
    rm -f "$TUNNEL_PID_FILE"
  fi
  echo "Opening authenticated tunnel 127.0.0.1:$LOCAL_PORT -> $BOX:$REMOTE_PORT"
  if [ "$USE_PROOT" = 1 ]; then
    nohup proot -b "$DNS_FILE:/etc/resolv.conf" instabox port-forward "$BOX" "$LOCAL_PORT:$REMOTE_PORT" >>"$TUNNEL_LOG" 2>&1 < /dev/null &
  else
    nohup instabox port-forward "$BOX" "$LOCAL_PORT:$REMOTE_PORT" >>"$TUNNEL_LOG" 2>&1 < /dev/null &
  fi
  TUNNEL_PID=$!
  echo "$TUNNEL_PID" > "$TUNNEL_PID_FILE"
  STARTED_TUNNEL=1
  READY=""
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$LOCAL_PORT/api/version" >/dev/null 2>&1; then READY=1; break; fi
    if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then break; fi
    sleep 1
  done
  if [ -z "$READY" ]; then
    echo "Tunnel did not become ready. Last log lines:" >&2
    tail -n 15 "$TUNNEL_LOG" >&2 || true
    exit 1
  fi
fi

if ! curl -fsS --max-time 10 "http://127.0.0.1:$LOCAL_PORT/api/tags" | grep -q '"phantom-ai'; then
  echo "Ollama on $BOX is not answering; starting it." >&2
  ib exec "$BOX" --timeout 60 -- 'sudo systemctl start ollama' >/dev/null 2>&1 || true
  READY=""
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$LOCAL_PORT/api/version" >/dev/null 2>&1; then READY=1; break; fi
    sleep 1
  done
  if [ -z "$READY" ] || ! curl -fsS --max-time 10 "http://127.0.0.1:$LOCAL_PORT/api/tags" | grep -q '"phantom-ai'; then
    echo "The cloud box does not list phantom-ai. Check:" >&2
    echo "  instabox exec $BOX -- ollama list" >&2
    exit 1
  fi
fi

echo "Cloud PHANTOM AI: http://127.0.0.1:$LOCAL_PORT (private tunnel to $BOX)"
if [ "$STARTED_TUNNEL" = 1 ]; then
  echo "Stopping the local stack also closes this tunnel."
else
  echo "The existing tunnel was not started by this script and will stay open."
fi

OLLAMA_URL_OVERRIDE="http://127.0.0.1:$LOCAL_PORT" \
PHANTOM_SKIP_LOCAL_OLLAMA=1 \
PHANTOM_CLOUD_BOX="$BOX" \
"$ROOT/agent/start-local.sh"

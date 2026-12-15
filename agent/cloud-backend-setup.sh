#!/bin/sh
# Install the WEBX TEST AI backend and PHANTOM bridge on an InstaBox machine.
#
# Run this on the box after the repo has been copied to /data/home/webx:
#   sudo apt-get ... (not needed on the agent-browser template)
#   cd /data/home/webx && ./agent/cloud-backend-setup.sh
#
# The env file is created once and never overwritten, so its random data key
# and bridge token survive re-runs. Values are never printed.
set -eu

WEBX_DIR="${WEBX_DIR:-/data/home/webx}"
PORT="${PORT:-3000}"
HOSTED_ORIGIN="${HOSTED_ORIGIN:-https://webxtestai.xo.je}"

cd "$WEBX_DIR"
[ -f server.js ] || { echo "server.js not found in $WEBX_DIR" >&2; exit 1; }
[ -f agent/phantom-bridge.js ] || { echo "agent/phantom-bridge.js not found" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Node.js is not installed." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "npm is not installed." >&2; exit 1; }

if [ ! -f .env ]; then
  umask 077
  {
    echo "PORT=$PORT"
    echo "WEBX_HOST=0.0.0.0"
    echo "TRUST_PROXY=1"
    echo "WEBX_LOGIN_GATE=1"
    echo "FIREBASE_PROJECT_ID=webxtestai"
    echo "WEBX_CORS_ORIGINS=$HOSTED_ORIGIN"
    echo "WEBX_DATA_DIR=$WEBX_DIR/data"
    echo "WEBX_DATA_KEY=$(openssl rand -hex 32)"
    echo "PHANTOM_AGENT_TOKEN=$(openssl rand -hex 32)"
    echo "PHANTOM_BACKEND_URL=http://127.0.0.1:$PORT"
    echo "PHANTOM_MODEL=phantom-ai"
    echo "OLLAMA_URL=http://127.0.0.1:11434"
    echo "PHANTOM_MAX_TOKENS=512"
    echo "PHANTOM_TIMEOUT_MS=240000"
  } > .env
  chmod 600 .env
  echo "Created $WEBX_DIR/.env with fresh random keys."
else
  echo "Keeping the existing $WEBX_DIR/.env."
fi

mkdir -p "$WEBX_DIR/data"
chmod 700 "$WEBX_DIR/data"

npm ci --omit=dev --no-audit --no-fund

UNIT_USER="$(id -un)"
sudo tee /etc/systemd/system/webx-backend.service >/dev/null <<EOF
[Unit]
Description=WEBX TEST AI backend
After=network-online.target ollama.service
Wants=network-online.target

[Service]
Type=simple
User=$UNIT_USER
WorkingDirectory=$WEBX_DIR
EnvironmentFile=$WEBX_DIR/.env
ExecStart=$(command -v node) server.js
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/phantom-bridge.service >/dev/null <<EOF
[Unit]
Description=PHANTOM AI bridge to local Ollama
After=network-online.target ollama.service webx-backend.service
Wants=network-online.target

[Service]
Type=simple
User=$UNIT_USER
WorkingDirectory=$WEBX_DIR
EnvironmentFile=$WEBX_DIR/.env
ExecStart=$(command -v node) agent/phantom-bridge.js
Restart=always
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable webx-backend.service phantom-bridge.service >/dev/null 2>&1 || true
sudo systemctl restart webx-backend.service phantom-bridge.service

for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "Backend health:"
curl -sS --max-time 5 "http://127.0.0.1:$PORT/api/health" | head -c 400
echo
echo "Services:"
systemctl is-active webx-backend phantom-bridge ollama

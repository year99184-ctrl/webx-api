# PHANTOM AI phone bridge

The bridge runs on the Android device next to Ollama. It opens one **outbound**
WebSocket to the hosted WEBX backend, so no inbound port is opened and Ollama
stays bound to `127.0.0.1:11434`.

```
browser --HTTPS--> WEBX backend --WSS outbound--> phone bridge --> Ollama
```

## 1. Ollama (Termux)

```bash
pkg install -y ollama
export OLLAMA_MODELS="$HOME/.ollama/models"
ollama serve
```

In a second Termux session, import the existing GGUF once:

```bash
cd "$HOME/phantom-ai"
# Modelfile must point at /storage/emulated/0/pho.to.ai/PHANTOM-AI.gguf
ollama create phantom-ai -f Modelfile
ollama list
```

Verify locally:

```bash
curl -s http://127.0.0.1:11434/api/tags
curl -s http://127.0.0.1:11434/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"phantom-ai","stream":false,"messages":[{"role":"user","content":"Reply with OK"}]}'
```

## 2. Shared token

Generate one 32-byte token and use the **same** value in two places:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

- Backend environment: `PHANTOM_AGENT_TOKEN`
- Phone file: `~/.config/webx/phantom.env`

Never put this token in `public/config.js`, a screenshot or a git commit.

## 3. Phone configuration

```bash
mkdir -p ~/.config/webx
chmod 700 ~/.config/webx
cat > ~/.config/webx/phantom.env <<'EOF'
PHANTOM_BACKEND_URL=wss://YOUR-SERVICE.onrender.com
PHANTOM_AGENT_TOKEN=REPLACE_WITH_THE_SHARED_TOKEN
OLLAMA_URL=http://127.0.0.1:11434
PHANTOM_MODEL=phantom-ai
PHANTOM_MAX_TOKENS=512
PHANTOM_TIMEOUT_MS=240000
EOF
chmod 600 ~/.config/webx/phantom.env
```

## 4. Run the bridge

From a checkout of this repository on the phone:

```bash
cd ~/webx-api
npm install --omit=dev --no-audit --no-fund   # provides ws
set -a; . ~/.config/webx/phantom.env; set +a
node agent/phantom-bridge.js
```

Expected output:

```
[phantom ...] starting ...
[phantom ...] connecting to wss://...
[phantom ...] connected to backend
[phantom ...] backend ready { model: 'phantom-ai', maxTokens: 512 }
```

Keep it alive with `tmux`, or use the provided helper:

```bash
./agent/start-phantom.sh
```

`start-phantom.sh` starts Ollama if needed, loads the token file, and restarts
the bridge after a crash. The bridge itself reconnects to the backend with
exponential backoff.

## 5. Verify

```bash
curl -s https://YOUR-SERVICE.onrender.com/api/health
```

Then sign in on the website, open **AI providers**, and check the PHANTOM
status badge. It reads `Online` only while this bridge is connected. When the
phone is offline the API returns `503 PHANTOM_OFFLINE`; it never falls back to a
cloud key.

## Notes

- Only one request runs at a time. The backend returns `429 PHANTOM_BUSY` while
  the phone is answering.
- `num_predict` is capped by `PHANTOM_MAX_TOKENS` on the backend. The default is
  512 tokens because the phone has limited RAM and generates about 4 tokens/s.
- The bridge never logs the token.
- Scan context is resolved on the backend from the stored scan record owned by
  the signed-in account. The browser cannot inject fake scan data.

## 6. Fully local mode (no public backend)

`start-local.sh` runs the backend, Ollama and the bridge on the phone and binds
the backend to `127.0.0.1`. Nothing is reachable from the LAN or the internet.

```bash
./agent/start-local.sh
```

On first run it creates two private files and prints only their paths:

- `~/.config/webx/local.env` — loopback host, port, encrypted data directory
  and a generated `WEBX_DATA_KEY`
- `~/.config/webx/phantom.env` — generated bridge token and Ollama settings

Open `http://127.0.0.1:3400/` in the phone browser. The SPA is served by the
same backend, so `public/config.js` keeps `apiBase: ''` (same origin). The
script restarts the backend after a crash and the bridge reconnects with
exponential backoff, so a dropped connection recovers without editing files.
The UI unlocks automatically only when `/api/session` reports `loginGate: false` and
`authenticated: true`; a hosted backend with `WEBX_LOGIN_GATE=1` cannot use
that path.

Stop the stack with Ctrl+C. If you detach it, stop it with:

```bash
kill "$(pgrep -f 'start-local.sh' | head -1)"
```

Because loopback is shared by apps on the device, treat this as a local test
setup. For a public site, use the hosted WSS tunnel in sections 1-5 instead.

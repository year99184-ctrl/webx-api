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

## 7. Cloud Ollama on InstaBox (free plan)

The cloud box is `phantom-ai` on the free plan: 4 vCPU, 8 GiB RAM, a 20 GiB
persistent `/data` disk, Debian 13 x86_64 and the `agent-browser` template. The
model is at `/data/home/models/PHANTOM-AI.gguf` and has the same SHA-256 as the
phone original:

```
4525be77b8b8f55ad2c3dc290a8d9f02660255f02b97af20b6eba3e6c87b7d6d
```

Ollama 0.40.22 runs as a systemd service on the box, bound to
`127.0.0.1:11434`. No port is published (`instabox port ls` is empty).

`start-cloud.sh` opens the private tunnel, resumes the box if it is paused,
starts Ollama if needed, and runs the same backend and bridge as local mode:

```bash
./agent/start-cloud.sh
```

It runs:

```bash
instabox port-forward phantom-ai 11435:11434
```

and points the bridge at `http://127.0.0.1:11435`. The tunnel is authenticated
by InstaBox SSH and listens on the phone's loopback only. The cloud Ollama is
never exposed to the internet.

Check without starting the full stack:

```bash
instabox port-forward phantom-ai 11435:11434 &
curl -s http://127.0.0.1:11435/api/version
curl -s http://127.0.0.1:11435/api/tags
```

Free-plan behavior: the box pauses after 30 minutes idle and each run is
capped (currently 120 minutes, growing to 480 with use). A runtime pause can
put the box in a cooldown. This is a development/demo machine, not an always-on
public backend. `start-cloud.sh` resumes an idle-paused box; if the box is in a
max-run cooldown, wait for `cooldownUntil` from `instabox get phantom-ai` and
run it again.

Stop a foreground run with Ctrl+C. If you launched it detached with
`setsid nohup ./agent/start-cloud.sh ... &`, stop the whole process group:

```bash
kill -TERM -"$(cat ~/.local/share/webx/cloud-stack.pid)"
```

On this Android device the `instabox` Go binary has no `/etc/resolv.conf`, so
the script binds a private resolver file into `proot` for CLI calls. This is a
local workaround; it does not change the box. If plain `instabox` cannot
resolve `api.instabox.sh`, use:

```bash
proot -b ~/.config/instabox/net/resolv.conf:/etc/resolv.conf instabox whoami
```

### Organization Secrets

No Organization Secrets are configured, and the box has no provider key
environment variables. To add one, use the hidden prompt (never paste the
value into chat or a command line):

```bash
instabox secrets set OPENAI_API_KEY --ai openai
instabox secrets set GEMINI_API_KEY --ai gemini
instabox secrets set ANTHROPIC_API_KEY --ai anthropic
instabox secrets select phantom-ai --secrets OPENAI_API_KEY
instabox secrets push phantom-ai
```

Use exact hosts (`--host api.example.com`) for a non-AI service. Do not use
`--host '*'`. The box only receives a placeholder; the outbound proxy swaps it
for the real value on HTTPS requests to the allowed host. Secret value changes
require an owner/admin sign-in session; if the CLI reports `permission_denied`,
run `instabox login` first.

## 8. Run the WEBX backend on the same box

The free plan allows one machine (`instabox usage --json` reports
`maxMachines: 1`). The PHANTOM box therefore runs both Ollama and the WEBX
backend. Ollama stays on `127.0.0.1:11434`; the backend listens on
`0.0.0.0:3000` and is reached only through its published HTTPS port.

Copy the repo and run the setup script on the box:

```bash
instabox push phantom-ai ./ /data/home/webx -p
instabox exec phantom-ai -- \
  'chmod +x /data/home/webx/agent/cloud-backend-setup.sh && /data/home/webx/agent/cloud-backend-setup.sh'
```

The script creates `/data/home/webx/.env` once (mode 600) with a random
`WEBX_DATA_KEY` and `PHANTOM_AGENT_TOKEN`, installs `webx-backend.service` and
`phantom-bridge.service`, and restarts them. It keeps an existing `.env`; to
rotate a key, edit the file on the box and restart both services. Never print,
copy into chat, or commit that file.

Publish the backend:

```bash
instabox port publish phantom-ai 3000 --name webx-backend --json
```

The returned URL is stable until it is unpublished and answers only while the
box runs. Do not publish 11434.

To point the static frontend at the box, set `apiBase` in `public/config.js` to
the published URL and add the same origin to `connect-src` in `.htaccess`, then
deploy:

```bash
python3 scripts/upload-hosting.py
```

The backend's `WEBX_CORS_ORIGINS` must contain the frontend origin; the setup
script sets `https://webxtestai.xo.je` by default.

Free-plan limits still apply: a 30-minute idle pause and a 120-minute run cap.
The published URL stops answering when the box pauses. This is a demo setup,
not a 24/7 production host.

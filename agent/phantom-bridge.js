#!/usr/bin/env node
'use strict';
// PHANTOM AI phone bridge.
//
// Runs on the Android device beside Ollama. It opens ONE outbound WebSocket to
// the hosted WEBX backend, authenticates with PHANTOM_AGENT_TOKEN, and forwards
// chat requests to http://127.0.0.1:11434. Nothing listens for inbound traffic,
// so Ollama is never exposed to the internet and no port is opened on the phone.
//
// Usage:
//   node agent/phantom-bridge.js
//
// Environment (usually loaded from ~/.config/webx/phantom.env):
//   PHANTOM_BACKEND_URL  wss://your-service.onrender.com
//   PHANTOM_AGENT_TOKEN  32+ character shared secret, same value as the backend
//   OLLAMA_URL           default http://127.0.0.1:11434
//   PHANTOM_MODEL        default phantom-ai
//   PHANTOM_MAX_TOKENS   fallback cap if the backend does not send one
//   PHANTOM_TIMEOUT_MS   fallback request timeout
const os = require('node:os');
const { WebSocket } = require('ws');

const BACKEND = normalizeBackend(process.env.PHANTOM_BACKEND_URL);
const TOKEN = String(process.env.PHANTOM_AGENT_TOKEN || '').trim();
const OLLAMA = String(process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const MODEL = String(process.env.PHANTOM_MODEL || 'phantom-ai').trim();
const DEFAULT_MAX_TOKENS = clampInt(process.env.PHANTOM_MAX_TOKENS, 512, 64, 2048);
const DEFAULT_TIMEOUT_MS = clampInt(process.env.PHANTOM_TIMEOUT_MS, 240000, 30000, 600000);
const PROTOCOL = 1;

if (!BACKEND) {
  console.error('[phantom] PHANTOM_BACKEND_URL is missing. Example: wss://your-service.onrender.com');
  process.exit(1);
}
if (TOKEN.length < 32) {
  console.error('[phantom] PHANTOM_AGENT_TOKEN must be at least 32 characters. Use the same value as the backend.');
  process.exit(1);
}

let socket = null;
let connected = false;
let stopped = false;
let attempt = 0;
let reconnectTimer = null;
let active = null; // { id, controller, timer }

function normalizeBackend(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') url.protocol = 'wss:';
    if (url.protocol === 'http:') url.protocol = 'ws:';
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return '';
    url.pathname = '/api/ai/agent';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function log(message, extra) {
  const time = new Date().toISOString();
  if (extra === undefined) console.log(`[phantom ${time}] ${message}`);
  else console.log(`[phantom ${time}] ${message}`, extra);
}

function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function connect() {
  if (stopped) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  log(`connecting to ${BACKEND}`);
  const ws = new WebSocket(BACKEND, {
    handshakeTimeout: 20000,
    headers: { Authorization: 'Bearer ' + TOKEN, 'User-Agent': 'webx-phantom-bridge/1' }
  });
  socket = ws;

  ws.on('open', () => {
    if (socket !== ws) return;
    connected = true;
    attempt = 0;
    log('connected to backend');
    send({
      type: 'hello',
      protocol: PROTOCOL,
      model: MODEL,
      device: os.hostname()
    });
  });

  ws.on('message', data => {
    if (socket !== ws) return;
    let message;
    try { message = JSON.parse(String(data)); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'welcome' || message.type === 'ready') {
      log('backend ready', {
        model: message.model || MODEL,
        maxTokens: Number(message.maxTokens) || DEFAULT_MAX_TOKENS
      });
      return;
    }
    if (message.type === 'chat') {
      handleChat(message).catch(error => {
        log('unexpected chat failure', { reason: String(error && error.message || error) });
      });
      return;
    }
    if (message.type === 'cancel') {
      cancelActive(String(message.id || ''));
    }
  });

  ws.on('close', (code, reason) => {
    if (socket !== ws) return;
    connected = false;
    socket = null;
    const text = String(reason || '').slice(0, 120);
    log(`disconnected (${code}${text ? ': ' + text : ''})`);
    cancelActive('');
    scheduleReconnect();
  });

  ws.on('error', error => {
    log('socket error', { reason: String(error && error.message || error).slice(0, 200) });
  });
}

function scheduleReconnect() {
  if (stopped) return;
  attempt += 1;
  const base = Math.min(60000, 1000 * Math.pow(2, Math.min(attempt - 1, 6)));
  const delay = Math.round(base * (0.8 + Math.random() * 0.4));
  log(`reconnecting in ${delay} ms (attempt ${attempt})`);
  clearTimeout(reconnectTimer);
  // Do not unref this timer: reconnecting is the bridge's only remaining work
  // after a failed dial, and an unref'd timer would let Node exit.
  reconnectTimer = setTimeout(connect, delay);
}

function cancelActive(id) {
  if (!active) return;
  if (id && active.id !== id) return;
  log('cancelling request', { id: active.id });
  clearTimeout(active.timer);
  try { active.controller.abort(); } catch { /* already aborted */ }
  active = null;
}

async function handleChat(message) {
  const id = String(message.id || '');
  if (!id) return;
  if (active) {
    send({
      type: 'error',
      id,
      error: 'PHANTOM is still answering another request.'
    });
    return;
  }
  const maxTokens = clampInt(message.options && message.options.num_predict, DEFAULT_MAX_TOKENS, 64, 2048);
  const timeoutMs = clampInt(message.timeoutMs, DEFAULT_TIMEOUT_MS, 30000, 600000);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(); } catch { /* already aborted */ }
  }, timeoutMs);
  timer.unref?.();
  active = { id, controller, timer };

  log('chat started', {
    id,
    scanId: message.scanId || null,
    messages: Array.isArray(message.messages) ? message.messages.length : 0
  });

  let content = '';
  let stats = null;
  try {
    const response = await fetch(OLLAMA + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: Array.isArray(message.messages) ? message.messages : [],
        stream: true,
        keep_alive: '10m',
        options: {
          ...(message.options && typeof message.options === 'object' ? message.options : {}),
          num_predict: maxTokens
        }
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error('Ollama HTTP ' + response.status + (detail ? ': ' + detail.slice(0, 200) : ''));
    }
    if (!response.body) throw new Error('Ollama returned no stream.');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let part;
        try { part = JSON.parse(line); } catch { continue; }
        if (part.error) throw new Error(String(part.error).slice(0, 300));
        const delta = part.message && typeof part.message.content === 'string' ? part.message.content : '';
        if (delta) {
          content += delta;
          send({ type: 'delta', id, content: delta });
        }
        if (part.done) {
          stats = {
            eval_count: part.eval_count,
            eval_duration: part.eval_duration,
            prompt_eval_count: part.prompt_eval_count,
            prompt_eval_duration: part.prompt_eval_duration,
            total_duration: part.total_duration,
            load_duration: part.load_duration,
            done_reason: part.done_reason
          };
        }
      }
    }
    const tail = buffer.trim();
    if (tail) {
      try {
        const part = JSON.parse(tail);
        if (part.done) {
          stats = {
            eval_count: part.eval_count,
            eval_duration: part.eval_duration,
            prompt_eval_count: part.prompt_eval_count,
            prompt_eval_duration: part.prompt_eval_duration,
            total_duration: part.total_duration,
            load_duration: part.load_duration,
            done_reason: part.done_reason
          };
        }
      } catch { /* incomplete tail */ }
    }

    if (!active || active.id !== id) return; // cancelled
    clearTimeout(timer);
    active = null;
    send({ type: 'done', id, content, stats });
    log('chat completed', {
      id,
      chars: content.length,
      evalCount: stats && stats.eval_count,
      elapsedMs: Date.now() - startedAt
    });
  } catch (error) {
    if (!active || active.id !== id) return; // the cancel handler owns this path
    clearTimeout(timer);
    active = null;
    const aborted = controller.signal.aborted;
    const reason = aborted
      ? 'The request timed out or was cancelled on the phone.'
      : String(error && error.message || error).slice(0, 300);
    log('chat failed', { id, reason });
    send({ type: 'error', id, error: reason });
  }
}

function shutdown(signal) {
  if (stopped) return;
  stopped = true;
  log(`shutting down (${signal})`);
  clearTimeout(reconnectTimer);
  cancelActive('');
  if (socket) {
    try { socket.close(1001, 'Bridge shutting down.'); } catch { /* already closed */ }
    socket = null;
  }
  setTimeout(() => process.exit(0), 250).unref?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

log('starting', { backend: BACKEND, ollama: OLLAMA, model: MODEL });
connect();

'use strict';
// Authenticated outbound WebSocket hub for the PHANTOM AI phone bridge.
//
// The phone opens this connection to the hosted backend. Nothing on the phone
// listens for inbound traffic and Ollama stays bound to 127.0.0.1. The browser
// never sees the agent token; it authenticates with its Firebase session.
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { config } = require('./config');
const { tokenMatches } = require('./crypto');
const { security, warn } = require('./log');
const phantom = require('./phantom');

const PATH = '/api/ai/agent';
const PROTOCOL = 1;

let wss = null;
let agent = null;
let active = null;
let heartbeat = null;
const pending = new Map();

function enabled() {
  return String(config.phantomAgentToken || '').length >= 32;
}

function open(ws) {
  return Boolean(ws && ws.readyState === WebSocket.OPEN);
}

function status() {
  const online = Boolean(agent && open(agent.ws));
  return {
    enabled: enabled(),
    online,
    protocol: PROTOCOL,
    model: online ? agent.model : config.phantomModel,
    device: online ? agent.device : '',
    connectedAt: online ? agent.connectedAt : null,
    lastSeen: online ? agent.lastSeen : null,
    busy: Boolean(active),
    activeRequestId: active ? active.id : null,
    limits: {
      maxMessages: phantom.MAX_MESSAGES,
      maxMessageChars: phantom.MAX_MESSAGE_CHARS,
      maxTotalChars: phantom.MAX_TOTAL_CHARS,
      maxTokens: config.phantomMaxTokens,
      timeoutMs: config.phantomTimeoutMs
    }
  };
}

function authorized(req) {
  if (!enabled()) return false;
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return Boolean(token) && tokenMatches(token, config.phantomAgentToken);
}

function rejectUpgrade(socket, statusCode, message) {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\n`
      + 'Connection: close\r\n'
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n`
      + message
    );
  } catch { /* the socket may already be gone */ }
  socket.destroy();
}

function cleanupJob(id, error) {
  const job = pending.get(id);
  if (!job) return;
  pending.delete(id);
  clearTimeout(job.timer);
  if (active && active.id === id) active = null;
  if (agent) agent.busy = false;
  if (error) job.reject(error);
}

function failAll(error) {
  for (const id of [...pending.keys()]) cleanupJob(id, error);
  active = null;
}

function parse(data) {
  if (typeof data !== 'string' && !Buffer.isBuffer(data)) return null;
  const text = String(data);
  if (text.length > 256 * 1024) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function onAgentMessage(ws, raw) {
  if (!agent || agent.ws !== ws) return;
  const message = parse(raw);
  if (!message) return;
  agent.lastSeen = Date.now();
  agent.alive = true;

  if (message.type === 'hello') {
    agent.model = String(message.model || config.phantomModel).slice(0, 80);
    agent.device = String(message.device || '').slice(0, 120);
    security('phantom_agent_ready', {
      model: agent.model,
      device: agent.device,
      protocol: Number(message.protocol) || 0
    });
    try {
      ws.send(JSON.stringify({
        type: 'ready',
        protocol: PROTOCOL,
        model: config.phantomModel,
        maxTokens: config.phantomMaxTokens,
        timeoutMs: config.phantomTimeoutMs
      }));
    } catch { /* close handler will clean up */ }
    return;
  }

  const id = String(message.id || '');
  if (!id || !pending.has(id)) return;

  if (message.type === 'delta') {
    const job = pending.get(id);
    const delta = String(message.content || '');
    if (delta) {
      job.content += delta;
      try { job.onDelta(delta); } catch { /* a disconnected browser must not break the agent */ }
    }
    return;
  }

  if (message.type === 'done') {
    const job = pending.get(id);
    const final = String(message.content || job.content || '').trim();
    pending.delete(id);
    clearTimeout(job.timer);
    if (active && active.id === id) active = null;
    agent.busy = false;
    security('phantom_chat_completed', {
      id,
      chars: final.length,
      evalCount: Number(message.stats && message.stats.eval_count) || 0,
      elapsedMs: Date.now() - job.startedAt
    });
    job.resolve({
      content: phantom.finalizeAnswer(final, job.report),
      stats: message.stats && typeof message.stats === 'object' ? message.stats : null,
      elapsedMs: Date.now() - job.startedAt
    });
    return;
  }

  if (message.type === 'error') {
    const job = pending.get(id);
    pending.delete(id);
    clearTimeout(job.timer);
    if (active && active.id === id) active = null;
    agent.busy = false;
    const reason = String(message.error || 'The phone could not complete the model request.').slice(0, 300);
    warn('phantom_agent_error', { id, reason });
    const error = phantom.httpError(502, 'The phone could not complete the model request.', 'PHANTOM_AGENT_ERROR');
    job.reject(error);
  }
}

function onConnection(ws, req) {
  if (agent && agent.ws !== ws) {
    try { agent.ws.close(4001, 'Replaced by a newer phone connection.'); } catch { /* already closed */ }
    failAll(phantom.httpError(503, 'The phone connection was replaced.', 'PHANTOM_AGENT_ERROR'));
  }
  agent = {
    ws,
    model: config.phantomModel,
    device: '',
    connectedAt: Date.now(),
    lastSeen: Date.now(),
    alive: true,
    busy: false
  };
  security('phantom_agent_connected', {
    ip: req.socket && req.socket.remoteAddress,
    protocol: PROTOCOL
  });

  ws.on('pong', () => {
    if (!agent || agent.ws !== ws) return;
    agent.lastSeen = Date.now();
    agent.alive = true;
  });
  ws.on('message', data => onAgentMessage(ws, data));
  ws.on('close', (code, reason) => {
    if (!agent || agent.ws !== ws) return;
    security('phantom_agent_disconnected', { code, reason: String(reason || '').slice(0, 120) });
    agent = null;
    failAll(phantom.httpError(503, 'PHANTOM AI disconnected.', 'PHANTOM_OFFLINE'));
  });
  ws.on('error', error => {
    warn('phantom_agent_socket_error', { reason: String(error && error.message || '').slice(0, 200) });
  });

  try {
    ws.send(JSON.stringify({
      type: 'welcome',
      protocol: PROTOCOL,
      model: config.phantomModel,
      maxTokens: config.phantomMaxTokens,
      timeoutMs: config.phantomTimeoutMs
    }));
  } catch { /* close handler will clean up */ }
}

function attach(server) {
  if (!enabled()) {
    warn('phantom_agent_disabled', {
      message: 'Set PHANTOM_AGENT_TOKEN to at least 32 characters to enable the PHANTOM AI bridge.'
    });
    return;
  }
  if (wss) return;
  wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, clientTracking: false });

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { pathname = ''; }
    if (pathname !== PATH) return;
    if (!authorized(req)) {
      security('phantom_agent_auth_failed', {
        ip: req.socket && req.socket.remoteAddress,
        reason: 'invalid_or_missing_token'
      });
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', onConnection);

  heartbeat = setInterval(() => {
    if (!agent || !open(agent.ws)) return;
    if (!agent.alive) {
      try { agent.ws.terminate(); } catch { /* close handler will clean up */ }
      return;
    }
    agent.alive = false;
    try { agent.ws.ping(); } catch { /* close handler will clean up */ }
  }, 30000);
  heartbeat.unref();
}

function startChat(options = {}) {
  if (!agent || !open(agent.ws)) {
    throw phantom.httpError(503, 'PHANTOM AI is offline.', 'PHANTOM_OFFLINE');
  }
  if (active) {
    throw phantom.httpError(429, 'PHANTOM AI is busy.', 'PHANTOM_BUSY');
  }
  const messages = options.messages || [];
  const report = options.report || null;
  const owner = String(options.owner || 'local');
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  const payload = {
    type: 'chat',
    id,
    model: config.phantomModel,
    messages: phantom.buildMessages({ messages, report }),
    scanId: report ? report.id : null,
    options: {
      num_predict: config.phantomMaxTokens,
      temperature: 0.3,
      top_p: 0.9,
      repeat_penalty: 1.05
    }
  };

  let resolveJob;
  let rejectJob;
  const done = new Promise((resolve, reject) => {
    resolveJob = resolve;
    rejectJob = reject;
  });
  const timer = setTimeout(() => {
    const error = phantom.httpError(504, 'PHANTOM AI timed out.', 'PHANTOM_TIMEOUT');
    cleanupJob(id, error);
    try { if (agent && open(agent.ws)) agent.ws.send(JSON.stringify({ type: 'cancel', id })); } catch { /* disconnected */ }
  }, config.phantomTimeoutMs);
  timer.unref();

  pending.set(id, {
    id,
    owner,
    report,
    scanId: payload.scanId,
    startedAt,
    timer,
    content: '',
    onDelta: typeof options.onDelta === 'function' ? options.onDelta : () => {},
    resolve: resolveJob,
    reject: rejectJob
  });
  active = { id, owner, startedAt, scanId: payload.scanId };
  agent.busy = true;
  security('phantom_chat_started', {
    id,
    scanId: payload.scanId,
    messages: messages.length,
    chars: messages.reduce((sum, message) => sum + message.content.length, 0)
  });

  try {
    agent.ws.send(JSON.stringify(payload), error => {
      if (error) {
        const failure = phantom.httpError(502, 'The phone connection failed.', 'PHANTOM_AGENT_ERROR');
        cleanupJob(id, failure);
      }
    });
  } catch {
    const failure = phantom.httpError(502, 'The phone connection failed.', 'PHANTOM_AGENT_ERROR');
    cleanupJob(id, failure);
  }
  return { id, done };
}

function cancel(id) {
  if (!pending.has(id)) return;
  cleanupJob(id, phantom.httpError(499, 'The request was cancelled.', 'PHANTOM_CANCELLED'));
  try {
    if (agent && open(agent.ws)) agent.ws.send(JSON.stringify({ type: 'cancel', id }));
  } catch { /* disconnected */ }
}

function shutdown() {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  failAll(phantom.httpError(503, 'The server is shutting down.', 'PHANTOM_OFFLINE'));
  if (agent) {
    try { agent.ws.close(1001, 'Server shutting down.'); } catch { /* already closed */ }
    agent = null;
  }
  if (wss) {
    try { wss.close(); } catch { /* already closed */ }
    wss = null;
  }
}

module.exports = {
  PATH,
  PROTOCOL,
  attach,
  status,
  startChat,
  cancel,
  shutdown,
  enabled
};

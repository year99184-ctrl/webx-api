'use strict';
// Integration checks for the private PHANTOM AI bridge. A real WebSocket client
// plays the phone, so these tests exercise the authenticated upgrade, streaming
// relay, busy rejection and disconnect handling without contacting Ollama.
process.env.WEBX_LOGIN_GATE = '0';
process.env.WEBX_DATA_KEY = 'b'.repeat(64);
process.env.WEBX_DATA_DIR = require('node:path').join(__dirname, '..', 'data-test-phantom');
process.env.PORT = '3394';
process.env.WEBX_RATE_MAX = '200';
process.env.WEBX_RATE_WINDOW_MS = '1000';
process.env.WEBX_CORS_ORIGINS = 'https://app.example';
process.env.PHANTOM_AGENT_TOKEN = 'c'.repeat(64);
process.env.PHANTOM_MODEL = 'phantom-ai';
process.env.PHANTOM_MAX_TOKENS = '512';
process.env.PHANTOM_TIMEOUT_MS = '120000';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocket } = require('ws');

const { server, monitor, phantomHub } = require('../server.js');
const store = require('../lib/store');
const base = 'http://127.0.0.1:3394';
const wsBase = 'ws://127.0.0.1:3394/api/ai/agent';
const TOKEN = 'c'.repeat(64);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (check()) return; } catch { /* not ready */ }
    await sleep(25);
  }
  throw new Error('Timed out: ' + label);
}

// Buffer every inbound bridge message before a fetch resolves, so the welcome
// or chat frame cannot be lost to a listener-attach race.
function createInbox(ws) {
  const buffer = [];
  const waiters = new Set();
  ws.on('message', data => {
    let message;
    try { message = JSON.parse(String(data)); } catch { return; }
    buffer.push(message);
    for (const waiter of [...waiters]) {
      const index = buffer.findIndex(waiter.predicate);
      if (index < 0) continue;
      const [found] = buffer.splice(index, 1);
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.resolve(found);
    }
  });
  return function next(predicate, timeout = 10000) {
    const index = buffer.findIndex(predicate);
    if (index >= 0) return Promise.resolve(buffer.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('Timed out waiting for a bridge message.'));
      }, timeout);
      waiters.add(waiter);
    });
  };
}

function connectAgent(token = TOKEN) {
  return new WebSocket(wsBase, { headers: { Authorization: 'Bearer ' + token } });
}

async function openAgent() {
  const ws = connectAgent();
  const next = createInbox(ws);
  const welcome = await next(message => message.type === 'welcome');
  assert.equal(welcome.protocol, 1);
  ws.send(JSON.stringify({ type: 'hello', protocol: 1, model: 'phantom-ai', device: 'test-phone' }));
  await next(message => message.type === 'ready');
  return { ws, next };
}

function chatBody(content, scanId) {
  const body = { messages: [{ role: 'user', content }] };
  if (scanId) body.scanId = scanId;
  return body;
}

// Read one SSE response, collecting named events and concatenated deltas.
async function readSse(response, stopOn = 'done') {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let deltas = '';
  let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = 'message';
        const data = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        const payload = JSON.parse(data.join('\n'));
        events.push({ event, payload });
        if (event === 'delta') deltas += payload.content || '';
        if (event === stopOn) return { events, deltas };
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  return { events, deltas };
}

test('PHANTOM AI bridge authenticates, streams and disconnects', { timeout: 60000 }, async () => {
  if (!server.listening) await once(server, 'listening');
  try {
    // Offline and validation paths never touch the phone.
    let status = await (await fetch(base + '/api/ai/status')).json();
    assert.equal(status.phantom.enabled, true);
    assert.equal(status.phantom.online, false);

    const invalid = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] })
    });
    assert.equal(invalid.status, 400);

    const unknown = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('Summarize this scan.', '99999999-9999-4999-8999-999999999999'))
    });
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /not available/i);

    const offline = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('Are you there?'))
    });
    assert.equal(offline.status, 503);
    assert.equal((await offline.json()).code, 'PHANTOM_OFFLINE');

    // A wrong token must be refused at the HTTP upgrade, before any bridge work.
    const bad = connectAgent('d'.repeat(64));
    bad.on('error', () => { /* the upgrade is expected to fail */ });
    const [, badResponse] = await once(bad, 'unexpected-response');
    assert.equal(badResponse.statusCode, 401);
    badResponse.resume();

    await sleep(1100); // reset the sliding chat limiter
    const { ws, next } = await openAgent();
    status = await (await fetch(base + '/api/ai/status')).json();
    assert.equal(status.phantom.online, true);
    assert.equal(status.phantom.model, 'phantom-ai');
    assert.equal(status.phantom.device, 'test-phone');
    assert.equal(status.phantom.busy, false);

    // First real chat: forward two deltas and a final answer.
    const response = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('Say hello.'))
    });
    const request = await next(message => message.type === 'chat');
    assert.equal(request.model, 'phantom-ai');
    assert.equal(request.options.num_predict, 512);
    assert.equal(request.messages[0].role, 'system');
    assert.match(request.messages[0].content, /no scan data is attached/i);
    assert.equal(request.messages[request.messages.length - 1].content, 'Say hello.');

    ws.send(JSON.stringify({ type: 'delta', id: request.id, content: 'Hello ' }));
    ws.send(JSON.stringify({ type: 'delta', id: request.id, content: 'from PHANTOM.' }));
    ws.send(JSON.stringify({
      type: 'done',
      id: request.id,
      content: 'Hello from PHANTOM.',
      stats: { eval_count: 5, eval_duration: 1000000000 }
    }));
    const first = await readSse(response);
    assert.equal(first.deltas, 'Hello from PHANTOM.');
    const firstMeta = first.events.find(event => event.event === 'meta');
    assert.equal(firstMeta.payload.verifiedScan, false);
    const firstDone = first.events.find(event => event.event === 'done');
    assert.match(firstDone.payload.content, /^Hello from PHANTOM\./);
    assert.ok(firstDone.payload.content.endsWith('Source: general guidance (no scan data)'));
    assert.equal(firstDone.payload.stats.eval_count, 5);

    // Second chat stays pending so the hub reports busy and rejects a third.
    const pending = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('Explain the top fix.'))
    });
    const secondRequest = await next(message => message.type === 'chat');
    const busy = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('One more question.'))
    });
    assert.equal(busy.status, 429);
    assert.equal((await busy.json()).code, 'PHANTOM_BUSY');

    ws.send(JSON.stringify({ type: 'done', id: secondRequest.id, content: 'Second answer.' }));
    const second = await readSse(pending);
    assert.equal(
      second.events.find(event => event.event === 'done').payload.content,
      'Second answer.\n\nSource: general guidance (no scan data)'
    );

    // A stored report supplies verified context. The fake UUID and source line
    // written by the model must be removed before the browser sees them.
    const scanId = '33333333-3333-4333-8333-333333333333';
    store.put({
      id: scanId,
      url: 'https://example.com/',
      finishedAt: Date.now(),
      score: 72,
      grade: 'C',
      coverage: 88,
      issues: [{ name: 'Missing CSP', sev: 'high', cat: 'security', why: 'No policy', fix: 'Add a CSP', detail: 'header absent' }],
      passed: [{ name: 'HTTPS', cat: 'security' }],
      warnings: [],
      metrics: { perf: { ttfb: 120, total: 800 } }
    }, 'local');

    const scoped = await fetch(base + '/api/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('What is the score and the first failed check?', scanId))
    });
    const scanRequest = await next(message => message.type === 'chat');
    assert.equal(scanRequest.scanId, scanId);
    assert.match(scanRequest.messages[0].content, /Scan ID: 33333333-3333-4333-8333-333333333333/);
    assert.match(scanRequest.messages[0].content, /Score: 72\/100/);
    assert.match(scanRequest.messages[0].content, /Missing CSP/);

    ws.send(JSON.stringify({
      type: 'done',
      id: scanRequest.id,
      content: 'The score is 72/100 and the first check is Missing CSP.\nSource: verified scan 44444444-4444-4444-8444-444444444444\nSee 55555555-5555-4555-8555-555555555555.'
    }));
    const scanAnswer = await readSse(scoped);
    const scanDone = scanAnswer.events.find(event => event.event === 'done');
    assert.equal(scanDone.payload.verifiedScan, true);
    assert.equal(scanDone.payload.scanId, scanId);
    assert.doesNotMatch(scanDone.payload.content, /44444444|55555555/);
    assert.match(scanDone.payload.content, /\[WEBX verified\] Scan 33333333-3333-4333-8333-333333333333/);
    assert.match(scanDone.payload.content, /score 72\/100, grade C, 88% coverage, 1 failed checks \(1 high, 0 medium, 0 low\)/);
    assert.ok(scanDone.payload.content.endsWith('Source: verified scan ' + scanId));

    ws.close();
    await once(ws, 'close');
    await waitFor(() => !phantomHub.status().online, 'agent disconnect');
    status = await (await fetch(base + '/api/ai/status')).json();
    assert.equal(status.phantom.online, false);
  } finally {
    phantomHub.shutdown();
    monitor.stop();
    await new Promise(resolve => server.close(resolve));
  }
});

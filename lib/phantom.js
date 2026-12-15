'use strict';
// Prompt construction and input validation for the private PHANTOM AI bridge.
// The model runs on the operator's Android device. This module never talks to
// Ollama directly: lib/phantomHub.js owns the authenticated outbound WebSocket.
const { config } = require('./config');

const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 6000;
const MAX_TOTAL_CHARS = 9000;

const BASE_SYSTEM = `You are PHANTOM AI, a private technical assistant for website testing, defensive security, programming and debugging.

Follow these rules exactly:
- Answer the user's question directly in plain prose.
- Only the FACTS section is measured evidence. Never invent scores, findings, status codes, metrics, scan ids, file contents or command output.
- Never claim a scan, test, deployment or command succeeded unless the FACTS confirm it.
- Failed checks are requirements that did not pass. Say "the check ... failed"; never describe a failed check as present or passing.
- If a detail is missing, say it is not available. Do not guess.
- Do not help attack systems the user does not own or have permission to test.
- Do not output JSON, key/value dumps or a source line. The server adds the verified source line.`;

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function enabled() {
  return Boolean(config.phantomAgentToken);
}

function sanitizeMessages(value) {
  if (!Array.isArray(value)) {
    throw httpError(400, 'Messages must be an array.', 'PHANTOM_BAD_MESSAGES');
  }
  const cleaned = [];
  for (const item of value.slice(-MAX_MESSAGES)) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role === 'assistant' ? 'assistant' : item.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = String(item.content || '').replace(/\u0000/g, '').trim();
    if (!content) continue;
    cleaned.push({ role, content: content.slice(0, MAX_MESSAGE_CHARS) });
  }
  if (!cleaned.length) {
    throw httpError(400, 'Enter a message for PHANTOM AI.', 'PHANTOM_EMPTY');
  }
  if (cleaned[cleaned.length - 1].role !== 'user') {
    throw httpError(400, 'The last message must be from the user.', 'PHANTOM_BAD_ORDER');
  }

  let total = cleaned.reduce((sum, message) => sum + message.content.length, 0);
  while (cleaned.length > 1 && total > MAX_TOTAL_CHARS) {
    const removed = cleaned.shift();
    total -= removed.content.length;
  }
  // Keep the conversation alternating enough for the Qwen chat template: an
  // assistant turn must not be the first surviving message.
  while (cleaned.length && cleaned[0].role === 'assistant') cleaned.shift();
  if (!cleaned.length || cleaned[cleaned.length - 1].role !== 'user') {
    throw httpError(400, 'The conversation is too large. Clear it and try again.', 'PHANTOM_TOO_LARGE');
  }
  return cleaned;
}

function clipped(value, length = 700) {
  if (value === undefined || value === null) return undefined;
  return String(value).replace(/\u0000/g, '').slice(0, length);
}

function compactReport(report) {
  const metrics = report.metrics && typeof report.metrics === 'object' ? report.metrics : {};
  const links = metrics.links && typeof metrics.links === 'object' ? metrics.links : {};
  const context = {
    verified: true,
    source: 'WEBX scan store',
    id: report.id,
    url: report.url,
    scannedAt: report.finishedAt,
    score: report.score,
    grade: report.grade,
    coverage: report.coverage,
    engine: report.engine,
    reportVersion: report.reportVersion,
    summary: report.summary || null,
    categories: report.categories || null,
    metrics: {
      performance: metrics.perf || null,
      security: metrics.security ? {
        cookies: metrics.security.cookies,
        cors: metrics.security.cors,
        mixedContent: metrics.security.mixedContent,
        headers: metrics.security.headers,
        grades: metrics.security.grades
      } : null,
      seo: metrics.seo || null,
      mobile: metrics.mobile || null,
      domain: metrics.domain || null,
      connection: metrics.connection || null,
      links: {
        found: links.found,
        checked: links.checked,
        pagesCrawled: links.pagesCrawled,
        broken: (links.broken || []).slice(0, 20),
        externalBroken: (links.externalBroken || []).slice(0, 20),
        malformed: (links.malformed || []).slice(0, 20),
        skipped: links.skipped,
        pageFailures: (links.pageFailures || []).slice(0, 10)
      }
    },
    issues: (report.issues || []).slice(0, 24).map(issue => ({
      name: clipped(issue.name, 240),
      severity: issue.sev,
      category: issue.cat,
      why: clipped(issue.why, 900),
      fix: clipped(issue.fix, 900),
      detail: clipped(issue.detail, 900),
      evidence: clipped(issue.evidence, 500),
      snippet: clipped(issue.snippet || issue.fixSnippet, 900)
    })),
    passed: (report.passed || []).slice(0, 24).map(item => ({
      name: clipped(item.name, 240),
      category: item.cat,
      evidence: clipped(item.evidence, 500)
    })),
    warnings: (report.warnings || []).slice(0, 16).map(item => ({
      name: clipped(item.name, 240),
      category: item.cat,
      status: clipped(item.status, 120)
    }))
  };
  return boundContext(context);
}

function contextBytes(context) {
  return Buffer.byteLength(JSON.stringify(context), 'utf8');
}

function shrinkIssues(context, count, fields, length = 300) {
  context.issues = (context.issues || []).slice(0, count).map(issue => {
    const out = {
      name: clipped(issue.name, 160),
      severity: issue.severity,
      category: issue.category
    };
    for (const key of fields) {
      if (issue[key] !== undefined) out[key] = clipped(issue[key], length);
    }
    return out;
  });
}

function boundContext(context) {
  const max = Math.max(4000, config.phantomMaxContextChars);
  if (contextBytes(context) <= max) return context;

  // Progressively drop the least important evidence. The scan id, URL, score,
  // coverage and the top findings stay as long as possible so the model can
  // still distinguish verified measurements from general guidance.
  context.passed = [];
  context.warnings = (context.warnings || []).slice(0, 6);
  context.issues = (context.issues || []).slice(0, 12);
  if (contextBytes(context) <= max) return context;

  shrinkIssues(context, 8, ['why', 'fix', 'detail', 'evidence', 'snippet'], 400);
  context.metrics.links = {
    found: context.metrics.links.found,
    checked: context.metrics.links.checked,
    pagesCrawled: context.metrics.links.pagesCrawled,
    broken: (context.metrics.links.broken || []).slice(0, 6)
  };
  if (contextBytes(context) <= max) return context;

  shrinkIssues(context, 5, ['why', 'fix', 'detail'], 300);
  delete context.metrics.mobile;
  delete context.metrics.seo;
  delete context.metrics.domain;
  if (contextBytes(context) <= max) return context;

  context.metrics = { performance: context.metrics.performance };
  if (contextBytes(context) <= max) return context;

  shrinkIssues(context, 4, ['why', 'fix'], 240);
  if (context.summary) {
    context.summary = {
      headline: clipped(context.summary.headline, 400),
      coverageNote: clipped(context.summary.coverageNote, 240),
      prioritized: (context.summary.prioritized || []).slice(0, 4).map(item => ({
        title: clipped(item.title, 200),
        fix: clipped(item.fix, 240)
      }))
    };
  }
  if (contextBytes(context) <= max) return context;

  shrinkIssues(context, 3, ['why'], 200);
  if (contextBytes(context) <= max) return context;

  context.issues = (context.issues || []).slice(0, 3).map(issue => ({
    name: clipped(issue.name, 160),
    severity: issue.severity,
    category: issue.category
  }));
  delete context.summary;
  if (contextBytes(context) <= max) return context;

  context.metrics = {};
  context.warnings = [];
  if (contextBytes(context) <= max) return context;

  // Last resort: keep the verified identity and score so the answer still has a
  // truthful source, and make the omission explicit to the model.
  return {
    verified: true,
    source: context.source,
    id: context.id,
    url: clipped(context.url, 300),
    scannedAt: context.scannedAt,
    score: context.score,
    grade: context.grade,
    coverage: context.coverage,
    engine: context.engine,
    issues: [],
    contextTruncated: true
  };
}

// Plain-text facts are far easier for a small model to follow than nested JSON,
// and they make the verified/unverified boundary explicit.
function renderContext(context) {
  const lines = [
    'FACTS (verified by the WEBX scanner):',
    'Scan ID: ' + context.id,
    'URL: ' + context.url,
    'Scanned at: ' + (context.scannedAt ? new Date(context.scannedAt).toISOString() : 'unknown'),
    'Score: ' + (typeof context.score === 'number' ? context.score + '/100' : 'withheld'),
    'Grade: ' + (context.grade || 'unknown'),
    'Coverage: ' + (context.coverage === undefined || context.coverage === null ? 'unknown' : context.coverage + '%')
  ];
  if (context.summary && context.summary.headline) {
    lines.push('Summary: ' + context.summary.headline);
  }
  if (context.issues && context.issues.length) {
    const highest = context.issues.find(issue => issue.severity === 'high') || context.issues[0];
    lines.push('', 'Highest-severity problem: '
      + (highest.why || highest.detail || highest.name || 'unnamed check')
      + ' [' + (highest.severity || 'unknown') + ', ' + (highest.category || 'general')
      + '; the failed requirement was: ' + (highest.name || 'unnamed check') + ']');
    lines.push('', 'Failed checks (' + context.issues.length + ' listed):');
    context.issues.forEach((issue, index) => {
      const problem = issue.why || issue.detail || issue.name || 'unnamed check';
      const head = `${index + 1}. FAILED [${issue.severity || 'unknown'}][${issue.category || 'general'}] ${problem}`;
      lines.push(head);
      lines.push('   Requirement that failed: ' + (issue.name || 'unnamed check'));
      if (issue.fix) lines.push('   Fix: ' + issue.fix);
      if (issue.detail && issue.detail !== problem) lines.push('   Evidence: ' + issue.detail);
    });
  }
  if (context.passed && context.passed.length) {
    lines.push('', 'Passed checks: ' + context.passed.map(item => item.name).slice(0, 12).join(', '));
  }
  if (context.warnings && context.warnings.length) {
    lines.push('', 'Not evaluated: ' + context.warnings.map(item => item.name + ' (' + item.status + ')').slice(0, 8).join(', '));
  }
  const perf = context.metrics && context.metrics.performance;
  if (perf) {
    const facts = [];
    if (perf.ttfb !== undefined) facts.push('TTFB ' + perf.ttfb + ' ms');
    if (perf.total !== undefined) facts.push('load ' + perf.total + ' ms');
    if (perf.jsKB !== undefined) facts.push('JS ' + perf.jsKB + ' KB');
    if (perf.cssKB !== undefined) facts.push('CSS ' + perf.cssKB + ' KB');
    if (facts.length) lines.push('', 'Performance: ' + facts.join(', '));
  }
  const links = context.metrics && context.metrics.links;
  if (links) {
    const facts = [];
    if (links.found !== undefined) facts.push(links.found + ' found');
    if (links.checked !== undefined) facts.push(links.checked + ' checked');
    if (links.pagesCrawled !== undefined) facts.push(links.pagesCrawled + ' pages crawled');
    if (facts.length) lines.push('Links: ' + facts.join(', '));
  }
  if (context.contextTruncated) {
    lines.push('', 'Note: detailed findings were omitted to fit the phone context window.');
  }
  return lines.join('\n');
}

function buildMessages(options = {}) {
  const messages = options.messages || [];
  const report = options.report || null;
  let system = BASE_SYSTEM;
  if (report) {
    system += '\n\n' + renderContext(compactReport(report));
  } else {
    system += '\n\nFACTS: no scan data is attached. Give general guidance and do not claim anything was measured.';
  }
  return [{ role: 'system', content: system }, ...messages];
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

// The model is not allowed to author evidence. Remove any source line it tried
// to write, redact scan ids that do not match the stored record, and append a
// deterministic footer plus exactly one canonical source line.
function finalizeAnswer(content, report) {
  let text = String(content || '').replace(/\u0000/g, '').trim();
  text = text.replace(/^[ \t]*source[ \t]*:.*$/gim, '').trim();
  if (report && report.id) {
    text = text.replace(UUID, value => (value.toLowerCase() === String(report.id).toLowerCase() ? value : '[unverified id omitted]'));
  }
  if (!text) text = 'The model returned no answer text. Try a shorter question.';
  if (report && report.id) {
    const issues = Array.isArray(report.issues) ? report.issues : [];
    const counts = { high: 0, medium: 0, low: 0 };
    for (const issue of issues) if (counts[issue.sev] !== undefined) counts[issue.sev] += 1;
    const score = typeof report.score === 'number' ? report.score + '/100' : 'withheld';
    const footer = `[WEBX verified] Scan ${report.id}: score ${score}, grade ${report.grade || 'unknown'}, `
      + `${report.coverage}% coverage, ${issues.length} failed checks (${counts.high} high, ${counts.medium} medium, ${counts.low} low).`;
    return `${text}\n\n${footer}\nSource: verified scan ${report.id}`;
  }
  return `${text}\n\nSource: general guidance (no scan data)`;
}

function friendlyError(error) {
  const code = error && error.code;
  if (code === 'PHANTOM_OFFLINE') return 'PHANTOM AI is offline. Start the bridge on your Android device and try again.';
  if (code === 'PHANTOM_BUSY') return 'PHANTOM AI is already answering another request. Wait for it to finish.';
  if (code === 'PHANTOM_TIMEOUT') return 'PHANTOM AI did not finish in time. Try a shorter question or increase the timeout.';
  if (code === 'PHANTOM_CANCELLED') return 'The PHANTOM AI request was cancelled.';
  if (code === 'PHANTOM_AGENT_ERROR') return 'The phone could not complete the model request. Check Ollama on the device.';
  return 'PHANTOM AI could not complete this request.';
}

module.exports = {
  BASE_SYSTEM,
  MAX_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_TOTAL_CHARS,
  enabled,
  sanitizeMessages,
  compactReport,
  renderContext,
  buildMessages,
  finalizeAnswer,
  friendlyError,
  httpError
};

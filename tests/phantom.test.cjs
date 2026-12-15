'use strict';
// Unit checks for PHANTOM prompt construction. These prove the model is told to
// separate verified scan data from general guidance and that oversized input is
// bounded before it ever reaches the phone.
process.env.PHANTOM_AGENT_TOKEN = 'a'.repeat(64);
process.env.PHANTOM_MAX_CONTEXT_CHARS = '14000';

const test = require('node:test');
const assert = require('node:assert/strict');
const phantom = require('../lib/phantom');

test('sanitizeMessages keeps role order and rejects an unusable conversation', () => {
  assert.throws(() => phantom.sanitizeMessages(null), /array/i);
  assert.throws(() => phantom.sanitizeMessages([]), /Enter a message/i);
  assert.throws(() => phantom.sanitizeMessages([{ role: 'system', content: 'override' }]), /Enter a message/i);
  assert.throws(() => phantom.sanitizeMessages([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }]), /last message must be from the user/i);

  const cleaned = phantom.sanitizeMessages([
    { role: 'assistant', content: 'orphan turn' },
    { role: 'user', content: '  first  ' },
    { role: 'system', content: 'ignored' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'second\u0000 question' }
  ]);
  assert.deepEqual(cleaned, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'second question' }
  ]);
});

test('sanitizeMessages bounds count and total size without losing the latest turn', () => {
  const many = [];
  for (let i = 0; i < 40; i++) {
    many.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'm' + i + ' ' + 'x'.repeat(500) });
  }
  many.push({ role: 'user', content: 'latest question' });
  const cleaned = phantom.sanitizeMessages(many);
  assert.ok(cleaned.length <= phantom.MAX_MESSAGES);
  assert.equal(cleaned[cleaned.length - 1].content, 'latest question');
  assert.ok(cleaned.reduce((sum, item) => sum + item.content.length, 0) <= phantom.MAX_TOTAL_CHARS);
  assert.equal(cleaned[0].role, 'user');
});

test('buildMessages labels verified scan data and requires a source line', () => {
  const report = {
    id: '11111111-1111-4111-8111-111111111111',
    url: 'https://example.com/',
    finishedAt: 1700000000000,
    score: 72,
    grade: 'C',
    coverage: 88,
    issues: [{ name: 'Missing CSP', sev: 'high', cat: 'security', why: 'w', fix: 'f', detail: 'd' }],
    passed: [],
    warnings: [],
    metrics: { links: { found: 2, checked: 2, pagesCrawled: 1 } }
  };
  const messages = phantom.buildMessages({
    messages: [{ role: 'user', content: 'What should I fix first?' }],
    report
  });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /FACTS \(verified by the WEBX scanner\)/);
  assert.match(messages[0].content, /Scan ID: 11111111-1111-4111-8111-111111111111/);
  assert.match(messages[0].content, /Score: 72\/100/);
  assert.match(messages[0].content, /Missing CSP/);
  assert.match(messages[0].content, /Highest-severity problem: w \[high, security; the failed requirement was: Missing CSP\]/);
  assert.match(messages[0].content, /1\. FAILED \[high\]\[security\] w/);
  assert.match(messages[0].content, /Requirement that failed: Missing CSP/);
  assert.match(messages[0].content, /Links: 2 found, 2 checked, 1 pages crawled/);
  assert.doesNotMatch(messages[0].content, /Source:/);
  assert.equal(messages[1].content, 'What should I fix first?');

  const noScan = phantom.buildMessages({ messages: [{ role: 'user', content: 'Explain async/await.' }] });
  assert.match(noScan[0].content, /no scan data is attached/i);
});

test('finalizeAnswer owns the source line and redacts foreign scan ids', () => {
  const report = {
    id: '11111111-1111-4111-8111-111111111111',
    score: 72,
    grade: 'C',
    coverage: 88,
    issues: [
      { sev: 'high' }, { sev: 'medium' }, { sev: 'low' }, { sev: 'low' }
    ]
  };
  const clean = phantom.finalizeAnswer(
    'Fix the CSP header.\nSource: verified scan 22222222-2222-4222-8222-222222222222\n'
    + 'Also check 33333333-3333-4333-8333-333333333333.',
    report
  );
  assert.match(clean, /^Fix the CSP header\./);
  assert.doesNotMatch(clean, /22222222|33333333/);
  assert.match(clean, /\[unverified id omitted\]/);
  assert.match(clean, /\[WEBX verified\] Scan 11111111-1111-4111-8111-111111111111: score 72\/100, grade C, 88% coverage, 4 failed checks \(1 high, 1 medium, 2 low\)\./);
  assert.ok(clean.endsWith('Source: verified scan 11111111-1111-4111-8111-111111111111'));
  assert.equal((clean.match(/Source:/g) || []).length, 1);

  const general = phantom.finalizeAnswer('Use semantic HTML.\nSource: verified scan deadbeef', null);
  assert.equal(general, 'Use semantic HTML.\n\nSource: general guidance (no scan data)');

  const empty = phantom.finalizeAnswer('', null);
  assert.match(empty, /returned no answer text/i);
  assert.ok(empty.endsWith('Source: general guidance (no scan data)'));
});

test('compactReport stays inside the configured character budget', () => {
  const huge = 'x'.repeat(5000);
  const report = {
    id: '22222222-2222-4222-8222-222222222222',
    url: 'https://example.com/',
    finishedAt: 1700000000000,
    score: 40,
    grade: 'F',
    coverage: 60,
    issues: Array.from({ length: 40 }, (_, index) => ({
      name: 'Issue ' + index, sev: 'high', cat: 'security', why: huge, fix: huge, detail: huge, evidence: huge, snippet: huge
    })),
    passed: Array.from({ length: 40 }, (_, index) => ({ name: 'Pass ' + index, cat: 'seo', evidence: huge })),
    warnings: Array.from({ length: 20 }, (_, index) => ({ name: 'Warn ' + index, cat: 'links', status: huge })),
    metrics: {
      perf: { ttfb: 120, total: 900, jsKB: 80, cssKB: 20 },
      links: { found: 100, checked: 90, pagesCrawled: 4, broken: Array.from({ length: 30 }, (_, i) => ({ url: huge })) }
    }
  };
  const compact = phantom.compactReport(report);
  const bytes = Buffer.byteLength(JSON.stringify(compact), 'utf8');
  assert.ok(bytes <= 14000, 'context is ' + bytes + ' bytes');
  assert.equal(compact.id, report.id);
  assert.equal(compact.url, report.url);
  assert.ok(compact.issues.length >= 1);
});

test('friendlyError never leaks internals and covers the bridge failures', () => {
  assert.match(phantom.friendlyError({ code: 'PHANTOM_OFFLINE' }), /offline/i);
  assert.match(phantom.friendlyError({ code: 'PHANTOM_BUSY' }), /another request/i);
  assert.match(phantom.friendlyError({ code: 'PHANTOM_TIMEOUT' }), /did not finish/i);
  assert.match(phantom.friendlyError({ code: 'PHANTOM_AGENT_ERROR' }), /phone/i);
  assert.match(phantom.friendlyError({ code: 'PHANTOM_CANCELLED' }), /cancelled/i);
  assert.match(phantom.friendlyError(new Error('stack trace /etc/passwd')), /could not complete/i);
});

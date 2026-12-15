'use strict';
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function enumEnv(name, fallback, allowed) {
  const raw = (process.env[name] || fallback).trim();
  if (!allowed.includes(raw)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  return raw;
}

function hostEnv() {
  // Local development stays loopback-only. Render sets RENDER=true and needs
  // the process to bind 0.0.0.0 even when WEBX_HOST was not added manually.
  const raw = (process.env.WEBX_HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1')).trim();
  if (!raw || raw.length > 253 || /\s/.test(raw)) {
    throw new Error('WEBX_HOST must be a hostname or IP address without spaces.');
  }
  return raw;
}

const dataDir = process.env.WEBX_DATA_DIR
  ? path.resolve(process.env.WEBX_DATA_DIR)
  : path.join(ROOT, 'data');

const config = Object.freeze({
  version: '1.1.0',
  root: ROOT,
  port: intEnv('PORT', 3000, 1, 65535),
  host: hostEnv(),
  trustProxy: process.env.TRUST_PROXY === '1',
  maxActive: intEnv('MAX_ACTIVE_SCANS', 3, 1, 20),
  scanTimeoutMs: intEnv('WEBX_SCAN_TIMEOUT_MS', 60000, 5000, 180000),
  maxHtmlBytes: intEnv('WEBX_MAX_HTML_BYTES', 3_000_000, 10_000, 20_000_000),
  maxAssetBytes: intEnv('WEBX_MAX_ASSET_BYTES', 1_500_000, 10_000, 10_000_000),
  maxLinks: intEnv('WEBX_MAX_LINKS', 40, 1, 200),
  maxPages: intEnv('WEBX_MAX_PAGES', 8, 1, 40),
  crawlDepth: intEnv('WEBX_CRAWL_DEPTH', 1, 0, 3),
  concurrency: intEnv('WEBX_CONCURRENCY', 6, 1, 20),
  rateWindowMs: intEnv('WEBX_RATE_WINDOW_MS', 60000, 1000, 3_600_000),
  rateMax: intEnv('WEBX_RATE_MAX', 8, 1, 1000),
  retentionDays: intEnv('WEBX_RETENTION_DAYS', 30, 1, 365),
  historyLimit: intEnv('WEBX_HISTORY_LIMIT', 100, 1, 1000),
  requireDomainVerification: process.env.WEBX_REQUIRE_DOMAIN_VERIFICATION !== '0',
  domainVerificationDays: intEnv('WEBX_DOMAIN_VERIFICATION_DAYS', 90, 1, 365),
  domainLimit: intEnv('WEBX_DOMAIN_LIMIT', 20, 1, 100),
  domainCheckTimeoutMs: intEnv('WEBX_DOMAIN_CHECK_TIMEOUT_MS', 10000, 2000, 30000),
  monitorTickMs: intEnv('WEBX_MONITOR_TICK_MS', 60000, 15000, 3600000),
  monitorTimeoutMs: intEnv('WEBX_MONITOR_TIMEOUT_MS', 8000, 2000, 30000),
  monitorMax: intEnv('WEBX_MONITOR_MAX', 50, 1, 200),
  dataDir,
  dataKey: process.env.WEBX_DATA_KEY || '',
  authToken: process.env.WEBX_AUTH_TOKEN || '',
  // Firebase login is the default gate. Set WEBX_LOGIN_GATE=0 only for a
  // deliberately local single-user install that has no Firebase project.
  loginGate: process.env.WEBX_LOGIN_GATE !== '0',
  firebaseProjectId: (process.env.FIREBASE_PROJECT_ID || 'webxtestai').trim(),
  firebaseRequired: process.env.WEBX_FIREBASE_REQUIRED === '1',
  firebaseAllowedUids: (process.env.WEBX_FIREBASE_ALLOWED_UIDS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean),
  // A server-side deny list for accounts that must lose access immediately,
  // even if Firebase still considers the identity valid.
  firebaseBlockedUids: (process.env.WEBX_FIREBASE_BLOCKED_UIDS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean),
  firebaseCheckRevoked: process.env.WEBX_FIREBASE_CHECK_REVOKED === '1',
  allowPrivate: process.env.WEBX_ALLOW_PRIVATE === '1',
  integrityEnforce: process.env.WEBX_INTEGRITY_ENFORCE === '1',
  browser: enumEnv('WEBX_BROWSER', 'off', ['off', 'playwright']),
  browserPath: process.env.WEBX_BROWSER_PATH || '',
  aiKey: process.env.ANTHROPIC_API_KEY || '',
  aiModel: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6',
  aiProvider: (process.env.WEBX_AI_PROVIDER || '').trim().toLowerCase(),
  aiFallbackProvider: (process.env.WEBX_AI_FALLBACK_PROVIDER || '').trim().toLowerCase(),
  providerTimeoutMs: intEnv('WEBX_PROVIDER_TIMEOUT_MS', 20000, 2000, 60000),
  providerRetries: intEnv('WEBX_PROVIDER_RETRIES', 1, 0, 3),
  // Private PHANTOM AI bridge. The phone opens an outbound WebSocket to this
  // backend; Ollama remains bound to 127.0.0.1 on the Android device.
  phantomAgentToken: (process.env.PHANTOM_AGENT_TOKEN || '').trim(),
  phantomModel: (process.env.PHANTOM_MODEL || 'phantom-ai').trim(),
  phantomTimeoutMs: intEnv('PHANTOM_TIMEOUT_MS', 240000, 30000, 600000),
  phantomMaxTokens: intEnv('PHANTOM_MAX_TOKENS', 512, 64, 2048),
  phantomMaxContextChars: intEnv('PHANTOM_MAX_CONTEXT_CHARS', 8000, 4000, 30000),
  userScanQuota: intEnv('WEBX_USER_SCAN_QUOTA', 30, 1, 1000),
  userActiveScans: intEnv('WEBX_USER_ACTIVE_SCANS', 2, 1, 20),
  corsOrigins: (process.env.WEBX_CORS_ORIGINS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean),
  appCheckEnforce: process.env.WEBX_APP_CHECK_ENFORCE === '1'
});

module.exports = { config, ROOT };

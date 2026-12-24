'use strict';

const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const { createPool } = require('../lib/db');
const { spawnSync } = require('child_process');
const { authenticate, isAdmin } = require('../lib/auth');
const { writeAudit } = require('../lib/audit');
const { keywordIntent, aiIntent, aiAdhocSql } = require('../lib/intent');
const { executeIntent, listQuestions } = require('../lib/answer');
const { loadUsers, loadBoards, loadCoverage } = require('../lib/resolve');
const { byId } = require('../lib/catalog');
const { runAdhoc, schemaSummary } = require('../lib/adhoc');
const { generateSpec, runSpec, shapeSpecAnswer } = require('../lib/specpath');
const { parsePeriodMention, currentMonthRange, currentQuarterRange } = require('../lib/period');
const {
  getFloor, floorIso, floorLabel, refusalText,
  isActivityIntent, isActivityQuestion, classifyRange,
} = require('../lib/floor');

const CONFIG_PATH = process.env.PI_CONFIG || '/etc/planka-insights/config.json';
const VERSION = '0.3.0';
const STARTED_AT = new Date().toISOString();

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

  if (config.ai && config.ai.apiKeyFile) {
    try {
      config.ai.apiKey = fs.readFileSync(config.ai.apiKeyFile, 'utf8').trim();
    } catch {
      config.ai.apiKey = null;
    }
  }

  return config;
}

const config = loadConfig();
const pool = createPool(config.database);

// New deterministic spec path. Ships disabled; production keeps the current
// behaviour until the flag is explicitly turned on. The test harness starts a
// second instance with PI_SPEC_PATH=1.
const SPEC_PATH_ENABLED = process.env.PI_SPEC_PATH === '1' || config.specPathEnabled === true;
const LISTEN_PORT = Number(process.env.PI_PORT) || config.port || 8090;
const LISTEN_BIND = process.env.PI_BIND || config.bind || '127.0.0.1';
const QUESTION_LOG = process.env.PI_QUESTION_LOG || config.questionLog || '/var/lib/planka-insights/asked_questions.log';
const OPENCODE_CONFIGURED = Boolean(
  config.ai && config.ai.providers && config.ai.providers.opencode && config.ai.providers.opencode.baseUrl,
);

function logAskedQuestion(question) {
  if (!question) return;
  try {
    fs.appendFileSync(QUESTION_LOG, `${new Date().toISOString()}\t${String(question).replace(/[\r\n\t]+/g, ' ').slice(0, 500)}\n`);
  } catch { /* logging must never break an answer */ }
}

const rate = new Map();
let aiFailures = 0;
let lastAiFailureAt = 0;
let aiThrottles = 0;
let lastAiThrottleAt = 0;

// Conversation memory: last 5 turns per user (in-memory).
const conversations = new Map(); // userId -> [{q,intent,summary,ts}]
function getHistory(userId) {
  const arr = conversations.get(String(userId)) || [];
  return arr.slice(-5);
}
function pushHistory(userId, entry) {
  const k = String(userId);
  const arr = conversations.get(k) || [];
  arr.push(entry);
  while (arr.length > 6) arr.shift();
  conversations.set(k, arr);
}
function safeIdRow(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k,v] of Object.entries(obj)) {
    if (typeof v === 'bigint') out[k] = v.toString();
    else if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v)) out[k] = String(v);
    else if (v && typeof v === 'object') out[k] = safeIdRow(v);
    else out[k] = v;
  }
  return out;
}
function historyContext(userId) {
  const arr = getHistory(userId);
  if (!arr.length) return '';
  return arr.slice(-4).reverse().map((h, i) => {
    const rows = Array.isArray(h.rowsSample) ? h.rowsSample.slice(0,5).map(safeIdRow) : [];
    const rowStr = rows.length ? `\n  rows_sample: ${JSON.stringify(rows).slice(0,1200)}` : '';
    return `${i+1}. q="${String(h.q||'').slice(0,180)}" intent=${h.intent||''} summary="${String(h.summary||'').slice(0,180)}"${rowStr}`;
  }).join('\n');
}

// Simple in-memory cache for identical questions (mode+normalized question).
const answerCache = new Map(); // key -> {at, payload}
function cacheKey(mode, question, userId) {
  return `${mode}::${String(question||'').trim().toLowerCase().replace(/\s+/g,' ')}::${userId||''}`;
}
function getCache(mode, question, userId) {
  const k = cacheKey(mode, question, userId);
  const v = answerCache.get(k);
  if (!v) return null;
  // Cache cleared on deploy (process restart). Cap TTL to 60s for current-state/comment/ticket
  // and generally to avoid stale answers; spec path also uses 60s.
  const ttlMs = 60 * 1000;
  if (Date.now() - v.at > ttlMs) { answerCache.delete(k); return null; }
  return v.payload;
}
function setCache(mode, question, userId, payload) {
  const k = cacheKey(mode, question, userId);
  answerCache.set(k, { at: Date.now(), payload });
  if (answerCache.size > 500) {
    const oldest = [...answerCache.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
    if (oldest) answerCache.delete(oldest[0]);
  }
}

let schemaCache = { text: null, at: 0 };
async function getSchemaSummary() {
  if (schemaCache.text && Date.now() - schemaCache.at < 10 * 60 * 1000) return schemaCache.text;
  const text = await schemaSummary(pool);
  schemaCache = { text, at: Date.now() };
  return text;
}

// Hard ceiling on how many questions a day may reach the AI provider. Keeps a
// free-tier key comfortably inside its free allowance, and is a backstop in
// case a billing account is ever linked by accident: past this, the keyword
// path answers on its own.
const USAGE_PATH = process.env.PI_USAGE_PATH || '/var/lib/planka-insights/usage.json';
let aiCallsToday = 0;
let aiDay = new Date().toISOString().slice(0, 10);
let gemini429 = { countToday: 0, lastAt: null, lastStatus: null, lastMessage: null, day: aiDay };

function loadUsage() {
  try {
    const data = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    if (data.day === today) {
      aiCallsToday = Number(data.used) || 0;
      aiDay = today;
    } else {
      aiCallsToday = 0; aiDay = today;
    }
    if (data.gemini429 && data.gemini429.day === today) gemini429 = { ...gemini429, ...data.gemini429, day: today };
    else gemini429 = { countToday: 0, lastAt: null, lastStatus: null, lastMessage: null, day: today };
  } catch {}
}
function saveUsage() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    fs.mkdirSync(require('path').dirname(USAGE_PATH), { recursive: true });
    fs.writeFileSync(USAGE_PATH, JSON.stringify({ day: today, used: aiCallsToday, gemini429: { ...gemini429, day: today }, updatedAt: new Date().toISOString() }, null, 2));
  } catch (e) { console.error('[usage] save failed:', e.message); }
}
function noteGemini429(status, message) {
  const today = new Date().toISOString().slice(0, 10);
  if (gemini429.day !== today) gemini429 = { countToday: 0, lastAt: null, lastStatus: null, lastMessage: null, day: today };
  gemini429.countToday += 1;
  gemini429.lastAt = new Date().toISOString();
  gemini429.lastStatus = status || 429;
  gemini429.lastMessage = String(message || '').slice(0, 200);
  saveUsage();
}

function countAiCall(config, { provider, route, question, userId }) {
  // Count ONLY real successful provider calls (not cache hits, not keyword answers,
  // not failures, not retries that failed). Call this after a provider returns success.
  const today = new Date().toISOString().slice(0, 10);
  if (today !== aiDay) {
    aiDay = today; aiCallsToday = 0;
    gemini429 = { countToday: 0, lastAt: null, lastStatus: null, lastMessage: null, day: today };
  }
  aiCallsToday += 1;
  const entry = {
    ts: new Date().toISOString(),
    event: 'ai_call',
    provider: provider || (config && config.ai && config.ai.provider) || 'unknown',
    route: route || 'unknown',
    questionHash: crypto.createHash('sha256').update(String(question || '')).digest('hex').slice(0, 16),
    userId: userId || null,
    usedToday: aiCallsToday,
  };
  try { writeAudit((config && config.auditDir) || '/var/log/planka-insights', entry); } catch (e) { console.error('[audit] ai_call log failed:', e.message); }
  saveUsage();
  return entry;
}
loadUsage();

function aiBudget(limit) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== aiDay) {
    aiDay = today;
    aiCallsToday = 0;
    gemini429 = { countToday: 0, lastAt: null, lastStatus: null, lastMessage: null, day: today };
    saveUsage();
  }
  return { used: aiCallsToday, limit, remaining: Math.max(0, limit - aiCallsToday) };
}

function allow(userId, limit = 30, windowMs = 60000) {
  const now = Date.now();
  const entry = rate.get(userId);

  if (!entry || entry.reset < now) {
    rate.set(userId, { count: 1, reset: now + windowMs });
    return true;
  }

  entry.count += 1;
  return entry.count <= limit;
}

function corsHeaders(origin) {
  const allowed = config.corsOrigins || [];
  if (!origin) return {};

  let ok = allowed.includes('*') || allowed.includes(origin);

  // Same host, any port: the panel is served by Planka and calls the sidecar on
  // another port, which is a different origin even though it is the same machine.
  if (!ok) {
    try {
      const url = new URL(origin);
      const hosts = config.corsHosts || [];
      const schemes = ['http:', 'https:'];
      if (schemes.includes(url.protocol) && hosts.includes(url.hostname)) ok = true;
    } catch {
      ok = false;
    }
  }

  if (!ok) return null;

  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
    vary: 'origin',
  };
}

function send(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });

    req.on('error', reject);
  });
}

function bearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);

  if (match) return match[1].trim();

  const cookie = req.headers.cookie || '';
  const fromCookie = /(?:^|;\s*)accessToken=([^;]+)/.exec(cookie);
  return fromCookie ? decodeURIComponent(fromCookie[1]) : null;
}

async function coverage() {
  try {
    return await loadCoverage(pool);
  } catch {
    return {};
  }
}

async function decide(question, options = {}) {
  const [users, boards] = await Promise.all([loadUsers(pool), loadBoards(pool)]);
  const coverageInfo = await coverage();
  const history = options.history || [];
  const preferAi = options.preferAi !== false;
  const aiCfg = options.aiConfig || config.ai || {};

  let intent = null;
  let fallbackReason = null;

  const aiConfigured = Boolean(aiCfg && aiCfg.enabled && aiCfg.apiKey);
  const dailyLimit = Number(aiCfg && aiCfg.dailyLimit) || 200;
  const budget = aiBudget(dailyLimit);
  const cap0 = { used: budget.used, limit: dailyLimit, remaining: budget.remaining, hit: budget.remaining <= 0 };

  // Cost-saving: skip AI when keyword match is high-confidence.
  const keywordPre = keywordIntent(question, { users, boards, lists: (global.__pi_lastLists||[]) });
  if (keywordPre && keywordPre.intent && (keywordPre.confidence || 0) >= 0.7) {
    keywordPre.fallbackReason = 'keyword_high_confidence';
    keywordPre.aiCap = cap0;
    return keywordPre;
  }

  const hardOpen = aiFailures >= 3 && Date.now() - lastAiFailureAt < 300000;
  const throttleOpen = aiThrottles >= 5 && Date.now() - lastAiThrottleAt < 60000;
  const circuitOpen = hardOpen || throttleOpen;

  if (preferAi && aiConfigured && !circuitOpen && budget.remaining > 0) {
    try {
      intent = await aiIntent(question, aiCfg, coverageInfo, new Date(), history);
      countAiCall(config, { provider: aiCfg && aiCfg.provider, route: 'intent', question });
      aiFailures = 0;
      aiThrottles = 0;
    } catch (error) {
      const transient = error.status === undefined || error.status === 429 || error.status >= 500;
      if (error.status === 429) {
        noteGemini429(error.status, error.message);
        aiThrottles += 1; lastAiThrottleAt = Date.now();
        fallbackReason = 'ai_temporarily_limited_429';
      } else if (transient) { aiThrottles += 1; lastAiThrottleAt = Date.now(); fallbackReason = `ai_error: ${error.message}`; }
      else { aiFailures += 1; lastAiFailureAt = Date.now(); fallbackReason = `ai_error: ${error.message}`; }
      // do NOT increment aiCallsToday on failure
    }
  } else if (circuitOpen) {
    fallbackReason = hardOpen ? 'ai_circuit_open' : 'ai_temporarily_limited';
  } else if (budget.remaining <= 0) {
    fallbackReason = 'ai_daily_limit';
  } else {
    fallbackReason = 'ai_disabled';
  }

  const cap = { used: aiBudget(dailyLimit).used, limit: dailyLimit, remaining: aiBudget(dailyLimit).remaining, hit: aiBudget(dailyLimit).remaining <= 0, gemini429 };

  if (!intent || !intent.intent) {
    const keyword = keywordIntent(question, { users, boards, lists: (global.__pi_lastLists||[]) });
    keyword.fallbackReason = fallbackReason || keyword.fallbackReason || 'ai_no_intent';
    keyword.aiCap = cap;
    return keyword;
  }

  // Light guard only when AI is uncertain: count-completed (no per-person) should be B1, not B2/B3/B5.
  if ((intent.confidence ?? 0.5) < 0.8) {
    const keyword = keywordIntent(question, { users, boards, lists: (global.__pi_lastLists||[]) });
    if (keyword && keyword.intent === 'B1' && ['B2','B3','B5'].includes(intent.intent) && (keyword.confidence >= 0.7)
        && /how many (tasks?|cards?) (were |was )?(completed|done|finished)/i.test(question)
        && !/(per person|each person|everyone|by user|by assignee|assigned to|by each)/i.test(question)) {
      keyword.fallbackReason = 'keyword_override_count_completion';
      keyword.aiCap = cap;
      return keyword;
    }
  }

  intent.aiCap = cap;
  return intent;
}

function capNotice(cap) {
  if (!cap) return null;
  const g = cap.gemini429;
  const g429 = g && g.countToday ? ` Gemini 429s today: ${g.countToday} (last: ${g.lastAt || 'n/a'}).` : '';
  if (cap.hit) return `AI daily cap reached (${cap.used}/${cap.limit}). Using keyword fallback; answers may be less flexible. Cap resets next day (UTC).${g429}`;
  if (g && g.lastAt && (Date.now() - new Date(g.lastAt).getTime() < 5*60*1000)) return `AI temporarily limited (Gemini 429). Using keyword fallback for now. AI calls today: ${cap.used}/${cap.limit}.${g429}`;
  return `AI calls today: ${cap.used}/${cap.limit} (remaining ${cap.remaining}).${g429}`;
}

async function main() {
  const coverageInfo = await coverage().catch(() => ({}));

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const origin = req.headers.origin;
    const cors = corsHeaders(origin);

    if (cors === null) {
      send(res, 403, { ok: false, error: 'origin_not_allowed' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors || {});
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (route === '/insights/health' && req.method === 'GET') {
        let db = 'down';
        try {
          await pool.query('SELECT 1');
          db = 'up';
        } catch {
          db = 'down';
        }

        const dailyLimit = Number(config.ai && config.ai.dailyLimit) || 200;
        const budget = aiBudget(dailyLimit);

        send(res, 200, {
          ok: db === 'up',
          version: VERSION,
          startedAt: STARTED_AT,
          database: db,
          ai: {
            enabled: Boolean(config.ai && config.ai.enabled && config.ai.apiKey),
            provider: config.ai ? config.ai.provider : null,
            model: config.ai ? config.ai.model : null,
            tier: 'free',
            callsToday: budget.used,
            dailyLimit: budget.limit,
            remainingToday: budget.remaining,
          },
          reportingFloor: {
            iso: floorIso(config),
            label: floorLabel(config),
          },
          coverage: {
            historyStart: coverageInfo.start || null,
            historyEnd: coverageInfo.end || null,
            liveFrom: coverageInfo.plankaStart || null,
          },
        }, cors);
        return;
      }

      const token = bearer(req);
      const auth = await authenticate(token, config, req.headers.cookie);
      const user = auth.user;

      if (!user) {
        // names only, never values
        const cookieNames = String(req.headers.cookie || '')
          .split(';')
          .map((c) => c.split('=')[0].trim())
          .filter(Boolean);

        console.error(
          '[auth] unauthenticated',
          JSON.stringify({
            reason: auth.reason,
            detail: auth.detail || null,
            hasBearer: Boolean(token),
            bearerSource: req.headers.authorization ? 'header' : token ? 'cookie' : 'none',
            cookieNames,
            origin: req.headers.origin || null,
          }),
        );

        send(
          res,
          401,
          { ok: false, error: 'unauthenticated', reason: auth.reason, detail: auth.detail || null },
          cors,
        );
        return;
      }

      if (!isAdmin(user)) {
        writeAudit(config.auditDir, {
          ts: new Date().toISOString(),
          event: 'denied',
          user: { id: user.id, username: user.username, role: user.role },
          ip: req.socket.remoteAddress,
        });
        send(res, 403, { ok: false, error: 'admin_only' }, cors);
        return;
      }

      if (!allow(user.id)) {
        send(res, 429, { ok: false, error: 'rate_limited' }, cors);
        return;
      }

      if (route === '/insights/questions' && req.method === 'GET') {
        send(res, 200, { ok: true, questions: listQuestions() }, cors);
        return;
      }

      if (route === '/insights/models' && req.method === 'GET') {
        const current = config.ai || {};
        // Curated list: only expose providers configured on this installation.
        const opencodeModels = [
          { id: 'opencode/deepseek-v4.1-flash-free', label: 'OpenCode · DeepSeek V4.1 Flash Free', provider: 'opencode' },
          { id: 'opencode/iceman-free', label: 'OpenCode · Iceman Free', provider: 'opencode' },
          { id: 'opencode/big-pickle', label: 'OpenCode · Big Pickle', provider: 'opencode' },
          { id: 'opencode/nemotron-3.5-lightning-free', label: 'OpenCode · Nemotron 3.5 Lightning Free', provider: 'opencode' },
          { id: 'opencode/nemotron-3.5-super-vl-free', label: 'OpenCode · Nemotron 3.5 Super VL Free', provider: 'opencode' },
          { id: 'opencode/mimo-v2.6-flash-free', label: 'OpenCode · MiMo V2.6 Flash Free', provider: 'opencode' },
          { id: 'opencode/flint-40b-free', label: 'OpenCode · Flint 40B Free', provider: 'opencode' },
          { id: 'opencode/hy4-flash-free', label: 'OpenCode · Hy4 Flash Free', provider: 'opencode' },
          { id: 'opencode/tidepool-alpha-free', label: 'OpenCode · Tidepool Alpha Free', provider: 'opencode' },
          { id: 'opencode/seaglass-alpha-free', label: 'OpenCode · Seaglass Alpha Free', provider: 'opencode' },
          { id: 'opencode/tinsel-alpha-free', label: 'OpenCode · Tinsel Alpha Free', provider: 'opencode' },
          { id: 'opencode/subq-savant-1.4-free', label: 'OpenCode · SubQ Savant 1.4 Free', provider: 'opencode' },
          { id: 'opencode/muse-ember-1.1-free', label: 'OpenCode · Muse Ember 1.1 Free', provider: 'opencode' },
        ];
        const groqModels = [
          { id: 'openai/gpt-oss-20b', label: 'Groq · gpt-oss-20b (fast)', provider: 'groq' },
          { id: 'openai/gpt-oss-120b', label: 'Groq · gpt-oss-120b (better)', provider: 'groq' },
          { id: 'llama-3.1-8b-instant', label: 'Groq · llama-3.1-8b-instant', provider: 'groq' },
          { id: 'llama-3.3-70b-versatile', label: 'Groq · llama-3.3-70b-versatile (if available)', provider: 'groq' },
        ];
        const provider = String(current.provider || '').toLowerCase();
        const models = [
          ...(OPENCODE_CONFIGURED ? opencodeModels : []),
          ...(['groq', 'openai', 'openai-compatible', ''].includes(provider) ? groqModels : []),
        ];
        send(res, 200, { ok: true, provider: current.provider || null, current: current.model || null, models }, cors);
        return;
      }

      if (route === '/insights/whoami' && req.method === 'GET') {
        send(res, 200, { ok: true, user }, cors);
        return;
      }

      if (route === '/insights/report' && req.method === 'GET') {
        const REPORT_TYPES = new Set(['cards-by-list', 'overdue', 'workload', 'aging']);
        const type = String(url.searchParams.get('type') || '').toLowerCase();
        const rawFormat = String(url.searchParams.get('format') || 'csv').toLowerCase();
        const format = rawFormat === 'pdf' ? 'pdf' : 'csv';
        const board = String(url.searchParams.get('board') || '').trim();
        if (!REPORT_TYPES.has(type)) {
          send(res, 400, { ok: false, error: 'invalid_report_type' }, cors);
          return;
        }
        const ext = format === 'pdf' ? 'pdf' : 'csv';
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeBoard = board.replace(/[^A-Za-z0-9_-]+/g, '_') || 'all-boards';
        const tmpDir = '/tmp/planka-reports';
        try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
        const outFile = `${tmpDir}/${type}-${safeBoard}-${stamp}.${ext}`;
        const args = ['/opt/planka-reports/planka-report.js', type, '--format', format, '--out', outFile];
        if (board) args.push('--board', board);
        const run = spawnSync('/usr/bin/node', args, { encoding: 'utf8', timeout: 30000 });
        if (run.error || run.status !== 0) {
          try { fs.unlinkSync(outFile); } catch {}
          send(res, 500, { ok: false, error: 'report_generation_failed', detail: (run.stderr || run.error && run.error.message || '').slice(0, 300) }, cors);
          return;
        }
        let buf;
        try { buf = fs.readFileSync(outFile); } catch (e) {
          send(res, 500, { ok: false, error: 'report_read_failed' }, cors);
          return;
        }
        try { fs.unlinkSync(outFile); } catch {}
        writeAudit(config.auditDir, {
          ts: new Date().toISOString(),
          event: 'report',
          user: { id: user.id, username: user.username, role: user.role },
          ip: req.socket.remoteAddress,
          report: type, format, board: board || null, bytes: buf.length,
        });
        const filename = `planka-${type}-${safeBoard}-${stamp.slice(0, 10)}.${ext}`;
        res.writeHead(200, {
          ...(cors || {}),
          'content-type': format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': buf.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(buf);
        return;
      }

      if (route === '/insights/ask' && (req.method === 'POST' || req.method === 'GET')) {
        const body = req.method === 'POST' ? await readBody(req) : {};
        const question = String(body.question || url.searchParams.get('q') || '').trim();
        logAskedQuestion(question);
        const rawMode = String(body.mode || url.searchParams.get('mode') || 'auto').toLowerCase();
        const mode = rawMode === 'explore' ? 'explore' : (rawMode === 'report' ? 'report' : 'auto');
        const requestedModel = String(body.model || url.searchParams.get('model') || '').trim();
        const allowedModels = new Set([
          'openai/gpt-oss-20b','openai/gpt-oss-120b','llama-3.1-8b-instant','llama-3.3-70b-versatile',
          'opencode/deepseek-v4.1-flash-free','opencode/iceman-free','opencode/big-pickle',
          'opencode/nemotron-3.5-lightning-free','opencode/nemotron-3.5-super-vl-free','opencode/mimo-v2.6-flash-free',
          'opencode/flint-40b-free','opencode/hy4-flash-free','opencode/tidepool-alpha-free',
          'opencode/seaglass-alpha-free','opencode/tinsel-alpha-free','opencode/subq-savant-1.4-free',
          'opencode/muse-ember-1.1-free'
        ]);
        const reqModel = (requestedModel && allowedModels.has(requestedModel) && (!requestedModel.startsWith('opencode/') || OPENCODE_CONFIGURED))
          ? requestedModel
          : ((config.ai && config.ai.model) || 'openai/gpt-oss-20b');
        const reqAi = reqModel.startsWith('opencode/') ? (config.ai || {}) : { ...(config.ai||{}), model: reqModel };
        const CERTIFIED_REPORT_INTENTS = new Set([
          // demo-certified
          'A5','A11','A12','A13','B2','B11','C1','D6','D7','R1','R2','R3','T1','L1','LC1',
          // existing safe/tested intents kept certified so self-test stays green
          'A1','A2','A3','A4','A6','A7','A8','A9','A10','B1','B3','B5','C2','C3','C4','C5','C6','D1','D2','D3','D4','D5','D7','D8','D9','E1','E2','E3','E4','F1','F2','F3','F4','G1','G2','G3','G4','G5'
        ]);
        // Single shared floor: intents, SQL, ad-hoc validation and AI prompts.
        const FLOOR = getFloor(config);
        const FLOOR_ISO = floorIso(config);
        const FLOOR_LABEL = floorLabel(config);
        const FLOOR_REFUSAL = refusalText(config);
        let cutoffNotice = null;

        if (!body.intentId && question.length === 0) {
          const labels = labelFor(null, { clarification: true });
          send(res, 200, {
            ok: true, mode, question: question || null,
            intent: { id: null, title: 'Needs clarification', resolvedBy: 'none', confidence: 0, fallbackReason: 'empty_question' },
            params: {},
            meta: { mode, reportMode: mode === 'report', cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, understoodAs: 'Empty question', ...labels },
            answer: {
              understoodAs: 'Empty question',
              summary: "Please type a question. For example: 'cards in Doing', 'who is working on <card name>', 'comments on <card name>', 'overdue cards', 'monthly report'.",
              columns: ['suggestion'],
              rows: [
                { suggestion: 'cards in Doing' },
                { suggestion: 'who is working on <card name>' },
                { suggestion: 'comments on <card name>' },
                { suggestion: 'overdue cards' },
                { suggestion: 'monthly report' }
              ],
              rowCount: 5
            }
          }, cors);
          return;
        }
        if (!body.intentId && question.length < 3) {
          send(res, 400, { ok: false, error: 'question_too_short' }, cors);
          return;
        }

        // Cache identical questions (per user+mode).
        const cached = !body.intentId ? getCache(mode, question, user.id) : null;
        if (cached) {
          send(res, 200, { ...cached, cached: true, meta: { ...(cached.meta||{}), cached: true } }, cors);
          return;
        }

        const history = getHistory(user.id);
        let intent;
        let aiCapInfo = null;

        const genericCardsTasksOnly = (q) => {
          const raw = String(q || '').trim().toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim();
          if (!raw) return false;
          const tokens = raw.split(' ').filter(Boolean);
          const allowed = new Set(['show','list','all','the','me','my','please','pls','just','card','cards','task','tasks']);
          if (!tokens.length || !tokens.every(t => allowed.has(t))) return false;
          if (!tokens.some(t => t === 'card' || t === 'cards' || t === 'task' || t === 'tasks')) return false;
          const knownLists = ['daily-completed-tasks','tasks daily','on hold tasks','to do','doing','done','archive'];
          const lowerQ = String(q || '').toLowerCase();
          if (knownLists.some(name => lowerQ.includes(name))) return false;
          return true;
        };

        if (!body.intentId && genericCardsTasksOnly(question)) {
          const labels = labelFor(null, { clarification: true });
          send(res, 200, {
            ok: true, mode, question: question || null,
            intent: { id: null, title: 'Needs clarification', resolvedBy: 'generic-cards-clarification', confidence: 1, fallbackReason: 'generic_cards_only' },
            params: {},
            meta: { mode, reportMode: mode === 'report', cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, understoodAs: question || null, ...labels },
            answer: {
              understoodAs: question || null,
              summary: 'Which cards do you want? Pick a list, or ask for a specific card.',
              columns: ['suggestion'],
              rows: [
                { suggestion: 'Cards in Doing' },
                { suggestion: 'Cards in To Do' },
                { suggestion: 'Overdue cards' }
              ],
              rowCount: 3
            }
          }, cors);
          return;
        }

        if (body.intentId) {
          if (!byId.has(body.intentId)) {
            send(res, 400, { ok: false, error: 'unknown_intent' }, cors);
            return;
          }
          intent = {
            intent: body.intentId,
            from: body.from || null, to: body.to || null,
            board: body.board || null, user: body.user || null,
            n: body.n ?? null, text: body.text || null,
            confidence: 1, resolvedBy: 'picker',
          };
        } else {
          // AUTO/EXPLORE: OpenCode model path (read-only DB via ro-sql wrapper) or AI-SQL-only Groq path.
          // REPORT: keep existing certified routing.
          if (mode !== 'report' && reqModel.startsWith('opencode/') && !SPEC_PATH_ENABLED && OPENCODE_CONFIGURED) {
            const hist = getHistory(user.id).slice(-4).map((h,i)=>`${i+1}. Q: ${h.q}\nA: ${h.summary||''}`).join('\n');
            const prompt = `You are Planka Insights Bot. Use ONLY this command for DB access: /opt/planka-insights/bin/ro-sql "<SQL>" . It is READ-ONLY (SELECT/WITH/EXPLAIN only). Never attempt writes. Never use any other tool.\nDatabase: Planka Postgres, schema analytics. Key views: v_cards, v_card_members, v_users, v_lists, v_boards, v_comments_effective, v_completion_events, v_events. v_tasks are checklist subtasks only (often unassigned). Card assignment/workload = v_card_members. Completed tasks/cards per person = v_completion_events joined to v_card_members/v_users, count distinct coalesce(card_id::text,card_ext_id), occurred_at >= '2026-11-30T18:30:00.000Z'. Use ILIKE '%name%' for names.\nConversation history:\n${hist || '(none)'}\n\nUser question: ${question}\n\nAnswer clearly and concisely with real data from DB. If ambiguous, ask a short clarification.`;
            const env = { ...process.env, HOME:'/home/sam' };
            const r = spawnSync('sudo', ['-u', 'sam', '/usr/local/bin/opencode', 'run', '--model', reqModel, '--agent', 'planka', prompt], {
              cwd: '/opt/planka-insights/opencode/work',
              env,
              encoding: 'utf8',
              timeout: 120000,
              maxBuffer: 2*1024*1024,
            });
            const out = (r.stdout || '').toString().replace(/\x1b\[[0-9;]*m/g,'').trim();
            const err = (r.stderr || '').toString().trim();
            if (r.status !== 0 || !out || /Free usage limit reached|Model unavailable|Error:/i.test(out) && out.length < 300) {
              const msg = (out || err || 'OpenCode failed').slice(0, 400);
              send(res, 200, { ok:true, mode, question: question||null, intent:{id:'OPENCODE',title:'OpenCode chat',resolvedBy:'opencode',confidence:0}, params:{}, meta:{mode, model:reqModel, provider:'opencode'}, answer:{ summary:`OpenCode model error: ${msg}`, columns:['suggestion'], rows:[{suggestion:'Try another model from picker'},{suggestion:'Use Groq model from picker'}], rowCount:2 } }, cors);
              return;
            }
            const result = { ok:true, mode, question: question||null, intent:{id:'OPENCODE',title:'OpenCode chat',resolvedBy:'opencode',confidence:1, model:reqModel}, params:{}, meta:{mode, model:reqModel, provider:'opencode', source:'OpenCode headless (read-only DB tool)'}, answer:{ summary: out, columns:[], rows:[], rowCount:0 } };
            pushHistory(user.id, { q: question, intent: 'OPENCODE', summary: out.slice(0,300), rowsSample: [], ts: Date.now() });
            const payload = { ok:true, question: question||null, ...result };
            setCache(mode, question+ '::' + reqModel, user.id, payload);
            send(res, 200, payload, cors);
            return;
          }
          if (mode !== 'report') {
            const dl = Number(config.ai && config.ai.dailyLimit) || 200;
            const b = aiBudget(dl);
            aiCapInfo = { used: b.used, limit: dl, remaining: b.remaining, hit: b.remaining <= 0, gemini429 };
            // Certified/keyword intents first in every mode; AI-SQL/spec only as fallback.
            const [users, boards] = await Promise.all([loadUsers(pool), loadBoards(pool)]);
            const kw = keywordIntent(question, { users, boards, lists: (global.__pi_lastLists||[]) });
            const kwMismatch = (kw && kw.intent) ? constraintMismatch(question, kw.intent) : null;
            if (kw && kw.intent && !specPathPreferred(question, kwMismatch, kw)) {
              intent = kw;
              intent.resolvedBy = 'keyword(certified)';
              intent.aiCap = aiCapInfo;
            } else if (SPEC_PATH_ENABLED) {
              intent = {
                intent: null,
                resolvedBy: 'spec-path',
                confidence: 0,
                fallbackReason: kwMismatch || 'spec_path',
                aiCap: aiCapInfo,
                useSpec: true,
              };
            } else {
              intent = { intent: null, resolvedBy: 'ai-sql-only', confidence: 0, fallbackReason: 'forced_ai_sql_only', aiCap: aiCapInfo };
            }
          } else {
            // REPORT: AI router is primary; keyword fallback only when AI unavailable/cap hit.
            // Exception: specific-card T1 comment/lookup questions and L1 list lookups run before AI (deterministic).
            const [usersT, boardsT] = await Promise.all([loadUsers(pool), loadBoards(pool)]);
            const listsT = (await pool.query("SELECT list_name FROM analytics.v_lists WHERE lower(coalesce(list_type,'')) <> 'trash' ORDER BY list_name")).rows;
            global.__pi_lastLists = listsT;
            const kwT = keywordIntent(question, { users: usersT, boards: boardsT, lists: listsT });
            const noAi = req.headers['x-planka-insights-no-ai'] === '1' || process.env.PI_DISABLE_AI === '1';
            if (kwT && kwT.intent === 'T1' && kwT.text && !specPathPreferred(question, null, kwT)) {
              intent = kwT;
              intent.resolvedBy = 'keyword(certified)';
            } else if (kwT && kwT.intent === 'L1') {
              intent = kwT;
              intent.resolvedBy = 'keyword(certified)';
            } else if (kwT && kwT.intent === 'LC1') {
              intent = kwT;
              intent.resolvedBy = 'keyword(certified)';
            } else {
              intent = await decide(question, { history, preferAi: !noAi, aiConfig: reqAi });
            }
            aiCapInfo = intent?.aiCap || null;
          }
        }

        // Person-filtered completion phrasing: "task(s) completed by X" => B2 (assigned-credit, person filter)
        // not B1 (mover-event list). Keeps credit rules/SQL unchanged; only routing choice.
        if (intent && intent.intent === 'B1' && intent.user) {
          const ql = String(question||'').toLowerCase();
          if (/(complet(?:ed|e)|done|finished)\s+by/.test(ql) && !/(moved?\s+by|moved?\s+to)/.test(ql)) {
            intent.intent = 'B2';
            intent.resolvedBy = (intent.resolvedBy||'keyword') + '+person-completion';
          }
        }

        // Enforce IST-aware period parsing when the question includes a time mention.
        const parsedPeriod = parsePeriodMention(question);
        if (parsedPeriod && intent && intent.intent) {
          intent.from = parsedPeriod.from;
          intent.to = parsedPeriod.to;
        }
        // Explicit ISO date range fallback (deterministic).
        if (intent && intent.intent && question) {
          const m = question.match(/(20\d{2}-\d{2}-\d{2}).*?(20\d{2}-\d{2}-\d{2})/);
          if (m) {
            const fromD = new Date(m[1] + 'T00:00:00+05:30');
            const toD = new Date(m[2] + 'T00:00:00+05:30');
            if (!Number.isNaN(fromD.getTime()) && !Number.isNaN(toD.getTime()) && toD > fromD) {
              // if parser didn't find, or if AI gave obviously wrong range, prefer explicit
              if (!parsedPeriod) { intent.from = fromD.toISOString(); intent.to = toD.toISOString(); }
            }
          }
        }

        // Follow-up memory: explicit follow-up phrasing or pronoun/reference to previous results.
        const looksFollowUp = !!(question && /(\bwhat about\b|\bhow about\b|\bsame (for|thing|question)?\b|\band for\b|\bfor him\b|\bfor her\b|\bfor them\b|\balso for\b|\b(these|those|them|that one|the first one|the second one|previous|above|same list)\b|\brank (these|those|them)\b|\bonly (that|this|the first|the latest|the newest|the oldest)\b)/i.test(question));
        if (looksFollowUp && history.length) {
          const last = [...history].reverse().find(h => h.intent);
          if (last) {
            const hasOwnIntentSignal = /\b(rank|sort|filter|only|latest|newest|oldest|first|created|completed|done|overdue|assigned|comment|moved|hold|doing|todo|archive|how many|which|who|show|list)\b/i.test(question||'');
            if (intent && !intent.intent && last.intent && !hasOwnIntentSignal) { intent.intent = last.intent; intent.resolvedBy = (intent.resolvedBy||'followup') + '+memory'; intent.confidence = Math.max(intent.confidence||0,0.55); }
            if (intent && intent.intent && !intent.user && last.user) intent.user = last.user;
            if (intent && intent.intent && !intent.from && !intent.to && last.from) { intent.from = last.from; intent.to = last.to || null; }
            if (intent && intent.intent && !intent.board && last.board) intent.board = last.board;
          }
        }

        // Demoted demo guards: only as fallback when routing was NOT confident AI.
        // Exception: unambiguous count-completed-today/week phrasing always normalizes to B11.
        const aiResolvedConfident = intent && intent.resolvedBy === 'ai' && (intent.confidence ?? 0) >= 0.72;
        if (intent && intent.intent && question) {
          const _isPerPerson = /(per person|each person|everyone|by user|by assignee|assigned to|by each|per user)/i.test(question);
          if (/^cards?\s+completed\s+(today|this week)(\s*\(.*\))?\s*$/i.test(question.trim()) && !_isPerPerson) {
            intent.intent = 'B11'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+norm';
          }
        }
        if (!aiResolvedConfident && intent && intent.intent && question) {
          const isPerPerson = /(per person|each person|everyone|by user|by assignee|assigned to|by each|per user)/i.test(question);
          if (/total\s+active\s+cards?\s+vs\s+archived|active\s+cards?\s+vs\s+archived|total\s+active\s+vs\s+archived/i.test(question)) {
            intent.intent = 'A11'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
          if (!isPerPerson && /(cards?|tasks?)\s+(completed|done|finished)\s+(this|today|last)\s*(week|month|day)?/i.test(question) && /(today|this week|last week|this month|last month)/i.test(question)) {
            intent.intent = 'B11'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
          if (!isPerPerson && /^cards?\s+completed\s+(today|this week)(\s*\(.*\))?\s*$/i.test(question.trim())) {
            intent.intent = 'B11'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
          if (/daily tasks?.*auto[- ]?moved|auto[- ]?moved.*daily tasks?|daily tasks? auto/i.test(question)) {
            intent.intent = 'D6'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
          if (/^cards?\s+currently\s+in\s+doing\s*$/i.test(question.trim())) {
            intent.intent = 'A13'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
          if (/^cards?\s+currently\s+(on\s+hold|in\s+on\s+hold)\s*$/i.test(question.trim())) {
            intent.intent = 'A12'; intent.resolvedBy = (intent.resolvedBy||'keyword') + '+guard';
          }
        }

        function constraintMismatch(question, intentId) {
          const q = String(question || '').toLowerCase();
          const id = String(intentId || '');
          const hasNoDue = /\b(no|without|missing|empty|null|blank)\s+(due\s*date|due\b|deadline)\b|\b(due\s*date|due|deadline)\s*(is\s*)?(missing|empty|null|blank|none)\b/.test(q);
          const hasDueSoon = /\b(due\s+soon|due\s+this\s+week|due\s+today|due\s+tomorrow|coming\s+due|upcoming\s+due)\b/.test(q);
          const hasLabel = /\b(label|labels|tag|tags)\b/.test(q);
          const hasOlderThan = /\b(older than|more than|over)\s+\d+\s+days?\b/.test(q);
          const hasNoComment = /\b(no comments?|never (had|received) (a|any) comments?|never commented|without (any )?comments?|zero comments?|have never had (a|any) comments?)\b/.test(q);
          const hasNoMember = /\b(no members?|without members?|no assignee|unassigned|not assigned)\b/.test(q);
          const hasListFilter = /\b(in\s+(to\s?do|todo|backlog|doing|on\s*hold|done|daily[- ]completed([- ]tasks)?|archive|archived))\b|\b(to\s?do|todo|backlog|on\s*hold|daily[- ]completed([- ]tasks)?)\s+(cards?|tasks?|items?|tickets?)\b|\b(doing)\s+(for|right now|now)\b|\b(daily[- ]completed([- ]tasks)?\s+list)\b/.test(q);
          const hasMultiMember = /\b(more than one|multiple|two or more|2\+|at least \d+|more than \d+)\s+(person|people|member|members|assignee|assignees|owner|owners)\b|\b(assigned to|with)\s+(more than one|multiple|two or more|2\+|at least \d+|more than \d+)\b/.test(q);
          const hasLatestOnly = /\b(latest|newest|most recent|last created|recently created|just created|only the latest|only 1|top 1|single latest|last card (completed|done|finished)|last (completed|done|finished) card|most recently (completed|done|finished)|(finished|completed|done) most recently)\b/.test(q);
          const hasLastN = /\b(last|latest|recent|newest|oldest|first|top)\s+(\d+)\s+(task|tasks|card|cards|ticket|tickets|comments?)\b|\b(\d+)\s+(newest|latest|recent|oldest|first|last)\s+(task|tasks|card|cards|ticket|tickets|comments?)\b|\b(\d+)\s+(cards?|tasks?|tickets?)\s+(were\s+)?(created|completed|done|finished|moved)\s+(most\s+)?recently\b/.test(q);
          const hasCreatedToday = /\b(created|made|added)\s+(today|yesterday|this week|this month)\b|\b(today|yesterday|this week|this month)\b.*\b(created|made|added)\b/.test(q);
          const qTrim = q.replace(/[?\s]+$/,'').trim();
          const multiQ = (qTrim.match(/\?\s*\S/g) || []).length >= 1; // a ? followed by more text = second question
          const isCompoundRaw = multiQ || /\b(and also|and what|and which|and show|plus|also show|and give|and list|and tell)\b/.test(q);
          const firstAndLatest = /(first|1st|oldest|earliest).*(latest|newest|most recent|last)|(latest|newest|most recent|last).*(first|1st|oldest|earliest)/.test(q);
          const isCompound = isCompoundRaw && !(id === 'D9' && firstAndLatest);
          // intents that natively handle these constraints
          if (hasNoDue) {
            // no certified intent currently filters "no due date"; A5 means overdue (has due)
            return 'no_due_date_filter';
          }
          if (hasDueSoon && id !== 'A5_due_soon') return 'due_soon_filter';
          if (hasLabel) return 'label_filter';
          if (hasOlderThan && !['A6','A8'].includes(id)) return 'age_filter';
          if (hasNoComment) return 'no_comment_filter';
          if (hasNoMember && !['A4'].includes(id)) return 'no_member_filter';
          if (hasMultiMember) return 'member_count_filter';
          const completionLatest = /\b(completed|done|finished)\b/.test(q);
          if (hasLatestOnly && (!['D8','D9','B5','C3','D2','E1'].includes(id) || (id === 'D8' && completionLatest))) return 'latest_only_filter';
          if (hasLastN && id !== 'D8_lastn') return 'last_n_filter';
          if (hasCreatedToday && hasLatestOnly && id === 'D8') return 'time_filter_with_latest';
          const wantsOnlyOldest = /\b(oldest|first|earliest)\b/.test(q) && !/\b(latest|newest|most recent|last)\b/.test(q);
          const wantsOnlyNewest = /\b(latest|newest|most recent|last)\b/.test(q) && !/\b(oldest|first|earliest)\b/.test(q);
          if (id === 'D9' && (wantsOnlyOldest || wantsOnlyNewest)) return 'single_side_filter';
          if (id === 'D9' && /\b(still open|open only|that is open|which is open)\b/.test(q)) return 'open_filter';
          if (isCompound) return 'compound_question';
          const isPerListQuestion = /\b(per list|each list|every list|by list|in each list|cards in (the )?lists)\b/.test(q);
          if (hasListFilter && (!['A1','A10','A2','A7','A12','A13'].includes(id) || (id === 'A1' && !isPerListQuestion))) return 'list_filter';
          const hasMoved = /\bmoved\b/.test(q);
          const hasCompletedWord = /\b(completed|done|finished)\b/.test(q);
          if (['B1','B2','B3','B4','B5','B6','B10','B11'].includes(id) && hasMoved && !hasCompletedWord) return 'moved_not_completed';
          if (['A12','A1','A13','A2'].includes(id) && hasMoved) return 'move_event_filter';
          const hasPositionalCard = /\b(before|after|right before|right after|previous to|next to)\b/.test(q) && /\b(card|task)\b/.test(q);
          if (['D8','D9'].includes(id) && hasPositionalCard) return 'positional_card_filter';
          return null;
        }

        // Spec path is preferred when the certified intent cannot express a
        // constraint the question contains. When the flag is off this is never
        // consulted (production behaviour is unchanged).
        function specPathPreferred(q, mismatch, kw) {
          const ql = String(q || '').toLowerCase();
          // A generic "card ... comments" phrase is not a ticket lookup; only a
          // real card name should reach the certified ticket path.
          if (kw && kw.intent === 'L1') {
            return false; // certified list lookup
          }
          if (kw && kw.intent === 'LC1') {
            return false; // certified list-comments lookup
          }
          if (kw && kw.intent === 'T1') {
            const text = String(kw.text || '').toLowerCase();
            // Specific-card comment lookup ("Comments on <card>") stays on T1.
            // Aggregate comment questions (per person/per card/trend/board) go to spec/AI-SQL.
            const aggComment = /\b(per\s+(person|user|card)|each\s+(person|user|card)|trend|board|everyone|all\s+cards|cards?\s+with)\b/.test(ql)
              || /\bhow\s+many\s+comments?\b/.test(ql);
            if (aggComment) return true;
            // Generic/aggregate card-text patterns (not a specific title)
            const genericText = /^(most|top|least|fewest|never|without|no|cards|all|any|each|every|total|count|how many)\b/.test(text)
              || /\b(most|top|least|fewest|never|without|no comments?|cards?\s+with|all\s+cards|any\s+cards|how many)\b/.test(text);
            if (text && genericText && text.split(/\s+/).length <= 6) return true;
            // Specific card lookup/comment: prefer T1 even if constraintMismatch fired on words inside the card title.
            if (text) return false;
            if (mismatch) return true;
            return false;
          }
          if (mismatch) return true;
          if (/who (created|made|added)\b/.test(ql) && /\bcard\b/.test(ql)
              && !/\b(most|per person|each|everyone|all|total|how many)\b/.test(ql)) return true;
          if (/\b(no|zero)\s+comments?\b|\bnever\s+(got|had|received)\s+(a|any)?\s*comments?\b|\bwithout\s+(any\s+)?comments?\b/.test(ql)) return true;
          if (/\b(moved|moved into|moved to|went to)\b/.test(ql) && /\b(card|task|ticket)\b/.test(ql)) return true;
          return false;
        }

        const isCertified = intent && intent.intent && CERTIFIED_REPORT_INTENTS.has(intent.intent);
        const mismatch = (intent && intent.intent) ? constraintMismatch(question, intent.intent) : null;
        const wantsReport = (mode === 'report') || (mode === 'auto' && isCertified && !mismatch);

        function floorRefusal() {
          return {
            ok: true, mode, question: question || null,
            intent: { id: null, title: 'Before reporting start', resolvedBy: 'floor' },
            params: {},
            meta: {
              mode, reportMode: mode === 'report', certified: mode === 'report' ? true : undefined,
              cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, refused: 'pre_floor',
              aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo),
            },
            answer: {
              summary: `${FLOOR_REFUSAL} I can answer from ${FLOOR_LABEL} onward — for example "monthly report", "tasks completed per user this month", or "cards created since 1 Dec".`,
              columns: ['suggestion'],
              rows: [
                { suggestion: 'Monthly report' },
                { suggestion: 'Tasks completed per user this month' },
                { suggestion: 'Cards created since 1 Dec' },
              ],
              rowCount: 3,
            },
          };
        }

        // Default period for the certified performance reports.
        if (intent && intent.intent && ['R1', 'R2', 'R3'].includes(intent.intent)) {
          const asksMonth = /month/i.test(question) && !/quarter/i.test(question);
          const period = intent.intent === 'R1'
            ? 'month'
            : (intent.intent === 'R2' ? 'quarter' : (asksMonth ? 'month' : 'quarter'));
          intent.reportPeriod = period;
          if (!intent.from && !intent.to) {
            const range = period === 'month' ? currentMonthRange() : currentQuarterRange();
            intent.from = range.from;
            intent.to = range.to;
          }
        }

        const activity = intent && intent.intent && isActivityIntent(intent.intent);

        // HARD FLOOR: activity is only reported from 1 Dec 2026 (all modes).
        if (activity) {
          const cls = classifyRange(intent.from, intent.to, FLOOR);
          if (cls === 'pre') {
            send(res, 200, floorRefusal(), cors);
            return;
          }
          if (cls === 'straddle') {
            intent.from = FLOOR_ISO;
            cutoffNotice = `Showing only from ${FLOOR_LABEL} (reporting start); earlier activity is not reported.`;
          } else if (cls === 'none') {
            intent.from = FLOOR_ISO;
          }
        }

        const aiConfigured = Boolean(reqAi && reqAi.enabled && reqAi.apiKey);

        // Specific-card creator question should not use aggregate D1/D2 / card-search without creator
        if (intent && ['D1','D2','A10','T1'].includes(intent.intent)) {
          const ql = String(question||'').toLowerCase();
          if (/who (created|made|added)\b/.test(ql) && /\bcard\b/.test(ql) && !/\b(most|per person|each|everyone|all|total|how many)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('specific_card_creator')) return;
          }
        }
        // D8/D9 don't support creator/assignee-specific "created by X" filters; use AI SQL
        if (intent && ['D8','D9'].includes(intent.intent)) {
          const ql = String(question||'').toLowerCase();
          if (/\b(created|made|added)\s+by\b/.test(ql) || /\bwho made\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('creator_filter_on_latest')) return;
          }
          if (/\b(before|after|right before|right after|previous to|next to)\b/.test(ql) && /\b(card|task)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('positional_card_query')) return;
          }
        }
        if (intent && intent.intent === 'C3') {
          const ql = String(question||'').toLowerCase();
          if (/\b(last|latest|most recent|recently)\b/.test(ql) && !/\bmost\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('recent_commenter_not_top')) return;
          }
        }
        if (intent && intent.intent === 'A5') {
          const ql = String(question||'').toLowerCase();
          if (/\bhave due dates?\b|\bwith due dates?\b|\bdue dates?\b/.test(ql) && !/\boverdue\b|\bpast due\b|\blate\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('due_date_filter')) return;
          }
        }
        if (intent && intent.intent === 'G2') {
          const ql = String(question||'').toLowerCase();
          if (/duplicate\b.*\bcards?\b|\bcards?\b.*duplicate/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('duplicate_cards')) return;
          }
        }
        if (intent && intent.intent === 'B11') {
          const ql = String(question||'').toLowerCase();
          if (/\bmoved\b/.test(ql) && !/\b(completed|done|finished)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('moved_not_completed')) return;
          }
        }
        if (intent && intent.intent === 'A3') {
          const ql = String(question||'').toLowerCase();
          if (/\b(least|fewest|lowest|minimum)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('least_cards')) return;
          }
        }
        // Comments/status on a specific card: prefer certified T1 ticket lookup when a card name is present.
        // Only fall back to exploratory AI-SQL when there is no resolvable card target.
        if (intent && ['C4','T1'].includes(intent.intent)) {
          const ql = String(question||'').toLowerCase();
          const hasCardTarget = !!(intent.text && String(intent.text).trim());
          if (/comments?\s+on\b/.test(ql) && !/comments?\s+on\s+(the\s+)?board\b/.test(ql)) {
            if (!hasCardTarget && !SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('comments_on_specific_card')) return;
            // named-card comment question -> let certified T1 handler run
          }
          if (/status of\b/.test(ql) && /\bcard\b/.test(ql)) {
            if (!hasCardTarget && !SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('card_status_lookup')) return;
          }
        }
        if (intent && intent.intent === 'A10') {
          const ql = String(question||'').toLowerCase();
          if (/\b(done or still open|still open|open or done|is .* done|is .* open|status)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('card_status_lookup')) return;
          }
        }
        if (intent && ['A12','A1','A13'].includes(intent.intent)) {
          const ql = String(question||'').toLowerCase();
          if (/\b(moved|moved into|moved to|went to)\b/.test(ql)) {
            if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('list_move_event')) return;
          }
        }

        const refersToPrevious = /\b(from|among|of|in)\s+(those|these|them|that list|the above|previous|same)\b|\b(those|these)\s+(cards|tasks|ones|results)\b/i.test(question||'');
        if (refersToPrevious) {
          const lastWithRows = [...history].reverse().find(h => Array.isArray(h.rowsSample) && h.rowsSample.length);
          if (lastWithRows) {
            const rows = lastWithRows.rowsSample;
            const ql = String(question||'').toLowerCase();
            const wantsLatest = /\b(latest|newest|most recent|last one|last)\b/.test(ql);
            const wantsFirst = /\b(first|oldest|earliest|1st|came first)\b/.test(ql);
            const pick = (arr) => (arr.length ? [arr[0]] : []);
            const timeKey = (r) => String(r.effective_created_at || r.created_ist || r.created_at || r.occurred_at || r.created_at_ist || '');
            let picked = null;
            if (wantsLatest && !wantsFirst) {
              picked = pick([...rows].sort((a,b) => timeKey(b).localeCompare(timeKey(a))));
            } else if (wantsFirst && !wantsLatest) {
              picked = pick([...rows].sort((a,b) => timeKey(a).localeCompare(timeKey(b))));
            } else if (wantsLatest && wantsFirst) {
              const sorted = [...rows].sort((a,b) => timeKey(a).localeCompare(timeKey(b)));
              picked = sorted.length ? [sorted[0], sorted[sorted.length - 1]] : [];
            }
            if (picked && picked.length) {
              const labels = labelFor(null, { exploratory: true });
              const understood = `I understood your question as a follow-up to the previous result (${rows.length} row(s) shown).`;
              const result = { ok:true, mode, question: question||null, intent:{ id:'FOLLOWUP', title:'Follow-up on previous result', resolvedBy:'followup-context', confidence:0.9 },
                params:{}, meta:{ mode, reportMode:false, source:'previous result (live DB-backed rows already shown)', understoodAs:understood, ...labels, floor:FLOOR_ISO, floorLabel:FLOOR_LABEL },
                answer:{ summary:`From the previous ${rows.length} row(s): showing ${picked.length} row(s).`, understoodAs:understood, columns:Object.keys(picked[0]||{}), rows:picked, rowCount:picked.length } };
              writeAudit(config.auditDir, { ts:new Date().toISOString(), event:'ask', mode, user:{id:user.id,username:user.username,name:user.name,role:user.role}, ip:req.socket.remoteAddress, question:question||null, intent:'FOLLOWUP', resolvedBy:'followup-context', params:null, rows:picked.length, latencyMs:Date.now()-started, ok:true });
              pushHistory(user.id, { q: question, intent:'FOLLOWUP', summary: result.answer.summary, rowsSample: picked.slice(0,5), ts: Date.now() });
              send(res, 200, { ok:true, question:question||null, ...result }, cors);
              return;
            }
          }
          // Fallback: use AI SQL with conversation context (better than guessing)
          if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('followup_previous_results')) return;
        }

        function understoodAsLine(q, pickedIntent, resolvedBy) {
          const qShort = String(q||'').trim().replace(/\s+/g,' ');
          const shown = qShort.length > 140 ? qShort.slice(0,137) + '...' : qShort;
          const base = pickedIntent && byId.get(pickedIntent)
            ? `${byId.get(pickedIntent).title} (${pickedIntent})`
            : (pickedIntent === 'ADHOC' ? 'a custom data question (live SQL)' : 'your question');
          const via = resolvedBy === 'ai-sql' ? 'AI-generated SQL' : (resolvedBy === 'ai' ? 'AI routing' : (resolvedBy || 'matching'));
          return `I understood your question as: "${shown}" → ${base} via ${via}.`;
        }

        function labelFor(result, { certified=false, exploratory=false, clarification=false, refusal=false } = {}) {
          if (refusal) return { answerKind:'refusal', answerLabel:'Refusal (outside reporting floor)' };
          if (clarification) return { answerKind:'clarification', answerLabel:'Clarification needed' };
          if (exploratory) return { answerKind:'exploratory', answerLabel:'AI-generated (exploratory, not an official report)' };
          if (certified) return { answerKind:'official', answerLabel:'Official (certified metric)' };
          return { answerKind:'info', answerLabel:'Informational' };
        }

        async function runSpecPath() {
          if (!SPEC_PATH_ENABLED) return null;
          if (req.headers['x-planka-insights-no-ai'] === '1' || process.env.PI_DISABLE_AI === '1') return null;
          if (!(config.ai && config.ai.enabled)) return null;

          // OpenCode-picked models become a plain single model call to the local
          // tool-less `opencode serve`; no agent runs inside the bot.
          const usingOpenCode = reqModel.startsWith('opencode/');
          const sp = config.specPath || {};
          let specAi;
          if (usingOpenCode && config.ai.providers && config.ai.providers.opencode) {
            specAi = { ...config.ai, provider: 'opencode', model: reqModel, fallbackModels: [], chain: [] };
          } else if (sp.provider && sp.model && config.ai.providers && config.ai.providers[sp.provider]) {
            specAi = { ...config.ai, provider: sp.provider, model: sp.model, fallbackModels: sp.fallbackModels || [], chain: [] };
          } else {
            specAi = { ...config.ai, model: usingOpenCode ? config.ai.model : reqModel };
          }

          try {
            const gen = await generateSpec({ question, history: getHistory(user.id), ai: specAi });
            if (gen.kind === 'refuse') {
              const payload = {
                ok: true, mode, question: question || null,
                intent: { id: 'SPEC_REFUSE', title: 'Cannot answer from data', resolvedBy: 'spec-path', confidence: 0.9 },
                params: {},
                meta: { mode, reportMode: false, answerKind: 'refusal', answerLabel: 'Refusal (outside data or reporting floor)', source: 'live Planka database (read-only analytics)', cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, provider: gen.provider, model: gen.model },
                answer: { understoodAs: `I understood: ${gen.interpretation}`, summary: gen.interpretation, columns: ['suggestion'], rows: [{ suggestion: 'Ask about cards or activity from 1 Dec 2026 onward' }], rowCount: 1 },
              };
              send(res, 200, payload, cors);
              return true;
            }
            if (gen.kind === 'clarify') {
              const suggestions = (gen.suggestions && gen.suggestions.length ? gen.suggestions : ['Which list should I look at?', 'Which person do you mean?', 'Which date range?']).slice(0, 3);
              const payload = {
                ok: true, mode, question: question || null,
                intent: { id: 'SPEC_CLARIFY', title: 'Needs clarification', resolvedBy: 'spec-path', confidence: 0.5 },
                params: {},
                meta: { mode, reportMode: false, answerKind: 'clarification', answerLabel: 'Clarification needed', source: 'live Planka database (read-only analytics)', cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, provider: gen.provider, model: gen.model },
                answer: { understoodAs: `I understood: ${gen.interpretation}`, summary: gen.interpretation, columns: ['suggestion'], rows: suggestions.map((s) => ({ suggestion: s })), rowCount: suggestions.length },
              };
              send(res, 200, payload, cors);
              return true;
            }

            const result = await runSpec(pool, gen.spec, { floorIso: FLOOR_ISO, maxRows: config.maxRows || 200 });
            const shaped = shapeSpecAnswer({ spec: gen.spec, result, interpretation: gen.spec.interpretation, provider: gen.provider, model: gen.model });
            const payload = {
              ok: true, mode, question: question || null,
              intent: { id: 'SPEC', title: 'Generated query', resolvedBy: 'spec-path', confidence: 0.8, spec: gen.spec, provider: gen.provider, model: gen.model },
              params: {},
              meta: {
                mode, reportMode: false,
                source: 'live Planka database (read-only analytics)',
                definition: 'Generated from your data: the question was mapped to a validated query spec and compiled to SQL by deterministic code.',
                sql: result.sql, spec: gen.spec,
                cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL,
                aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo),
                answerKind: 'generated', answerLabel: 'Generated from your data',
                understoodAs: shaped.understoodAs,
                provider: gen.provider, model: gen.model,
              },
              answer: { summary: shaped.summary, understoodAs: shaped.understoodAs, columns: shaped.columns, rows: shaped.rows, rowCount: shaped.rowCount },
            };
            countAiCall(config, { provider: gen.provider, route: 'spec_path', question, userId: user && user.id });
            writeAudit(config.auditDir, { ts: new Date().toISOString(), event: 'ask', mode, user: { id: user.id, username: user.username, name: user.name, role: user.role }, ip: req.socket.remoteAddress, question: question || null, intent: 'SPEC', resolvedBy: 'spec-path', params: null, rows: result.rowCount, latencyMs: Date.now() - started, ok: true, sql: result.sql, spec: gen.spec, provider: gen.provider, model: gen.model });
            pushHistory(user.id, { q: question, intent: 'SPEC', summary: shaped.summary, spec: gen.spec, ts: Date.now() });
            setCache(mode, question, user.id, payload);
            send(res, 200, payload, cors);
            return true;
          } catch (e) {
            console.error('[spec-path] failed:', e.message);
            return null;
          }
        }

        async function runExploreAdhoc(reason) {
          const aiConfigured = Boolean(reqAi && reqAi.enabled && reqAi.apiKey);
          if (!aiConfigured) return null;
          if (req.headers['x-planka-insights-no-ai'] === '1' || process.env.PI_DISABLE_AI === '1') return null;
          try {
            const schema = await getSchemaSummary();
            const ctx = historyContext(user.id);
            let sql;
            try {
              sql = await aiAdhocSql(question, reqAi, schema, new Date(), FLOOR_ISO, ctx);
            } catch (e1) {
              // one retry for transient/empty model output
              await new Promise(r => setTimeout(r, 1500));
              sql = await aiAdhocSql(question + '\n(Return only one valid PostgreSQL SELECT SQL, no markdown.)', reqAi, schema, new Date(), FLOOR_ISO, ctx);
            }
            countAiCall(config, { provider: reqAi && reqAi.provider, route: 'adhoc_sql', question, userId: user && user.id });
            const adhoc = await runAdhoc(pool, sql, config.maxRows || 200, { floor: FLOOR_ISO });
            const labels = labelFor(null, { exploratory: true });
            const understood = understoodAsLine(question, 'ADHOC', 'ai-sql');
            const result = {
              ok: true,
              mode,
              question: question || null,
              intent: { id: 'ADHOC', title: 'Live data query', resolvedBy: 'ai-sql', confidence: intent?.confidence ?? 0.5, fallbackReason: reason || intent?.fallbackReason || null },
              params: {},
              meta: { mode, reportMode: false, source: 'live Planka database (read-only analytics)', definition: 'Exploratory - not an official report. Answered by generating a safe read-only query over live analytics data.', sql: adhoc.sql, cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), understoodAs: understood, ...labels },
              answer: {
                summary: (adhoc.rows.length ? `Exploratory (not an official report): found ${adhoc.rowCount} row${adhoc.rowCount === 1 ? '' : 's'} from live Planka data.` : 'Exploratory (not an official report): no matching records found in live Planka data.'),
                understoodAs: understood,
                columns: adhoc.columns,
                rows: adhoc.rows,
                rowCount: adhoc.rowCount,
              },
            };
            writeAudit(config.auditDir, { ts: new Date().toISOString(), event: 'ask', mode, user: { id: user.id, username: user.username, name: user.name, role: user.role }, ip: req.socket.remoteAddress, question: question || null, intent: 'ADHOC', resolvedBy: 'ai-sql', params: null, rows: adhoc.rowCount, latencyMs: Date.now() - started, ok: true, sql: adhoc.sql });
            pushHistory(user.id, { q: question, intent: 'ADHOC', summary: result.answer.summary, rowsSample: (adhoc.rows||[]).slice(0,5), ts: Date.now() });
            const payload = { ok: true, question: question || null, ...result };
            setCache(mode, question, user.id, payload);
            send(res, 200, payload, cors);
            return true;
          } catch (e) {
            console.error('[adhoc] failed:', e.message);
            return null;
          }
        }

        // No confident intent
        if (!intent || !intent.intent) {
          // Explore/Auto may still answer via AI SQL; refuse pre-floor activity
          // questions before any query is generated or run.
          if (parsedPeriod && isActivityQuestion(question)
              && classifyRange(parsedPeriod.from, parsedPeriod.to, FLOOR) === 'pre') {
            send(res, 200, floorRefusal(), cors);
            return;
          }
          if (intent && intent.useSpec && await runSpecPath()) return;
          if (!SPEC_PATH_ENABLED && (mode === 'explore' || mode === 'auto') && await runExploreAdhoc(intent?.fallbackReason || 'no_confident_match')) return;
          if (mode === 'report') {
            const labels = labelFor(null, { clarification: true });
            const understood = understoodAsLine(question, null, intent?.resolvedBy || 'none');
            const msg = {
              ok: true, mode, question: question || null,
              intent: { id: null, title: 'Needs clarification', resolvedBy: intent?.resolvedBy || 'none', confidence: intent?.confidence ?? 0, fallbackReason: intent?.fallbackReason || 'no_confident_match' },
              params: {}, meta: { mode, reportMode: true, cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, definition: 'Report mode: preset certified intents only. No ad-hoc SQL.', aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), understoodAs: understood, ...labels },
              answer: { understoodAs: understood, summary: aiCapInfo?.hit ? `AI limit reached (${aiCapInfo.used}/${aiCapInfo.limit}), using basic matching. I could not confidently map that to a certified report-mode question. Try one of these:` : 'I could not confidently map that to a certified report-mode question. Please rephrase, or use Explore/Auto mode for a natural-language answer.', columns:['suggestion'], rows:[{suggestion:'Tasks completed per person since 1 Dec'},{suggestion:'Cards currently overdue'},{suggestion:'Who is working on what right now?'},{suggestion:'Daily tasks auto-moved'}], rowCount:4 }
            };
            send(res, 200, msg, cors); return;
          }
          // auto/explore fallback when ad-hoc unavailable/failed: ask one short clarifying question
          const labels = labelFor(null, { clarification: true });
          const understood = understoodAsLine(question, null, intent?.resolvedBy || 'none');
          const qLower = String(question || '').toLowerCase();
          const knownLists = [
            { match: 'daily-completed-tasks', name: 'Daily-completed-tasks' },
            { match: 'tasks daily', name: 'tasks daily' },
            { match: 'on hold tasks', name: 'On Hold tasks' },
            { match: 'to do', name: 'To Do' },
            { match: 'doing', name: 'Doing' },
            { match: 'done', name: 'Done' },
            { match: 'archive', name: 'Archive' },
          ];
          let mentionedList = null;
          for (const item of knownLists) {
            if (qLower.includes(item.match)) { mentionedList = item.name; break; }
          }
          const fixedSuggestions = [
            'What is each person working on now?',
            'Tasks completed per person since 1 Dec',
            'Which cards are overdue?',
            'which tasks look risky or stuck?',
            'monthly report'
          ];
          const suggestions = [];
          if (mentionedList) {
            suggestions.push({ suggestion: `cards in ${mentionedList} list` });
          }
          for (const s of fixedSuggestions) {
            if (suggestions.length >= 3) break;
            if (!suggestions.some(x => x.suggestion.toLowerCase() === s.toLowerCase())) suggestions.push({ suggestion: s });
          }
          // ensure at most 3
          if (suggestions.length > 3) suggestions.length = 3;
          const clar = {
            ok: true, mode, question: question || null,
            intent: { id: null, title: 'Needs clarification', resolvedBy: intent?.resolvedBy || 'none', confidence: intent?.confidence ?? 0, fallbackReason: intent?.fallbackReason || 'no_confident_match' },
            params: {},
            meta: { mode, reportMode: false, cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, definition: 'Could not answer automatically. Try rephrasing or pick a suggestion.', aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), understoodAs: understood, ...labels },
            answer: {
              understoodAs: understood,
              summary: aiCapInfo?.hit
                ? `AI daily cap reached (${aiCapInfo.used}/${aiCapInfo.limit}). I couldn't confidently answer that. Try rephrasing.`
                : (String(intent?.fallbackReason || '').includes('429')
                  ? 'The AI helper is busy right now. The standard questions above still work. Please try again in a minute.'
                  : `I'm not sure what you're asking for. Try naming a card or a list, for example:
- who is working on <card name>
- comments on <card name>
- cards in <list name>   (lists: tasks daily, To Do, Doing, On Hold tasks, Done, Daily-completed-tasks, Archive)
- overdue cards
- which tasks look risky or stuck?
- monthly report`),
              columns: ['suggestion'],
              rows: suggestions,
              rowCount: suggestions.length,
            },
          };
          writeAudit(config.auditDir, { ts: new Date().toISOString(), event: 'ask', mode, user: { id: user.id, username: user.username, name: user.name, role: user.role }, ip: req.socket.remoteAddress, question: question || null, intent: null, resolvedBy: intent?.resolvedBy || null, params: null, rows: 0, latencyMs: Date.now() - started, ok: true, clarification: true });
          send(res, 200, clar, cors);
          return;
        }

        // Non-certified intent
        if (!CERTIFIED_REPORT_INTENTS.has(intent.intent)) {
          if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc('not_certified_intent')) return;
          // Fallback: if we have a safe catalog SQL for this intent, run it instead of failing.
          if (byId.get(intent.intent) && byId.get(intent.intent).sql) {
            // fall through to certified execution below by treating as allowed
          } else {
            const labels = labelFor(null, { clarification: true });
            const understood = understoodAsLine(question, intent.intent, intent.resolvedBy || 'keyword');
            send(res, 200, {
              ok: true, mode, question: question || null,
              intent: { id: intent.intent, title: (byId.get(intent.intent)||{}).title || intent.intent, resolvedBy: intent.resolvedBy || 'keyword' },
              params: {}, meta: { mode, reportMode: true, cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, certified: false, aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), understoodAs: understood, ...labels },
              answer: { understoodAs: understood, summary: `I couldn't confidently answer this as a certified report. Try rephrasing, or ask a simpler question.`, columns:['suggestion'], rows:[{suggestion:'What is everyone working on now?'},{suggestion:'What is the latest card made?'},{suggestion:'Tasks completed this week'}], rowCount:3 }
            }, cors);
            return;
          }
        }

        // Certified intent but question asks for a filter the intent cannot apply.
        // Exception: specific T1 card lookup/comment where title text was extracted (mismatch may be inside card title).
        const t1Specific = (intent && intent.intent === 'T1' && intent.text && !specPathPreferred(question, null, intent));
        const l1Specific = (intent && intent.intent === 'L1');
        const lc1Specific = (intent && intent.intent === 'LC1');
        if (mismatch && !t1Specific && !l1Specific && !lc1Specific) {
          if (!SPEC_PATH_ENABLED && (mode === 'auto' || mode === 'explore') && await runExploreAdhoc(`constraint_mismatch:${mismatch}`)) return;
          const labels = labelFor(null, { clarification: true });
          const understood = understoodAsLine(question, intent.intent, intent.resolvedBy || 'keyword');
          const aiUnavailable = (mode === 'auto' || mode === 'explore');
          const msg = aiUnavailable
            ? `I matched this to "${(byId.get(intent.intent)||{}).title || intent.intent}", but your question includes a filter (${mismatch.replace(/_/g,' ')}) that this certified report cannot apply safely. I tried to generate a safe custom query but AI is unavailable/rate-limited right now. Please try again in a moment, or ask in simpler parts.`
            : `I matched this to "${(byId.get(intent.intent)||{}).title || intent.intent}", but your question includes a filter (${mismatch.replace(/_/g,' ')}) that this certified report cannot apply safely. Use Auto/Explore for a custom (exploratory) answer, or ask a simpler question.`;
          send(res, 200, {
            ok: true, mode, question: question || null,
            intent: { id: intent.intent, title: (byId.get(intent.intent)||{}).title || intent.intent, resolvedBy: intent.resolvedBy || 'keyword' },
            params: {}, meta: { mode, reportMode: true, cutoff: FLOOR_ISO, floor: FLOOR_ISO, floorLabel: FLOOR_LABEL, certified: false, constraintMismatch: mismatch, aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), understoodAs: understood, ...labels },
            answer: { understoodAs: understood, summary: msg, columns:['suggestion'], rows:[{suggestion: aiUnavailable ? 'Try again in a moment (AI rate limit)' : 'Use Auto/Explore mode for this filtered question'},{suggestion:'Ask as two questions (e.g. "last 4 cards created" then "cards on hold")'},{suggestion:'Which cards are overdue?'}], rowCount:3 }
          }, cors);
          return;
        }

        const result = await executeIntent(pool, intent, {
          coverage: coverageInfo,
          maxRows: config.maxRows || 500,
          cutoffTrelloToPlanka: config.cutoffTrelloToPlanka || '2026-12-01T00:00:00+05:30',
          mode: wantsReport ? 'report' : mode,
          cutoffNotice,
          hardFloor: Boolean(activity),
          reportPeriod: intent.reportPeriod || null,
          certifiedReportIntents: Array.from(CERTIFIED_REPORT_INTENTS),
          completionSource: config.completionSource || 'v1',
          completionRules: config.completionRules || {},
          config,
        });

        // attach cap info
        const certifiedAnswer = Boolean(wantsReport && isCertified) || Boolean(isCertified && result?.meta?.certified);
        const labels = labelFor(result, { certified: certifiedAnswer, exploratory: !certifiedAnswer });
        const understood = understoodAsLine(question, intent.intent, intent.resolvedBy || (result.intent||{}).resolvedBy);
        result.meta = { ...(result.meta||{}), aiCap: aiCapInfo, capNotice: capNotice(aiCapInfo), modeRequested: mode, understoodAs: understood, ...labels, memoryTurns: history.length };
        if (mode === 'auto') {
          result.meta.autoMode = true;
          result.meta.reportMode = certifiedAnswer;
        }
        if (result.answer) result.answer.understoodAs = understood;

        // Make the floor visible in the answer text (the panel renders summaries).
        if (cutoffNotice && result.answer && result.answer.summary) {
          if (!String(result.answer.summary).includes(cutoffNotice)) {
            result.answer.summary = `${result.answer.summary} ${cutoffNotice}`;
          }
        }
        if (!activity && result.answer && !(result.meta && result.meta.floorExempt)) {
          const currentNote = `Current state shown; activity before ${FLOOR_LABEL} is not reported.`;
          result.meta.floor = FLOOR_ISO;
          result.meta.floorLabel = FLOOR_LABEL;
          result.meta.floorNote = currentNote;
          if (!result.answer.notice) result.answer.notice = currentNote;
          if (result.answer.summary && !String(result.answer.summary).includes('activity before')) {
            result.answer.summary = `${result.answer.summary} ${currentNote}`;
          }
        }

        writeAudit(config.auditDir, {
          ts: new Date().toISOString(),
          event: 'ask',
          mode,
          user: { id: user.id, username: user.username, name: user.name, role: user.role },
          ip: req.socket.remoteAddress,
          question: question || null,
          intent: result.intent ? result.intent.id : intent.intent,
          resolvedBy: result.intent ? result.intent.resolvedBy : null,
          params: result.params || null,
          rows: result.answer ? result.answer.rowCount : 0,
          latencyMs: Date.now() - started,
          ok: Boolean(result.ok),
        });

        if (!result.ok) {
          send(res, 400, result, cors);
          return;
        }

        pushHistory(user.id, { q: question, intent: result.intent ? result.intent.id : intent.intent, user: (result.params||{}).user || null, board: (result.params||{}).board || null, from: (result.params||{}).from || null, to: (result.params||{}).to || null, summary: (result.answer||{}).summary || null, rowsSample: ((result.answer||{}).rows || []).slice(0,5), ts: Date.now() });
        const payload = { ok: true, question: question || null, ...result };
        setCache(mode, question, user.id, payload);
        send(res, 200, payload, cors);
        return;
      }

      if (route === '/insights/intent' && req.method === 'POST') {
        const body = await readBody(req);
        const question = String(body.question || '').trim();
        if (question.length < 3) {
          send(res, 400, { ok: false, error: 'question_too_short' }, cors);
          return;
        }
        const intent = await decide(question);
        send(res, 200, { ok: true, intent }, cors);
        return;
      }

      send(res, 404, { ok: false, error: 'not_found' }, cors);
    } catch (error) {
      console.error('request failed:', error.message);
      send(res, 500, { ok: false, error: 'internal_error' }, cors);
    }
  });

  server.listen(LISTEN_PORT, LISTEN_BIND, () => {
    console.log(
      `planka-insights ${VERSION} listening on ${LISTEN_BIND}:${LISTEN_PORT}` +
      ` | ai=${config.ai && config.ai.enabled && config.ai.apiKey ? `${config.ai.provider}/${config.ai.model}` : 'off'}` +
      ` | spec_path=${SPEC_PATH_ENABLED ? 'on' : 'off'}`,
    );
  });

  const shutdown = () => {
    server.close(() => pool.end().then(() => process.exit(0)));
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  console.error('fatal:', error.message);
  process.exit(1);
});

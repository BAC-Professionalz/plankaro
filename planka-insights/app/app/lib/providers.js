'use strict';

/**
 * Provider adapter layer.
 *
 * The bot never runs an agent. Every provider adapter makes exactly one plain
 * model call (prompt in, text out) with a 15s timeout. Calls are serialised
 * through a small queue, cached briefly, and may fall back to alternate
 * providers/models. If every attempt fails the caller falls back to certified
 * intents / keyword matching.
 *
 * Supported adapters (config.ai.provider):
 *   groq | openai | openai-compatible | gemini | ollama | opencode
 *
 * "opencode" is a plain HTTP request to a local `opencode serve` instance
 * (127.0.0.1, password protected, dedicated tool-less agent). No tools run.
 */

const crypto = require('crypto');
const fs = require('fs');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_QUEUE = 50;

const responseCache = new Map(); // key -> {at, text}

const queue = [];
let active = 0;
let concurrency = 1;

function pump() {
  while (active < concurrency && queue.length) {
    const job = queue.shift();
    active += 1;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1;
        pump();
      });
  }
}

function enqueue(fn) {
  if (queue.length >= MAX_QUEUE) return Promise.reject(new Error('provider_queue_full'));
  return new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

function setConcurrency(n) {
  const v = Number(n);
  if (Number.isInteger(v) && v >= 1 && v <= 4) concurrency = v;
}

function readSecret(spec) {
  if (!spec) return null;
  if (spec.startsWith('env:')) return process.env[spec.slice(4)] || null;
  if (spec.startsWith('file:')) {
    try { return fs.readFileSync(spec.slice(5), 'utf8').trim(); } catch { return null; }
  }
  if (spec.startsWith('/')) {
    try { return fs.readFileSync(spec, 'utf8').trim(); } catch { return null; }
  }
  return spec;
}

function cacheKey(provider, model, system, prompt) {
  const h = crypto.createHash('sha256');
  h.update(`${provider}\u0000${model}\u0000${system}\u0000${prompt}`);
  return h.digest('hex');
}

function getCached(key, ttlMs) {
  const hit = responseCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ttlMs) { responseCache.delete(key); return null; }
  return hit.text;
}

function putCached(key, text) {
  responseCache.set(key, { at: Date.now(), text });
  if (responseCache.size > 1000) {
    const oldest = [...responseCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) responseCache.delete(oldest[0]);
  }
}

function authHeader(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

async function postJson(url, headers, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      const err = new Error(`http_${res.status}`);
      err.status = res.status;
      err.body = text.slice(0, 500);
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, headers, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!res.ok) {
      const err = new Error(`http_${res.status}`);
      err.status = res.status;
      err.body = text.slice(0, 500);
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- adapters
async function callGroqLike(cfg, providerLabel, system, prompt, timeoutMs) {
  const base = cfg.baseUrl
    || ({ groq: 'https://api.groq.com/openai/v1', openai: 'https://api.openai.com/v1' }[providerLabel]);
  if (!base) throw new Error('missing_base_url');
  const apiKey = readSecret(cfg.apiKeyFile || cfg.apiKey);
  if (!apiKey) throw new Error('missing_api_key');
  const body = await postJson(
    `${base.replace(/\/+$/, '')}/chat/completions`,
    authHeader(apiKey),
    {
      model: cfg.model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    },
    timeoutMs,
  );
  const text = body?.choices?.[0]?.message?.content;
  if (!text) throw new Error('empty_response');
  return String(text);
}

async function callGemini(cfg, system, prompt, timeoutMs) {
  const apiKey = readSecret(cfg.apiKeyFile || cfg.apiKey);
  if (!apiKey) throw new Error('missing_api_key');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = await postJson(url, {}, {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0 },
  }, timeoutMs);
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error('empty_response');
  return text;
}

async function callOllama(cfg, system, prompt, timeoutMs) {
  const base = (cfg.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const body = await postJson(`${base}/api/chat`, {}, {
    model: cfg.model,
    stream: false,
    options: { temperature: 0 },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
  }, timeoutMs);
  const text = body?.message?.content;
  if (!text) throw new Error('empty_response');
  return String(text);
}

async function callOpencode(cfg, system, prompt, timeoutMs) {
  const base = (cfg.baseUrl || 'http://127.0.0.1:4096').replace(/\/+$/, '');
  const password = readSecret(cfg.passwordFile || cfg.password);
  if (!password) throw new Error('missing_opencode_password');
  const auth = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
  };

  const modelId = String(cfg.model || '');
  const slash = modelId.indexOf('/');
  const providerID = slash > 0 ? modelId.slice(0, slash) : 'opencode';
  const modelID = slash > 0 ? modelId.slice(slash + 1) : modelId;

  // One session per request keeps the call stateless (no chat history replay).
  const created = await postJson(`${base}/api/session`, auth, {
    title: 'insights-spec',
    agent: cfg.agent || 'planka-spec',
    model: { id: modelID, providerID },
  }, timeoutMs);
  const sessionId = created?.data?.id || created?.id;
  if (!sessionId) throw new Error('opencode_no_session');

  const deadline = Date.now() + timeoutMs;
  try {
    const combined = `${system}\n\n---\n\n${prompt}`;
    await postJson(`${base}/api/session/${encodeURIComponent(sessionId)}/prompt`, auth, { text: combined }, timeoutMs);

    // The v2 API is asynchronous: poll the session messages for the assistant
    // reply (or a failure) until the deadline.
    while (Date.now() < deadline) {
      const res = await getJson(`${base}/api/session/${encodeURIComponent(sessionId)}/message`, auth, Math.min(5000, deadline - Date.now()));
      const items = res?.data || [];
      for (const item of items) {
        if (!item || item.type !== 'assistant') continue;
        const text = (item.content || []).filter((p) => p && p.type === 'text').map((p) => p.text).join('');
        if (text) return text;
      }
      const idle = items.find((item) => item && item.type === 'idle');
      if (idle && idle.outcome === 'failed') throw new Error(`opencode_failed:${idle.error?.message || 'unknown'}`);
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('opencode_timeout');
  } finally {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      await fetch(`${base}/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE', headers: auth, signal: controller.signal });
      clearTimeout(timer);
    } catch { /* ignore */ }
  }
}

async function callOne(spec, system, prompt, timeoutMs) {
  const provider = String(spec.provider || '').toLowerCase();
  const cfg = { ...spec, model: spec.model };
  if (!cfg.model) throw new Error('missing_model');
  if (provider === 'groq') return callGroqLike(cfg, 'groq', system, prompt, timeoutMs);
  if (provider === 'openai' || provider === 'openai-compatible') return callGroqLike(cfg, 'openai', system, prompt, timeoutMs);
  if (provider === 'gemini') return callGemini(cfg, system, prompt, timeoutMs);
  if (provider === 'ollama') return callOllama(cfg, system, prompt, timeoutMs);
  if (provider === 'opencode') return callOpencode(cfg, system, prompt, timeoutMs);
  throw new Error(`unsupported_provider:${provider}`);
}

/**
 * Build the ordered attempt list from config.ai.
 * Primary first, then fallbackModels, then providers.<name>.
 */
function attemptsFromConfig(ai) {
  const attempts = [];
  const primary = String(ai.provider || '').toLowerCase();
  const providerCfg = (ai.providers && ai.providers[primary]) || {};

  if (primary) {
    attempts.push({
      provider: primary,
      model: ai.model || providerCfg.model,
      apiKeyFile: providerCfg.apiKeyFile || ai.apiKeyFile,
      baseUrl: providerCfg.baseUrl || ai.baseUrl,
      passwordFile: providerCfg.passwordFile,
      agent: providerCfg.agent,
    });
  }

  for (const model of ai.fallbackModels || []) {
    attempts.push({
      provider: primary,
      model,
      apiKeyFile: providerCfg.apiKeyFile || ai.apiKeyFile,
      baseUrl: providerCfg.baseUrl || ai.baseUrl,
    });
  }

  // Explicit multi-provider chain: ai.chain = ["groq", "openai-compatible", "ollama"]
  for (const name of ai.chain || []) {
    if (String(name).toLowerCase() === primary) continue;
    const cfg = (ai.providers && ai.providers[name]) || {};
    if (!cfg.model) continue;
    attempts.push({ provider: String(name).toLowerCase(), ...cfg });
  }

  return attempts.filter((a) => a.provider && a.model);
}

/**
 * One plain model call with queue + cache + fallback.
 * @returns {Promise<{text:string, provider:string, model:string, cached:boolean, attempts:number}>}
 */
async function complete(ai, { system, prompt, timeoutMs = DEFAULT_TIMEOUT_MS, cacheTtlMs = DEFAULT_CACHE_TTL_MS }) {
  if (!ai || !ai.enabled) throw new Error('ai_disabled');
  setConcurrency(ai.concurrency || 1);
  const attempts = attemptsFromConfig(ai);
  if (!attempts.length) throw new Error('no_provider_configured');

  const cacheable = attempts.length === 1;
  const key = cacheKey(attempts[0].provider, attempts[0].model, system, prompt);
  if (cacheable) {
    const hit = getCached(key, cacheTtlMs);
    if (hit) return { text: hit, provider: attempts[0].provider, model: attempts[0].model, cached: true, attempts: 0 };
  }

  let lastErr = null;
  let tried = 0;
  for (const spec of attempts) {
    tried += 1;
    try {
      const text = await enqueue(() => callOne(spec, system, prompt, Math.min(timeoutMs, 20000)));
      if (cacheable) putCached(key, text);
      return { text, provider: spec.provider, model: spec.model, cached: false, attempts: tried };
    } catch (e) {
      lastErr = e;
      if (e && e.status === 429) break; // do not hammer a throttled provider
    }
  }
  const err = new Error(`provider_failed:${lastErr ? lastErr.message : 'unknown'}`);
  err.cause = lastErr;
  throw err;
}

module.exports = {
  complete,
  readSecret,
  setConcurrency,
  clearCache: () => responseCache.clear(),
};

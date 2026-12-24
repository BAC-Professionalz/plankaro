/*!
 * Planka Insights panel (UI-only polish). Static, self-contained.
 * Read-only: only GET /insights/whoami and POST /insights/ask to local sidecar.
 */
(function () {
  'use strict';

  const BASE_PATH = (window.BASE_PATH || '').replace(/\/+$/, '');
  const API = (window.PLANKA_INSIGHTS_URL || `${location.origin}${BASE_PATH}`).replace(/\/+$/, '');
  const LOG = (...args) => console.debug('[insights]', ...args);
  const MAX_CELL = 400;
  const MAX_ROWS = 60;
  const STORE_KEY_BASE = 'planka_insights_chat_v1';
  const STORE_SIZE_BASE = 'planka_insights_font_v1';
  const MAX_SAVED = 100;

  function token() {
    const m = document.cookie.match(/(?:^|;\s*)accessToken=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    try { return window.localStorage.getItem('accessToken') || null; } catch { return null; }
  }

  async function api(path, options = {}) {
    const t = token();
    if (!t) throw Object.assign(new Error('not signed in'), { code: 401 });
    const response = await fetch(API + path, {
      ...options,
      credentials: 'include',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t}`, ...(options.headers || {}) },
    });
    if (response.status === 401) throw Object.assign(new Error('session expired'), { code: 401 });
    if (response.status === 403) throw Object.assign(new Error('admins only'), { code: 403 });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) {
      const msg = body.message || body.error || `request failed (${response.status})`;
      throw Object.assign(new Error(msg), { code: response.status, body });
    }
    return body;
  }

  function safeGet(key) { try { return window.localStorage.getItem(key); } catch { return null; } }
  function safeSet(key, val) { try { window.localStorage.setItem(key, val); } catch {} }
  function safeRemove(key) { try { window.localStorage.removeItem(key); } catch {} }
  function uidKey(suffix) { return suffix + ':' + (currentUserId || 'anon'); }
  function loadChat() {
    try {
      const raw = safeGet(uidKey(STORE_KEY_BASE));
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.slice(-MAX_SAVED) : [];
    } catch { return []; }
  }
  function saveChat(msgs) {
    try { safeSet(uidKey(STORE_KEY_BASE), JSON.stringify((msgs || []).slice(-MAX_SAVED))); } catch {}
  }
  function loadFontScale() {
    try { const v = parseFloat(safeGet(uidKey(STORE_SIZE_BASE))); return (v >= 0.85 && v <= 1.3) ? v : 1; } catch { return 1; }
  }
  function saveFontScale(v) { safeSet(uidKey(STORE_SIZE_BASE), String(v)); }

  let currentUserId = null;
  let messages = [];
  let fontScale = 1;
  let wide = false;
  let busy = false;

  const STYLES = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    button, input, textarea { font: inherit; color: inherit; }
    :host {
      --pi-accent: #d45a52;
      --pi-accent-2: #e07a5f;
      --pi-accent-soft: rgba(212,90,82,.14);
      --pi-accent-soft-2: rgba(212,90,82,.08);
      --pi-surface: rgba(255,255,255,.72);
      --pi-surface-solid: #fbf7f5;
      --pi-surface-2: rgba(255,255,255,.55);
      --pi-text: #2a2524;
      --pi-muted: #6f6765;
      --pi-line: rgba(60,35,30,.12);
      --pi-line-strong: rgba(60,35,30,.22);
      --pi-shadow: 0 18px 50px rgba(40,20,18,.18), 0 2px 8px rgba(40,20,18,.08);
      --pi-user-bg: linear-gradient(135deg, #d45a52, #c54d45);
      --pi-user-text: #fff;
      --pi-bot-bg: rgba(255,255,255,.78);
      --pi-danger: #b83d3d;
      --pi-danger-bg: rgba(184,61,61,.08);
      --pi-ok: #2f855a;
      --pi-ok-bg: rgba(47,133,90,.10);
      --pi-warn: #b7791f;
      --pi-warn-bg: rgba(183,121,31,.10);
      --pi-radius: 16px;
      --pi-font: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --pi-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      --pi-base: calc(15px * var(--pi-scale, 1));
      color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --pi-surface: rgba(38,32,32,.72);
        --pi-surface-solid: #2b2525;
        --pi-surface-2: rgba(55,46,46,.55);
        --pi-text: #f3ecea;
        --pi-muted: #b8aeab;
        --pi-line: rgba(255,240,235,.12);
        --pi-line-strong: rgba(255,240,235,.22);
        --pi-shadow: 0 18px 50px rgba(0,0,0,.35), 0 2px 8px rgba(0,0,0,.2);
        --pi-bot-bg: rgba(48,40,40,.82);
        --pi-danger-bg: rgba(248,113,113,.10);
        --pi-ok-bg: rgba(74,222,128,.10);
        --pi-warn-bg: rgba(251,191,36,.10);
      }
    }
    * { font-family: var(--pi-font); }
    .fab[hidden], .panel[hidden], .backdrop[hidden] { display: none !important; }

    .fab {
      position: fixed; right: 22px; bottom: 22px; z-index: 2147483000;
      display: inline-flex; align-items: center; gap: 10px;
      padding: 13px 18px; border: 1px solid rgba(255,255,255,.25); border-radius: 999px;
      cursor: pointer; color: #fff; font-size: calc(14px * var(--pi-scale, 1)); font-weight: 650;
      background: linear-gradient(135deg, var(--pi-accent), #b84a43);
      box-shadow: 0 10px 28px rgba(180,70,60,.35);
      transition: transform .18s ease, box-shadow .18s ease;
      backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
    }
    .fab:hover { transform: translateY(-2px); box-shadow: 0 14px 34px rgba(180,70,60,.42); }
    .fab-icon { width: 28px; height: 28px; border-radius: 9px; display: grid; place-items: center; background: rgba(255,255,255,.18); }

    .backdrop { position: fixed; inset: 0; z-index: 2147483000; background: rgba(20,12,10,.18); backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); }

    .panel {
      position: fixed; top: 10px; right: 10px; bottom: 10px; z-index: 2147483001;
      width: min(480px, calc(100vw - 20px)); max-width: calc(100vw - 20px);
      display: flex; flex-direction: column;
      background: var(--pi-surface); color: var(--pi-text);
      border: 1px solid rgba(255,255,255,.35);
      border-radius: 20px;
      box-shadow: var(--pi-shadow);
      backdrop-filter: blur(18px) saturate(120%); -webkit-backdrop-filter: blur(18px) saturate(120%);
      animation: slideIn .2s ease-out; overflow: hidden;
      font-size: var(--pi-base); line-height: 1.55;
    }
    .panel.wide { width: min(860px, calc(100vw - 20px)); }
    @keyframes slideIn { from { transform: translateY(10px) scale(.98); opacity: .6; } to { transform: translateY(0) scale(1); opacity: 1; } }
    @media (max-width: 700px) { .panel, .panel.wide { top:0; right:0; bottom:0; width:100vw; max-width:100vw; border-radius:0; } }

    .header {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
      padding: 16px 18px 14px; border-bottom: 1px solid var(--pi-line);
      background: linear-gradient(180deg, var(--pi-accent-soft), transparent 85%);
    }
    .brand { min-width: 0; }
    .title-row { display:flex; align-items:center; gap:10px; }
    .title { margin: 0; font-size: calc(18px * var(--pi-scale, 1)); font-weight: 650; letter-spacing: -.01em; color: var(--pi-text); }
    .subtitle { margin: 4px 0 0; font-size: calc(12.5px * var(--pi-scale, 1)); color: var(--pi-muted); line-height:1.4; }
    .header-actions { display: flex; align-items: center; gap: 6px; flex-wrap:wrap; justify-content:flex-end; }
    .pill {
      display: inline-flex; align-items: center; padding: 5px 10px; border-radius: 999px;
      font-size: calc(12px * var(--pi-scale, 1)); font-weight: 600; color: var(--pi-accent);
      background: var(--pi-accent-soft); border: 1px solid rgba(212,90,82,.18); white-space: nowrap;
    }
    .pill.muted { color: var(--pi-muted); background: rgba(120,110,108,.08); border-color: var(--pi-line); }
    .icon-btn {
      width: 34px; height: 34px; border-radius: 10px; border: 1px solid transparent;
      background: transparent; color: var(--pi-muted); cursor: pointer; display: grid; place-items: center;
    }
    .icon-btn:hover { color: var(--pi-text); background: rgba(120,110,108,.10); border-color: var(--pi-line); }
    .icon-btn:focus-visible, .send:focus-visible, .chip:focus-visible, .ghost:focus-visible, .q:focus-visible, .fab:focus-visible {
      outline: 2px solid rgba(212,90,82,.35); outline-offset: 2px;
    }

    .meta-bar { padding: 8px 18px; border-bottom:1px solid var(--pi-line); display:flex; gap:8px; flex-wrap:wrap; align-items:center; min-height:0; }
    .meta-bar:empty { display:none; padding:0; border:0; }
    .usage { font-size: calc(12px * var(--pi-scale, 1)); color: var(--pi-muted); }
    .usage.warn { color: var(--pi-warn); }

    .body { flex: 1; overflow: auto; padding: 18px; scroll-behavior: smooth; }
    .body::-webkit-scrollbar { width: 10px; }
    .body::-webkit-scrollbar-thumb { background: rgba(120,110,108,.25); border-radius: 999px; border: 2px solid transparent; background-clip: padding-box; }

    .welcome { padding: 10px 4px 6px; }
    .welcome-title { margin: 0; font-size: calc(18px * var(--pi-scale, 1)); font-weight: 650; color: var(--pi-text); }
    .welcome-text { margin: 8px 0 0; font-size: var(--pi-base); color: var(--pi-muted); line-height: 1.6; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .welcome-hint { margin: 12px 2px 0; font-size: calc(12px * var(--pi-scale, 1)); color: var(--pi-muted); line-height: 1.6; }
    .chip {
      padding: 9px 14px; border-radius: 999px; border: 1px solid var(--pi-line);
      background: var(--pi-surface-2); color: var(--pi-text); font-size: calc(12.5px * var(--pi-scale, 1));
      cursor: pointer; transition: background .15s, border-color .15s, transform .15s;
    }
    .chip:hover { background: var(--pi-accent-soft); border-color: rgba(212,90,82,.25); transform: translateY(-1px); }

    .msg { display:flex; margin: 0 0 14px; }
    .msg.user { justify-content: flex-end; }
    .msg.bot { justify-content: flex-start; }
    .bubble {
      max-width: 92%; padding: 12px 14px; border-radius: 16px; border: 1px solid var(--pi-line);
      box-shadow: 0 1px 2px rgba(0,0,0,.03);
    }
    .msg.user .bubble {
      background: var(--pi-user-bg); color: var(--pi-user-text); border-color: rgba(212,90,82,.3);
      border-bottom-right-radius: 6px; max-width: 82%;
    }
    .msg.bot .bubble { background: var(--pi-bot-bg); color: var(--pi-text); border-bottom-left-radius: 6px; }
    .msg-meta { margin-top: 6px; font-size: calc(12px * var(--pi-scale, 1)); opacity: .78; }
    .msg.user .msg-meta { color: rgba(255,255,255,.85); text-align: right; }
    .msg.bot .msg-meta { color: var(--pi-muted); }

    .answer-head { margin-bottom: 10px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
    .answer-label { display:inline-block; font-size:calc(12px * var(--pi-scale,1)); font-weight:700; padding:4px 10px; border-radius:999px; border:1px solid var(--pi-line); color:var(--pi-muted); background:rgba(120,110,108,.06); }
    .answer-label.official { color: var(--pi-ok); background: var(--pi-ok-bg); border-color: rgba(47,133,90,.22); }
    .answer-label.exploratory { color: var(--pi-warn); background: var(--pi-warn-bg); border-color: rgba(183,121,31,.22); }
    .answer-label.clarification { color: #6b7280; background: rgba(107,114,128,.08); border-color: rgba(107,114,128,.2); }
    .notice-banner { margin: 0 0 10px; padding: 10px 12px; border-radius: 10px; font-size: calc(12.5px * var(--pi-scale, 1)); line-height: 1.55; color: var(--pi-warn); background: var(--pi-warn-bg); border:1px solid rgba(183,121,31,.18); }
    .notice-banner.partial { color:#6b5a2a; background:rgba(59,130,246,.07); border-color:rgba(59,130,246,.18); }
    .understood { margin: 0 0 10px; font-size: calc(12.5px * var(--pi-scale, 1)); line-height: 1.55; color: var(--pi-muted); font-style: italic; }
    .summary { margin: 0; font-size: calc(16px * var(--pi-scale, 1)); line-height: 1.6; color: var(--pi-text); font-weight: 600; white-space: pre-line; }

    .table-wrap { margin-top: 14px; overflow: auto; border-radius: 12px; border: 1px solid var(--pi-line); background: rgba(255,255,255,.35); max-height: 420px; }
    @media (prefers-color-scheme: dark) { .table-wrap { background: rgba(0,0,0,.15); } }
    table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: calc(13.5px * var(--pi-scale, 1)); }
    th {
      position: sticky; top: 0; text-align: left; padding: 10px 12px; font-size: calc(12.5px * var(--pi-scale, 1)); font-weight: 700;
      text-transform: uppercase; letter-spacing: .04em; color: var(--pi-muted); background: var(--pi-surface-solid); border-bottom: 1px solid var(--pi-line);
      z-index:1;
    }
    td { padding: 10px 12px; border-bottom: 1px solid var(--pi-line); color: var(--pi-text); vertical-align: top; }
    tr:nth-child(even) td { background: rgba(120,110,108,.04); }
    tr:last-child td { border-bottom: 0; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .cell { display: block; max-width: 100%; overflow-wrap: anywhere; }
    tr.suggestion-row { cursor: pointer; }
    tr.suggestion-row td { color: var(--pi-accent); font-weight: 600; }
    tr.suggestion-row:hover td, tr.suggestion-row:focus-visible td { background: var(--pi-accent-soft); }
    tr.suggestion-row:focus-visible { outline: 2px solid rgba(212,90,82,.35); outline-offset: -2px; }
    tr.card-row { cursor: pointer; }
    tr.card-row:hover td, tr.card-row:focus-visible td { background: var(--pi-accent-soft-2); }
    tr.card-row:focus-visible { outline: 2px solid rgba(212,90,82,.35); outline-offset: -2px; }
    .table-hint { margin: 0 0 8px; font-size: calc(12px * var(--pi-scale, 1)); color: var(--pi-muted); }

    .details { margin-top: 12px; border: 1px solid var(--pi-line); border-radius: 10px; background: rgba(120,110,108,.03); }
    .details summary { cursor: pointer; padding: 9px 12px; font-size: calc(12.5px * var(--pi-scale, 1)); font-weight: 600; color: var(--pi-muted); list-style: none; }
    .details summary::-webkit-details-marker { display: none; }
    .details[open] summary { border-bottom: 1px solid var(--pi-line); color: var(--pi-text); }
    .details-body { padding: 10px 12px; display: flex; flex-wrap: wrap; gap: 8px; }
    .meta-pill { font-size: calc(12px * var(--pi-scale, 1)); color: var(--pi-muted); background: rgba(120,110,108,.06); border: 1px solid var(--pi-line); padding: 5px 8px; border-radius: 999px; }
    .meta-pill b { color: var(--pi-text); font-weight: 600; }
    .sql-block { margin:0; padding:12px; font-family: var(--pi-mono); font-size: calc(12px * var(--pi-scale,1)); line-height:1.6; overflow:auto; white-space:pre-wrap; color: var(--pi-text); }

    .actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; align-items:center; }
    .ghost {
      padding: 7px 10px; border-radius: 9px; border: 1px solid var(--pi-line); background: transparent;
      color: var(--pi-muted); font-size: calc(12.5px * var(--pi-scale, 1)); font-weight: 600; cursor: pointer;
    }
    .ghost:hover { background: var(--pi-accent-soft-2); border-color: rgba(212,90,82,.2); color: var(--pi-text); }
    .icon-ghost { width:30px; height:30px; padding:0; display:inline-grid; place-items:center; }

    .typing { display:inline-flex; gap:5px; align-items:center; padding: 4px 2px; }
    .typing span { width:7px; height:7px; border-radius:50%; background: var(--pi-muted); opacity:.4; animation: bounce 1s infinite; }
    .typing span:nth-child(2){ animation-delay:.15s; } .typing span:nth-child(3){ animation-delay:.3s; }
    @keyframes bounce { 0%,80%,100%{ transform:translateY(0); opacity:.35;} 40%{ transform:translateY(-4px); opacity:.9;} }

    .composer { padding: 12px 16px 16px; border-top: 1px solid var(--pi-line); background: rgba(255,255,255,.18); }
    @media (prefers-color-scheme: dark) { .composer { background: rgba(0,0,0,.08); } }
    .composer-box {
      display: flex; gap: 10px; align-items: flex-end; padding: 6px; border-radius: 16px;
      background: var(--pi-surface-2); border: 1px solid var(--pi-line);
    }
    .composer-box:focus-within { border-color: rgba(212,90,82,.4); box-shadow: 0 0 0 3px rgba(212,90,82,.10); }
    .q {
      flex: 1; min-height: 44px; max-height: 160px; resize: none; padding: 10px 10px;
      border: 0; outline: 0; background: transparent; color: var(--pi-text); font-size: calc(15px * var(--pi-scale, 1)); line-height: 1.5;
    }
    .q::placeholder { color: var(--pi-muted); opacity:.8; }
    .send {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-width: 72px;
      padding: 10px 14px; border: 0; border-radius: 12px; cursor: pointer; color: #fff;
      font-size: calc(14px * var(--pi-scale, 1)); font-weight: 650; background: linear-gradient(135deg, var(--pi-accent), #bf4f48);
    }
    .send:hover { filter: brightness(1.04); }
    .send:disabled { opacity: .55; cursor: default; }
    .composer-hint { margin: 8px 4px 0; font-size: calc(12px * var(--pi-scale, 1)); color: var(--pi-muted); }
    .help-wrap { position: relative; }
    .help-btn { border:0; background:transparent; color:var(--pi-muted); font-size:calc(12px * var(--pi-scale,1)); padding:4px 2px; cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
    .help-btn:hover { color:var(--pi-text); }
    .help-panel { margin-top:10px; border:1px solid var(--pi-line); border-radius:12px; background:var(--pi-surface-solid); padding:12px; box-shadow: var(--pi-shadow); }
    .help-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:8px; }
    .help-title { margin:0; font-size:calc(13px * var(--pi-scale,1)); font-weight:700; color:var(--pi-text); }
    .help-close { border:0; background:transparent; color:var(--pi-muted); cursor:pointer; font-size:16px; line-height:1; padding:4px; border-radius:8px; }
    .help-close:hover { background:rgba(120,110,108,.10); color:var(--pi-text); }
    .help-section { margin-top:8px; }
    .help-section-title { font-size:calc(11px * var(--pi-scale,1)); font-weight:700; color:var(--pi-muted); text-transform:uppercase; letter-spacing:.04em; margin-bottom:6px; }
    .help-items { display:flex; flex-wrap:wrap; gap:8px; }
    .help-item { padding:7px 10px; border-radius:999px; border:1px solid var(--pi-line); background:var(--pi-surface-2); color:var(--pi-text); font-size:calc(12px * var(--pi-scale,1)); cursor:pointer; }
    .help-item:hover { border-color: rgba(212,90,82,.28); background: var(--pi-accent-soft-2); }
    .help-note { margin:10px 2px 0; font-size:calc(11.5px * var(--pi-scale,1)); color:var(--pi-muted); line-height:1.5; }
    .thinking { font-size: calc(13px * var(--pi-scale,1)); color: var(--pi-muted); }
  `;
  const EXAMPLES = [
    'Cards in tasks daily',
    'Cards in Doing',
    'Cards on hold',
    'Overdue cards',
    'Which tasks look risky or stuck?',
    'Monthly report',
  ];

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([k, v]) => {
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
    });
    children.flat().forEach((c) => {
      if (c == null || c === false) return;
      node.append(c.nodeType ? c : document.createTextNode(String(c)));
    });
    return node;
  };

  const ICON = {
    spark: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z"/><path d="M19 15l.8 2.2 2.2.8-2.2.8L19 21l-.8-2.2L16 18l2.2-.8.8-2.2z"/></svg>',
    close: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6l-12 12"/></svg>',
    plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    wide: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
    narrow: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 14h6v6M20 10h-6V4M10 14l-7 7M14 10l7-7"/></svg>',
    copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    dl: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v12M7 11l5 5 5-5M5 21h14"/></svg>',
  };

  function label(column) {
    return String(column).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  function cell(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    const text = String(value);
    return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…` : text;
  }
  function isNumericColumn(rows, col) {
    let seen = 0;
    for (const r of rows) {
      const v = r[col];
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)))) { seen++; continue; }
      return false;
    }
    return seen > 0;
  }
  function toCsv(columns, rows) {
    const escape = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    return [columns.map(escape).join(','), ...rows.map((r) => columns.map((c) => escape(r[c])).join(','))].join('\n');
  }
  async function copyText(text) {
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
    try {
      const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly',''); ta.style.position='fixed'; ta.style.left='-9999px'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length); const ok = document.execCommand('copy'); document.body.removeChild(ta); return ok;
    } catch { return false; }
  }
  function downloadCsv(filename, csv) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' }); const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
  }
  function autoGrow(textarea) { textarea.style.height = 'auto'; textarea.style.height = Math.min(textarea.scrollHeight, 160) + 'px'; }
  function fmtTime(ts) { try { const d = new Date(ts); if (isNaN(d.getTime())) return ''; return d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}); } catch { return ''; } }
  function nowIso() { return new Date().toISOString(); }

  function build() {
    const host = el('div', { id: 'planka-insights-host' });
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    root.append(el('style', { text: STYLES }));

    const fab = el('button', { className: 'fab', id: 'pi-fab', type: 'button', 'aria-label': 'Open Planka Insights' },
      el('span', { className: 'fab-icon', html: ICON.spark }), el('span', { text: 'Insights' })
    );
    const backdrop = el('div', { className: 'backdrop' }); backdrop.hidden = true;
    const panel = el('div', { className: 'panel', id: 'pi-panel', role: 'dialog', 'aria-label': 'Planka Insights' }); panel.hidden = true;

    const close = el('button', { className: 'icon-btn', type: 'button', 'aria-label': 'Close', title: 'Close (Esc)', html: ICON.close });
    const wideBtn = el('button', { className: 'icon-btn', type: 'button', 'aria-label': 'Expand', title: 'Expand', html: ICON.wide });
    const newChatBtn = el('button', { className: 'icon-btn', type: 'button', 'aria-label': 'New chat', title: 'New chat', html: ICON.plus });
    const smaller = el('button', { className: 'icon-btn', type: 'button', 'aria-label': 'Smaller text', title: 'Smaller text', text: 'A-' });
    const bigger = el('button', { className: 'icon-btn', type: 'button', 'aria-label': 'Larger text', title: 'Larger text', text: 'A+' });
    const tier = el('span', { className: 'pill muted', id: 'pi-tier', text: 'Read-only' });
    const modePill = el('span', { className: 'pill', text: 'Workspace' });
    const modelSelect = el('select', { className: 'model-select', id: 'pi-model', title: 'AI model (admin)', style: 'display:none;max-width:180px;font:inherit;font-size:12px;padding:6px 8px;border-radius:10px;border:1px solid var(--pi-border,#d0d7de);background:var(--pi-surface,#fff);color:inherit;' });
    modelSelect.appendChild(el('option', { value: '', text: 'Model: default' }));

    const titleEl = el('h1', { className: 'title', text: 'Planka Insights' });
    const header = el('div', { className: 'header' },
      el('div', { className: 'brand' },
        el('div', { className: 'title-row' }, el('span', { html: ICON.spark, style: 'color:var(--pi-accent);display:grid;place-items:center;' }), titleEl),
        el('p', { className: 'subtitle', text: 'Ask about work, status, and activity on this board' })
      ),
      el('div', { className: 'header-actions' }, modePill, modelSelect, tier, smaller, bigger, newChatBtn, wideBtn, close)
    );

    const metaBar = el('div', { className: 'meta-bar', id: 'pi-metabar' });
    const out = el('div', { className: 'body', id: 'pi-out' });
    const ta = el('textarea', { className: 'q', id: 'pi-q', rows: '1', placeholder: 'Ask about cards, people, or activity…' });
    const send = el('button', { className: 'send', id: 'pi-send', type: 'button' }, el('span', { text: 'Send' }));
    const hint = el('div', { className: 'composer-hint', text: 'Enter to send · Shift+Enter for a new line' });
    const helpBtn = el('button', { className: 'help-btn', type: 'button', text: 'What can I ask?' , 'aria-expanded': 'false' });
    const helpPanel = el('div', { className: 'help-panel' });
    helpPanel.hidden = true;
    const helpGroups = [
      { title: 'Lists', items: ['Cards in tasks daily', 'Cards in Doing', 'Cards on hold', 'Cards in Done', 'Cards in Archive'] },
      { title: 'Problems', items: ['Overdue cards', 'Which tasks look risky or stuck?', 'Unassigned cards'] },
      { title: 'Comments', items: ['Comments on cards in Doing'] },
      { title: 'Reports', items: ['Monthly report', 'Quarterly report', 'Who is the best performer this quarter'] },
    ];
    const helpClose = el('button', { className: 'help-close', type: 'button', title: 'Close', 'aria-label': 'Close help', text: '×' });
    helpPanel.append(
      el('div', { className: 'help-head' }, el('p', { className: 'help-title', text: 'What can I ask?' }), helpClose),
      ...helpGroups.map(g => el('div', { className: 'help-section' },
        el('div', { className: 'help-section-title', text: g.title }),
        el('div', { className: 'help-items' }, g.items.map(q => el('button', { className: 'help-item', type: 'button', text: q, onClick: () => { if (!busy) ask(q); } })))
      )),
      el('p', { className: 'help-note', text: 'You can also type: who is working on <card name> · comments on <card name>' })
    );
    const composer = el('div', { className: 'composer' },
      el('div', { className: 'composer-box' }, ta, send),
      el('div', { className: 'help-wrap' }, helpBtn, helpPanel),
      hint
    );
    panel.append(header, metaBar, out, composer);
    root.append(fab, backdrop, panel);

    async function loadModels() {
      try {
        const res = await api('/insights/models');
        const models = Array.isArray(res.models) ? res.models : [];
        const current = res.current || '';
        // reset
        while (modelSelect.options.length > 1) modelSelect.remove(1);
        for (const m of models) {
          const opt = el('option', { value: m.id || '', text: m.label || m.id || '' });
          if (m.id === current) opt.selected = true;
          modelSelect.appendChild(opt);
        }
      } catch (e) {
        // keep default option only
      }
    }

    function applyScale() { panel.style.setProperty('--pi-scale', String(fontScale)); fab.style.setProperty('--pi-scale', String(fontScale)); }
    function setWide(v) { wide = !!v; panel.classList.toggle('wide', wide); wideBtn.innerHTML = wide ? ICON.narrow : ICON.wide; wideBtn.title = wide ? 'Compact' : 'Expand'; }
    let modelsLoaded = false;
    function open() { panel.hidden = false; backdrop.hidden = false; fab.hidden = true; if (!modelsLoaded) { modelsLoaded = true; loadModels(); } ta.focus(); scrollBottom(); }
    function closePanel() { panel.hidden = true; backdrop.hidden = true; fab.hidden = false; fab.focus(); }

    function scrollBottom() { requestAnimationFrame(() => { out.scrollTop = out.scrollHeight; }); }

    function renderMeta(meta) {
      metaBar.replaceChildren();
      if (!meta) return;
      const aiCap = meta.aiCap;
      if (aiCap && typeof aiCap.used === 'number') {
        const warn = aiCap.hit || (aiCap.remaining <= 10);
        metaBar.append(el('span', { className: 'usage' + (warn ? ' warn' : ''), text: warn ? `AI limit reached · ${aiCap.used}/${aiCap.limit}` : `AI ${aiCap.used}/${aiCap.limit}` }));
      }
    }

    function renderWelcome() {
      const w = el('div', { className: 'welcome' },
        el('h2', { className: 'welcome-title', text: 'Hi — how can I help?' }),
        el('p', { className: 'welcome-text', text: 'Ask about cards, people, workload, or activity. I’ll answer from live Planka data (read-only).' }),
        el('div', { className: 'chips' }, EXAMPLES.map((q) => el('button', { className: 'chip', type: 'button', text: q, onClick: () => ask(q) }))),
        el('p', { className: 'welcome-hint', text: 'Or type: who is working on <card name> · comments on cards in <list> · cards in <list>' })
      );
      return w;
    }
    function renderTable(answer) {
      const cols = Array.isArray(answer.columns) ? answer.columns : [];
      const rows = Array.isArray(answer.rows) ? answer.rows.slice(0, MAX_ROWS) : [];
      if (!cols.length || !rows.length) return null;
      const isSuggestionTable = cols.length === 1 && cols[0] === 'suggestion';
      const cardIdCol = !isSuggestionTable ? (cols.find(c => c === 'card_id') || null) : null;
      const numericCols = new Set(cols.filter((c) => isNumericColumn(rows, c)));
      const thead = el('thead', {}, el('tr', {}, cols.map((c) => el('th', { className: numericCols.has(c) ? 'num' : '', text: label(c) }))));
      const tbody = el('tbody', {}, rows.map((r) => {
        const trProps = {};
        if (isSuggestionTable) {
          const suggestionText = String((r && r[cols[0]]) == null ? '' : r[cols[0]]);
          trProps.className = 'suggestion-row';
          trProps.tabIndex = 0;
          trProps.role = 'button';
          trProps.title = suggestionText;
          trProps.onClick = () => { if (!busy) ask(suggestionText); };
          trProps.onKeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!busy) ask(suggestionText); } };
        } else if (cardIdCol) {
          const cardId = (r && r[cardIdCol]) == null ? '' : String(r[cardIdCol]).trim();
          if (cardId) {
            const q = 'ticket lookup ' + cardId;
            trProps.className = 'card-row';
            trProps.tabIndex = 0;
            trProps.role = 'button';
            trProps.title = q;
            trProps.onClick = () => { if (!busy) ask(q); };
            trProps.onKeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!busy) ask(q); } };
          }
        }
        return el('tr', trProps, cols.map((c) => {
          const raw = r ? r[c] : undefined;
          return el('td', { className: numericCols.has(c) ? 'num' : '' , title: raw === null || raw === undefined ? '' : String(raw) }, el('span', { className: 'cell', text: cell(raw) }));
        }));
      }));
      const wrap = el('div', { className: 'table-wrap' }, el('table', {}, thead, tbody));
      if (cardIdCol) return el('div', {}, el('p', { className: 'table-hint', text: 'Click a card to see its members and comments.' }), wrap);
      return wrap;
    }

    function renderAnswerBlock(msg) {
      const answer = msg.answer || {};
      const meta = msg.meta || {};
      const wrap = el('div', {});
      const kind = (meta.answerKind || '').toLowerCase();
      let labelText = meta.answerLabel || (kind === 'official' ? 'Official (certified metric)' : kind === 'exploratory' ? 'AI-generated (exploratory)' : kind === 'clarification' ? 'Clarification' : '');
      if (kind === 'clarification' && labelText === 'Clarification needed') labelText = 'Try one of these';
      if (labelText) {
        const cls = kind === 'official' ? 'official' : (kind === 'exploratory' ? 'exploratory' : (kind === 'clarification' ? 'clarification' : ''));
        wrap.append(el('div', { className: 'answer-head' }, el('span', { className: 'answer-label ' + cls, text: labelText })));
      }
      const notices = [];
      if (meta.notice) notices.push({text: meta.notice, cls: 'notice-banner'});
      if (meta.partialNotice) notices.push({text: meta.partialNotice, cls: 'notice-banner partial'});
      if (meta.floorNotice) notices.push({text: meta.floorNotice, cls: 'notice-banner partial'});
      notices.forEach(n => wrap.append(el('div', { className: n.cls, text: n.text })));
      wrap.append(el('p', { className: 'summary', text: answer.summary || 'No answer.' }));

      const table = renderTable(answer);
      if (table) wrap.append(table);

      const cols = Array.isArray(answer.columns) ? answer.columns : [];
      const rows = Array.isArray(answer.rows) ? answer.rows : [];
      if (cols.length && rows.length) {
        const actions = el('div', { className: 'actions' });
        const csv = () => toCsv(cols, rows);
        actions.append(
          el('button', { className: 'ghost icon-ghost', type: 'button', title: 'Copy CSV', 'aria-label':'Copy CSV', html: ICON.copy, onClick: async (e) => { const ok = await copyText(csv()); const b=e.currentTarget; b.title=ok?'Copied':'Copy failed'; setTimeout(()=>b.title='Copy CSV',1200);} }),
          el('button', { className: 'ghost icon-ghost', type: 'button', title: 'Download CSV', 'aria-label':'Download CSV', html: ICON.dl, onClick: () => downloadCsv('planka-insights.csv', csv()) })
        );
        wrap.append(actions);
      }

      const sql = meta.sql;
      if (sql) {
        const details = el('details', { className: 'details' }, el('summary', { text: 'Show SQL' }), el('pre', { className: 'sql-block', text: String(sql) }));
        wrap.append(details);
      }

      const detailsBits = [];
      if (answer.understoodAs) detailsBits.push(['Understood as', String(answer.understoodAs)]);
      if (meta.intentId) detailsBits.push(['Intent', meta.intentId]);
      if (meta.source) detailsBits.push(['Source', meta.source]);
      if (answer.rowCount != null) detailsBits.push(['Rows', String(answer.rowCount)]);
      if (detailsBits.length) {
        const details = el('details', { className: 'details' }, el('summary', { text: 'Details' }), el('div', { className: 'details-body' }, detailsBits.map(([k,v]) => el('span', { className: 'meta-pill' }, el('b', { text: k + ': ' }), v))));
        wrap.append(details);
      }
      return wrap;
    }

    function renderMessages() {
      out.replaceChildren();
      if (!messages.length) { out.append(renderWelcome()); return; }
      for (const msg of messages) {
        if (msg.role === 'user') {
          out.append(el('div', { className: 'msg user' }, el('div', { className: 'bubble' }, el('div', { text: msg.text }), el('div', { className: 'msg-meta', text: fmtTime(msg.ts) }))));
        } else if (msg.role === 'bot') {
          const bubble = el('div', { className: 'bubble' });
          bubble.append(renderAnswerBlock(msg));
          bubble.append(el('div', { className: 'msg-meta', text: fmtTime(msg.ts) }));
          out.append(el('div', { className: 'msg bot' }, bubble));
        } else if (msg.role === 'typing') {
          out.append(el('div', { className: 'msg bot', id: 'pi-typing' }, el('div', { className: 'bubble' }, el('div', { className: 'thinking', text: 'Thinking...' }))));
        }
      }
      scrollBottom();
    }
    function pushMessage(msg) {
      messages.push(msg);
      if (msg.role !== 'typing') {
        const toSave = messages.filter(m => m.role === 'user' || m.role === 'bot').slice(-MAX_SAVED);
        messages = toSave;
        saveChat(messages);
      }
      renderMessages();
    }

    function friendlyError(err, question) {
      console.error('[insights] error', err);
      const code = err && err.code;
      const raw = String((err && err.message) || '');
      if (code === 429) {
        const msg = (raw && !/^(rate_limited|too many requests)$/i.test(raw))
          ? raw
          : 'Too many questions in a short time. Wait a few seconds and try again.';
        return {
          summary: msg,
          understoodAs: '',
          columns: ['suggestion'], rows: EXAMPLES.slice(0,5).map(s=>({suggestion:s})), rowCount: 5
        };
      }
      if (code === 401) return { summary: 'Your session expired. Please sign in again.', columns: [], rows: [], rowCount: 0 };
      if (code === 403) return { summary: 'Planka Insights is available to admins only.', columns: [], rows: [], rowCount: 0 };
      if (raw && !/^internal_error$|^request failed/i.test(raw)) {
        return {
          summary: raw,
          columns: ['suggestion'], rows: EXAMPLES.slice(0,5).map(s=>({suggestion:s})), rowCount: 5
        };
      }
      return {
        summary: "I couldn't answer that one. Try rephrasing, or pick an example below.",
        columns: ['suggestion'], rows: EXAMPLES.slice(0,5).map(s=>({suggestion:s})), rowCount: 5
      };
    }

    async function ask(question) {
      const q = String(question || ta.value || '').trim();
      if (!q || busy) return;
      busy = true; send.disabled = true; ta.value = ''; autoGrow(ta);
      pushMessage({ role: 'user', text: q, ts: nowIso() });
      // typing indicator
      messages.push({ role: 'typing', ts: nowIso() });
      renderMessages();
      try {
        const selectedModel = (modelSelect && modelSelect.value) || '';
        const payload = { question: q, mode: 'auto' };
        if (selectedModel) payload.model = selectedModel;
        const body = await api('/insights/ask', { method: 'POST', body: JSON.stringify(payload) });
        messages = messages.filter(m => m.role !== 'typing');
        const meta = body.meta || body.result?.meta || {};
        renderMeta(meta);
        const answer = body.answer || body.result?.answer || { summary: 'No answer.', columns:[], rows:[], rowCount:0 };
        if (body.understoodAs && !answer.understoodAs) answer.understoodAs = body.understoodAs;
        pushMessage({ role: 'bot', answer, meta, ts: nowIso() });
      } catch (err) {
        messages = messages.filter(m => m.role !== 'typing');
        const answer = friendlyError(err, q);
        pushMessage({ role: 'bot', answer, meta: { answerKind: 'clarification', answerLabel: 'Notice' }, ts: nowIso() });
      } finally {
        busy = false; send.disabled = false; ta.focus();
      }
    }

    let isAdminUser = false;
    function toggleHelp(force) {
      const next = typeof force === 'boolean' ? force : helpPanel.hidden;
      helpPanel.hidden = !next;
      helpBtn.setAttribute('aria-expanded', String(next));
    }
    // events
    fab.addEventListener('click', open);
    backdrop.addEventListener('click', closePanel);
    close.addEventListener('click', closePanel);
    wideBtn.addEventListener('click', () => setWide(!wide));
    newChatBtn.addEventListener('click', () => { messages = []; saveChat(messages); renderMeta(null); renderMessages(); ta.focus(); });
    smaller.addEventListener('click', () => { fontScale = Math.max(0.85, Math.round((fontScale - 0.05) * 100) / 100); saveFontScale(fontScale); applyScale(); });
    bigger.addEventListener('click', () => { fontScale = Math.min(1.3, Math.round((fontScale + 0.05) * 100) / 100); saveFontScale(fontScale); applyScale(); });
    send.addEventListener('click', () => ask());
    ta.addEventListener('input', () => autoGrow(ta));
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); }
    });
    helpBtn.addEventListener('click', () => toggleHelp());
    helpClose.addEventListener('click', () => toggleHelp(false));
    titleEl.addEventListener('click', (e) => { if (e.shiftKey && isAdminUser) { modelSelect.style.display = (modelSelect.style.display === 'none' ? '' : 'none'); } });
    // Prevent Planka global shortcuts (e.g. 'f' opens search) while using the panel.
    const stopKeys = (e) => e.stopPropagation();
    panel.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape' && !panel.hidden) closePanel(); });
    panel.addEventListener('keypress', stopKeys);
    panel.addEventListener('keyup', stopKeys);
    fab.addEventListener('keydown', stopKeys);
    fab.addEventListener('keypress', stopKeys);
    fab.addEventListener('keyup', stopKeys);
    host.addEventListener('keydown', stopKeys);
    host.addEventListener('keypress', stopKeys);
    host.addEventListener('keyup', stopKeys);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) closePanel(); });

    // initial
    fontScale = loadFontScale(); applyScale(); setWide(false);
    renderMessages();

    // async auth/whoami (don't block UI)
    (async () => {
      try {
        const who = await api('/insights/whoami');
        if (who && who.user && who.user.id) {
          currentUserId = String(who.user.id);
          isAdminUser = who.user.role === 'admin';
          fontScale = loadFontScale(); applyScale();
          messages = loadChat(); renderMessages();
          tier.textContent = who.user.role === 'admin' ? 'Admin' : 'Read-only';
          tier.classList.toggle('muted', who.user.role !== 'admin');
        }
      } catch (e) {
        // not admin / not signed in -> hide launcher
        LOG('whoami failed', e && e.message);
        host.style.display = 'none';
      }
    })();

    // clear history is available via New chat; also expose via long-press? keep simple: add a small link in hint
    const clearBtn = el('button', { className: 'ghost', type: 'button', text: 'Clear history', style:'margin-left:8px;padding:2px 8px;font-size:12px;' , onClick: () => { messages=[]; saveChat(messages); renderMeta(null); renderMessages(); }});
    hint.append(clearBtn);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();

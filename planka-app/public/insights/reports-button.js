/*!
 * Planka Reports button (admin-only).
 * Adds a "Reports" launcher to the Planka interface and downloads CSV/PDF reports
 * from the local insights service (/insights/report). Read-only.
 */
(function () {
  'use strict';

  const BASE_PATH = (window.BASE_PATH || '').replace(/\/+$/, '');
  const API = (
    window.PLANKA_REPORTS_URL ||
    window.PLANKA_INSIGHTS_URL ||
    `${location.origin}${BASE_PATH}`
  ).replace(/\/+$/, '');

  console.info('[planka-reports] script loaded');

  const REPORTS = [
    { id: 'cards-by-list', label: 'Cards by list', hint: 'Open cards per list' },
    { id: 'overdue', label: 'Overdue', hint: 'Past due, not completed' },
    { id: 'workload', label: 'Workload by user', hint: 'Assigned open cards per user' },
    { id: 'aging', label: 'Aging (To Do / Doing)', hint: 'Days since last activity' },
  ];

  function token() {
    const m = document.cookie.match(/(?:^|;\s*)accessToken=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    try { return window.localStorage.getItem('accessToken') || null; } catch { return null; }
  }

  async function api(path) {
    const t = token();
    if (!t) throw Object.assign(new Error('Not signed in'), { code: 401 });
    const res = await fetch(API + path, {
      credentials: 'include',
      headers: { authorization: `Bearer ${t}` },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) {
      const msg = body.message || body.error || `Request failed (${res.status})`;
      throw Object.assign(new Error(msg.replace(/_/g, ' ')), { code: res.status });
    }
    return body;
  }

  const CSS = `
  .pr-fab {
    position: fixed; left: 22px; bottom: 22px; z-index: 2147482999;
    display: inline-flex; align-items: center; gap: 9px;
    padding: 12px 17px; border: 1px solid rgba(255,255,255,.22); border-radius: 999px;
    cursor: pointer; color: #fff; font: 600 14px "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    background: linear-gradient(135deg, #d45a52, #b84a43);
    box-shadow: 0 10px 28px rgba(180,70,60,.35);
    transition: transform .16s ease, box-shadow .16s ease, background .16s ease;
  }
  .pr-fab:hover { transform: translateY(-2px); box-shadow: 0 14px 34px rgba(180,70,60,.42); }
  .pr-fab[hidden], .pr-backdrop[hidden] { display: none !important; }
  .pr-fab svg { width: 18px; height: 18px; flex: none; }

  .pr-backdrop {
    position: fixed; inset: 0; z-index: 2147483100;
    background: rgba(15,23,42,.42); backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px);
    display: flex; align-items: center; justify-content: center; padding: 16px;
  }
  .pr-modal {
    width: 100%; max-width: 440px; max-height: 90vh; overflow: auto;
    background: #fff; color: #2a2524; border-radius: 16px;
    border: 1px solid rgba(60,35,30,.12);
    box-shadow: 0 18px 50px rgba(40,20,18,.28), 0 2px 8px rgba(40,20,18,.12);
    font: 14px "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  }
  .pr-head {
    background: linear-gradient(135deg, #d45a52, #b84a43); color: #fff;
    padding: 16px 20px; border-radius: 16px 16px 0 0;
  }
  .pr-head h3 { margin: 0; font-size: 18px; font-weight: 700; }
  .pr-head p { margin: 4px 0 0; font-size: 12px; opacity: .9; }
  .pr-body { padding: 18px 20px 20px; }
  .pr-label { display: block; font-size: 12px; font-weight: 700; color: #6f6765; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 6px; }
  .pr-field { margin-bottom: 14px; }
  .pr-select, .pr-input {
    width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px;
    border: 1px solid rgba(60,35,30,.22); background: #fff; color: #2a2524; font: inherit;
  }
  .pr-select:focus, .pr-input:focus { outline: none; border-color: #d45a52; box-shadow: 0 0 0 1px rgba(212,90,82,.35); }
  .pr-formats { display: flex; gap: 8px; }
  .pr-pill {
    flex: 1; position: relative; cursor: pointer;
  }
  .pr-pill input { position: absolute; opacity: 0; pointer-events: none; }
  .pr-pill span {
    display: block; text-align: center; padding: 9px 10px; border-radius: 10px;
    border: 1px solid rgba(60,35,30,.22); font-weight: 600; color: #2a2524; background: #fff;
  }
  .pr-pill input:checked + span { background: #d45a52; border-color: #d45a52; color: #fff; }
  .pr-hint { margin: 10px 0 0; font-size: 12px; color: #6f6765; }
  .pr-status { margin: 10px 0 0; font-size: 12.5px; min-height: 16px; }
  .pr-status.err { color: #b83d3d; }
  .pr-status.ok { color: #2f855a; }
  .pr-actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 16px; }
  .pr-btn {
    padding: 10px 16px; border-radius: 10px; border: 1px solid transparent;
    font: 600 14px "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; cursor: pointer;
  }
  .pr-btn:disabled { opacity: .6; cursor: default; }
  .pr-cancel { background: rgba(60,35,30,.06); color: #2a2524; border-color: rgba(60,35,30,.12); }
  .pr-download { background: #d45a52; color: #fff; }
  .pr-download:hover:not(:disabled) { background: #b84a43; }
  @media (max-width: 700px) { .pr-fab { bottom: 14px; left: 14px; } }
  `;

  let fab = null;
  let backdrop = null;
  let lastFocus = null;
  let generating = false;

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k === 'className') node.className = attrs[k];
        else if (k.startsWith('on') && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      }
    }
    for (const c of children || []) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return node;
  }

  function ensureStyles() {
    if (document.getElementById('pr-styles')) return;
    document.head.appendChild(el('style', { id: 'pr-styles', text: CSS }));
  }

  function close() {
    if (backdrop) { backdrop.remove(); backdrop = null; }
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
    lastFocus = null;
  }

  function setStatus(modal, msg, kind) {
    const s = modal.querySelector('.pr-status');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'pr-status' + (kind ? ' ' + kind : '');
  }

  async function download(modal) {
    if (generating) return;
    const type = modal.querySelector('.pr-select').value;
    const board = modal.querySelector('.pr-input').value.trim();
    const format = modal.querySelector('input[name="pr-format"]:checked').value;
    const btn = modal.querySelector('.pr-download');
    generating = true;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Generating...';
    setStatus(modal, '');
    try {
      const params = new URLSearchParams({ type, format });
      if (board) params.set('board', board);
      const t = token();
      if (!t) throw new Error('Not signed in');
      const res = await fetch(API + '/insights/report?' + params.toString(), {
        credentials: 'include',
        headers: { authorization: `Bearer ${t}` },
      });
      if (!res.ok) {
        let msg = `Request failed (${res.status})`;
        try {
          const body = await res.json();
          if (body && (body.error || body.detail)) msg = String(body.detail || body.error).replace(/_/g, ' ');
        } catch {}
        throw new Error(msg);
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const m = cd.match(/filename="([^"]+)"/);
      const filename = (m && m[1]) || `planka-${type}.${format}`;
      const url = URL.createObjectURL(blob);
      const a = el('a', { href: url, download: filename });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setStatus(modal, 'Downloaded: ' + filename, 'ok');
    } catch (e) {
      setStatus(modal, e && e.message ? e.message : 'Download failed', 'err');
    } finally {
      generating = false;
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  function open() {
    if (backdrop) return;
    lastFocus = document.activeElement;
    ensureStyles();

    const select = el('select', { className: 'pr-select', id: 'pr-report-type' });
    for (const r of REPORTS) {
      select.appendChild(el('option', { value: r.id, text: r.label + ' — ' + r.hint }));
    }

    const boardInput = el('input', {
      className: 'pr-input', id: 'pr-board', type: 'text', autocomplete: 'off',
      placeholder: 'All boards (leave blank)',
    });

    const mkPill = (val, label, checked) => el('label', { className: 'pr-pill' }, [
      el('input', { type: 'radio', name: 'pr-format', value: val, ...(checked ? { checked: 'checked' } : {}) }),
      el('span', { text: label }),
    ]);

    const modal = el('div', { className: 'pr-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pr-title' }, [
      el('div', { className: 'pr-head' }, [
        el('h3', { id: 'pr-title', text: 'Reports' }),
        el('p', { text: 'Admin only · read-only · CSV or PDF' }),
      ]),
      el('div', { className: 'pr-body' }, [
        el('div', { className: 'pr-field' }, [
          el('label', { className: 'pr-label', for: 'pr-report-type', text: 'Report' }),
          select,
        ]),
        el('div', { className: 'pr-field' }, [
          el('label', { className: 'pr-label', for: 'pr-board', text: 'Board (optional)' }),
          boardInput,
        ]),
        el('div', { className: 'pr-field' }, [
          el('span', { className: 'pr-label', text: 'Format' }),
          el('div', { className: 'pr-formats' }, [
            mkPill('pdf', 'PDF', true),
            mkPill('csv', 'CSV', false),
          ]),
        ]),
        el('p', { className: 'pr-hint', text: 'Tip: type the board name exactly (example: PC-Tasks). Leave blank for all boards.' }),
        el('p', { className: 'pr-status', role: 'status' }),
        el('div', { className: 'pr-actions' }, [
          el('button', { type: 'button', className: 'pr-btn pr-cancel', text: 'Cancel', onclick: close }),
          el('button', { type: 'button', className: 'pr-btn pr-download', text: 'Download', onclick: () => download(modal) }),
        ]),
      ]),
    ]);

    backdrop = el('div', { className: 'pr-backdrop', onclick: (e) => { if (e.target === backdrop) close(); } }, [modal]);
    document.body.appendChild(backdrop);
    select.focus();

    const onKey = (e) => {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); }
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) document.removeEventListener('keydown', onKey);
    });
  }

  function mount() {
    if (document.querySelector('.pr-fab')) return;
    ensureStyles();
    fab = el('button', {
      type: 'button', className: 'pr-fab', 'aria-label': 'Open reports',
      html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><rect x="7" y="12" width="3" height="6" rx=".5"/><rect x="12" y="8" width="3" height="10" rx=".5"/><rect x="17" y="5" width="3" height="13" rx=".5"/></svg><span>Reports</span>',
      onclick: open,
    });
    document.body.appendChild(fab);
  }

  async function init() {
    mount();
    try {
      const who = await api('/insights/whoami');
      const role = who && who.user && who.user.role;
      console.info('[planka-reports] whoami role:', role || '(none)');
      if (role !== 'admin') {
        console.info('[planka-reports] not admin: hiding button');
        if (fab) fab.remove();
      }
    } catch (e) {
      // Keep the button visible for testing; the server still enforces admin-only.
      console.warn('[planka-reports] whoami failed:', e && e.message);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { Client } = require('/var/www/planka/node_modules/pg');
const nodemailer = require('/var/www/planka/node_modules/nodemailer');

function readEnv(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function saveJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)); }
function esc(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtDay(d, tz) { try { return new Date(d).toLocaleDateString('en-IN', { timeZone: tz, weekday:'long', day:'2-digit', month:'short', year:'numeric' }); } catch { return ''; } }
function fmtDateTime(d, tz) { try { return new Date(d).toLocaleString('en-IN', { timeZone: tz, day:'2-digit', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit' }); } catch { return ''; } }

const env = readEnv('/var/www/planka/.env');
const emailFlags = readEnv('/etc/planka-notify/email-flags.env');
const EMAIL_ENABLED = /^(1|true|yes|on)$/i.test(String(emailFlags.EMAIL_ENABLED_STALE_REMINDER || '').trim());
const baseCfg = readJson('/etc/planka-notify/config.json');
const cfg = readJson('/etc/planka-stale-reminders/config.json');
const smtp = baseCfg.smtp || {};
const tz = cfg.tz || baseCfg.tz || 'Asia/Kolkata';
const to = cfg.to || smtp.to;
const from = cfg.from || smtp.from || smtp.user;
const stateFile = cfg.stateFile || '/var/lib/planka-stale-reminders/state.json';
const staleDays = Number(cfg.staleDays || 7);
const lists = Array.isArray(cfg.lists) && cfg.lists.length ? cfg.lists : ['To Do', 'Doing', 'On Hold tasks'];
const DRY = process.env.DRY_RUN === '1';
const DB = process.env.DATABASE_URL || env.DATABASE_URL;

async function sendMail(subject, html, text) {
  const tr = nodemailer.createTransport({
    host: smtp.host, port: smtp.port || 587, secure: !!smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  await tr.sendMail({ from, to, subject, html, text });
}

function cardBlock(it) {
  const age = Math.floor(Number(it.stale_days || 0));
  return `<div style="margin-bottom:14px;padding:12px 14px;background:#ffffff;border-left:4px solid #0f766e;border-radius:6px;">
    <div style="font-size:15px;font-weight:bold;color:#0f172a;">${esc(it.card_name)}</div>
    <div style="font-size:13px;color:#475569;margin-top:4px;">${esc(it.board_name)} / ${esc(it.list_name)} &nbsp;•&nbsp; ${esc(it.members || 'Unassigned')} &nbsp;•&nbsp; Last activity: ${esc(it.last_activity_label || 'Unknown')} &nbsp;•&nbsp; <span style="color:#0f766e;font-weight:bold;">${age} day${age===1?'':'s'} stale</span></div>
  </div>`;
}

(async () => {
  if (!DB) throw new Error('DATABASE_URL not found');
  if (!EMAIL_ENABLED && !DRY) {
    console.log('skip: email disabled (EMAIL_ENABLED_STALE_REMINDER != 1)');
    return;
  }
  if (!smtp.host || !smtp.user || !smtp.pass) throw new Error('SMTP config missing in /etc/planka-notify/config.json');
  if (!to) throw new Error('Recipient missing (cfg.to)');

  const now = new Date();
  const state = readJson(stateFile);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year:'numeric', month:'2-digit', day:'2-digit' }).format(now);
  if (!DRY && state.lastSentDay === today) {
    console.log(`skip: already sent for ${today} (${tz})`);
    return;
  }

  const c = new Client({ connectionString: DB });
  await c.connect();
  const { rows } = await c.query(`
    WITH card_activity AS (
      SELECT
        c.id,
        c.name AS card_name,
        b.name AS board_name,
        l.name AS list_name,
        c.created_at,
        c.updated_at,
        c.list_changed_at,
        COALESCE((
          SELECT string_agg(u.name, ', ' ORDER BY u.name)
          FROM card_membership cm JOIN user_account u ON u.id = cm.user_id
          WHERE cm.card_id = c.id
        ), '') AS members,
        GREATEST(
          COALESCE(c.updated_at, c.created_at),
          COALESCE(c.list_changed_at, c.created_at),
          COALESCE((SELECT MAX(cm.created_at) FROM comment cm WHERE cm.card_id = c.id), c.created_at),
          COALESCE((SELECT MAX(a.created_at) FROM action a WHERE a.card_id = c.id), c.created_at)
        ) AS last_activity_at
      FROM card c
      JOIN board b ON b.id = c.board_id
      JOIN list l ON l.id = c.list_id
      WHERE c.is_closed = false
        AND l.name = ANY($1::text[])
    )
    SELECT
      id::text AS card_id,
      card_name,
      board_name,
      list_name,
      members,
      last_activity_at,
      to_char((last_activity_at AT TIME ZONE 'UTC') AT TIME ZONE $2, 'DD Mon YYYY, HH24:MI') AS last_activity_label,
      EXTRACT(EPOCH FROM (NOW() - last_activity_at)) / 86400.0 AS stale_days
    FROM card_activity
    WHERE last_activity_at < NOW() - ($3::int * INTERVAL '1 day')
    ORDER BY last_activity_at ASC, board_name ASC, list_name ASC, card_name ASC
  `, [lists, tz, staleDays]);
  await c.end();

  const total = rows.length;
  const dayStr = fmtDay(now, tz);
  const subject = `[Planka] Stale Card Reminder - ${dayStr}`;

  const byList = new Map();
  for (const r of rows) {
    const k = r.list_name || 'Unknown list';
    if (!byList.has(k)) byList.set(k, []);
    byList.get(k).push(r);
  }

  const sections = (lists.filter(l => byList.has(l)).concat([...byList.keys()].filter(k => !lists.includes(k))))
    .map(listName => {
      const items = byList.get(listName) || [];
      const cardsHtml = items.length ? items.map(cardBlock).join('\n') : '<div style="color:#64748b;">No stale cards.</div>';
      return `<div style="margin-bottom:24px;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
        <div style="background:#f0fdfa;padding:14px 18px;border-bottom:1px solid #99f6e4;">
          <span style="display:inline-block;background:#0f766e;color:#fff;font-size:12px;padding:4px 10px;border-radius:999px;font-weight:bold;margin-right:8px;">${esc(listName)}</span>
          <span style="font-size:18px;font-weight:bold;color:#134e4a;">${items.length} stale card${items.length===1?'':'s'}</span>
        </div>
        <div style="padding:18px;">${cardsHtml}</div>
      </div>`;
    }).join('\n');

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(15,23,42,.08);">
    <div style="background:linear-gradient(135deg,#0f766e,#0ea5a4);color:#fff;padding:28px 32px;">
      <div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;opacity:.9;">Planka Stale Card Reminder</div>
      <h1 style="margin:8px 0 6px;font-size:28px;line-height:1.2;">Cards Needing Attention</h1>
      <div style="font-size:14px;opacity:.95;">${esc(dayStr)} &nbsp;•&nbsp; ${esc(tz)}</div>
    </div>
    <div style="padding:24px 32px;">
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px;">
        <div style="flex:1;min-width:160px;background:#f0fdfa;border:1px solid #99f6e4;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#0f766e;font-weight:bold;text-transform:uppercase;">Stale Cards</div><div style="font-size:28px;font-weight:bold;color:#134e4a;">${total}</div></div>
        <div style="flex:1;min-width:160px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#1d4ed8;font-weight:bold;text-transform:uppercase;">Stale After</div><div style="font-size:28px;font-weight:bold;color:#1e3a8a;">${staleDays}d</div></div>
        <div style="flex:1;min-width:220px;background:#ecfeff;border:1px solid #a5f3fc;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#0f766e;font-weight:bold;text-transform:uppercase;">Lists Checked</div><div style="font-size:16px;font-weight:bold;color:#134e4a;margin-top:8px;">${esc(lists.join(', '))}</div></div>
      </div>

      ${sections || `<div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;padding:18px;color:#475569;">No stale cards found.</div>`}

      <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;padding:14px 16px;color:#475569;font-size:13px;"><strong style="color:#0f172a;">Note:</strong> Open cards in selected lists only. A card is stale when there is no recent activity (update, move, comment, or action) for ${staleDays} days.</div>
    </div>
  </div>
</body></html>`;

  const text = [
    `Planka Stale Card Reminder - ${dayStr} (${tz})`,
    `Stale after: ${staleDays} days`,
    `Lists: ${lists.join(', ')}`,
    `Stale cards: ${total}`,
    '',
    ...rows.map(it => `[${it.list_name}] ${it.card_name} | ${it.board_name} | ${it.members || 'Unassigned'} | last activity ${it.last_activity_label || it.last_activity_at} | ${Math.floor(Number(it.stale_days||0))} days stale`),
  ].join('\n');

  console.log(subject);
  console.log(`staleDays=${staleDays} total=${total} lists=${lists.join('|')}`);

  if (DRY) {
    console.log('DRY_RUN=1: not sending email');
    return;
  }

  if (total === 0) {
    console.log('No stale cards to send. Skipping email.');
    saveJson(stateFile, { ...state, lastCheckedDay: today, lastResult: 'empty' });
    return;
  }

  await sendMail(subject, html, text);
  saveJson(stateFile, { ...state, lastSentDay: today, lastSentAt: new Date().toISOString(), lastResult: 'sent', lastCount: total, staleDays, lists });
  console.log('sent to', to);
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});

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
function ymdInTz(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year:'numeric', month:'2-digit', day:'2-digit' });
  return dtf.format(date); // YYYY-MM-DD
}
function addDaysYmd(ymd, days) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0,10);
}
function daysBetween(ymdA, ymdB) {
  const a = new Date(ymdA + 'T00:00:00Z');
  const b = new Date(ymdB + 'T00:00:00Z');
  return Math.round((b - a) / 86400000);
}

const env = readEnv('/var/www/planka/.env');
const emailFlags = readEnv('/etc/planka-notify/email-flags.env');
const EMAIL_ENABLED = /^(1|true|yes|on)$/i.test(String(emailFlags.EMAIL_ENABLED_DUE_REMINDER || '').trim());
const baseCfg = readJson('/etc/planka-notify/config.json');
const cfg = readJson('/etc/planka-due-reminders/config.json');
const smtp = baseCfg.smtp || {};
const tz = cfg.tz || baseCfg.tz || 'Asia/Kolkata';
const to = cfg.to || smtp.to;
const from = cfg.from || smtp.from || smtp.user;
const stateFile = cfg.stateFile || '/var/lib/planka-due-reminders/state.json';
const DRY = process.env.DRY_RUN === '1';
const DB = process.env.DATABASE_URL || env.DATABASE_URL;

async function sendMail(subject, html, text) {
  const tr = nodemailer.createTransport({
    host: smtp.host, port: smtp.port || 587, secure: !!smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  await tr.sendMail({ from, to, subject, html, text });
}

function cardBlock(it, color, showDays) {
  const dueLine = `${esc(it.due_label || it.due_day)}${showDays ? ` &nbsp;•&nbsp; <span style="color:#b91c1c;font-weight:bold;">${esc(String(it.days))} day${it.days===1?'':'s'} overdue</span>` : ''}`;
  return `<div style="margin-bottom:14px;padding:12px 14px;background:#ffffff;border-left:4px solid ${color};border-radius:6px;">
    <div style="font-size:15px;font-weight:bold;color:#0f172a;">${esc(it.card_name)}</div>
    <div style="font-size:13px;color:#475569;margin-top:4px;">${esc(it.board_name)} / ${esc(it.list_name)} &nbsp;•&nbsp; ${esc(it.members || 'Unassigned')} &nbsp;•&nbsp; Due: ${dueLine}</div>
  </div>`;
}

function section(title, count, items, opts) {
  const { badgeBg, headBg, headBorder, titleColor, accent } = opts;
  const cardsHtml = items.length
    ? items.map(it => cardBlock(it, accent, !!opts.showDays)).join('\n')
    : `<div style="color:#64748b;">No cards ${esc(title.toLowerCase())}.</div>`;
  return `<div style="margin-bottom:24px;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
      <div style="background:${headBg};padding:14px 18px;border-bottom:1px solid ${headBorder};">
        <span style="display:inline-block;background:${badgeBg};color:#fff;font-size:12px;padding:4px 10px;border-radius:999px;font-weight:bold;margin-right:8px;">${esc(title)}</span>
        <span style="font-size:18px;font-weight:bold;color:${titleColor};">${count} card${count===1?'':'s'}</span>
      </div>
      <div style="padding:18px;">${cardsHtml}</div>
    </div>`;
}

(async () => {
  if (!DB) throw new Error('DATABASE_URL not found');
  if (!EMAIL_ENABLED && !DRY) {
    console.log('skip: email disabled (EMAIL_ENABLED_DUE_REMINDER != 1)');
    return;
  }
  if (!smtp.host || !smtp.user || !smtp.pass) throw new Error('SMTP config missing in /etc/planka-notify/config.json');
  if (!to) throw new Error('Recipient missing (cfg.to)');

  const now = new Date();
  const today = ymdInTz(now, tz);
  const tomorrow = addDaysYmd(today, 1);
  const state = readJson(stateFile);
  const lastSentDay = state.lastSentDay || null;

  if (!DRY && lastSentDay === today) {
    console.log(`skip: already sent for ${today} (${tz})`);
    return;
  }

  const c = new Client({ connectionString: DB });
  await c.connect();
  const { rows } = await c.query(`
    SELECT
      c.id::text AS card_id,
      c.name AS card_name,
      to_char((c.due_date AT TIME ZONE 'UTC') AT TIME ZONE $1, 'YYYY-MM-DD') AS due_day,
      to_char((c.due_date AT TIME ZONE 'UTC') AT TIME ZONE $1, 'DD Mon YYYY') AS due_label,
      b.name AS board_name,
      l.name AS list_name,
      COALESCE((
        SELECT string_agg(u.name, ', ' ORDER BY u.name)
        FROM card_membership cm JOIN user_account u ON u.id = cm.user_id
        WHERE cm.card_id = c.id
      ), '') AS members
    FROM card c
    JOIN board b ON b.id = c.board_id
    JOIN list l ON l.id = c.list_id
    WHERE c.due_date IS NOT NULL
      AND c.is_closed = false
      AND COALESCE(c.is_due_completed, false) = false
      AND COALESCE(lower(l.name), '') NOT IN ('archive')
    ORDER BY c.due_date ASC, b.name ASC, l.name ASC, c.name ASC
  `, [tz]);
  await c.end();

  const overdue = [];
  const dueToday = [];
  const dueTomorrow = [];
  for (const r of rows) {
    const due = r.due_day;
    if (!due) continue;
    if (due < today) overdue.push({ ...r, days: daysBetween(due, today) });
    else if (due === today) dueToday.push(r);
    else if (due === tomorrow) dueTomorrow.push(r);
  }

  const total = overdue.length + dueToday.length + dueTomorrow.length;
  const dayStr = fmtDay(now, tz);
  const subject = `[Planka] Due Reminder - ${dayStr}`;

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(15,23,42,.08);">
    <div style="background:linear-gradient(135deg,#b91c1c,#f59e0b);color:#fff;padding:28px 32px;">
      <div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;opacity:.9;">Planka Due Reminders</div>
      <h1 style="margin:8px 0 6px;font-size:28px;line-height:1.2;">Due Date Reminder</h1>
      <div style="font-size:14px;opacity:.95;">${esc(dayStr)} &nbsp;•&nbsp; ${esc(tz)}</div>
    </div>
    <div style="padding:24px 32px;">
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px;">
        <div style="flex:1;min-width:140px;background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#b91c1c;font-weight:bold;text-transform:uppercase;">Overdue</div><div style="font-size:28px;font-weight:bold;color:#7f1d1d;">${overdue.length}</div></div>
        <div style="flex:1;min-width:140px;background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#c2410c;font-weight:bold;text-transform:uppercase;">Due Today</div><div style="font-size:28px;font-weight:bold;color:#7c2d12;">${dueToday.length}</div></div>
        <div style="flex:1;min-width:140px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#1d4ed8;font-weight:bold;text-transform:uppercase;">Due Tomorrow</div><div style="font-size:28px;font-weight:bold;color:#1e3a8a;">${dueTomorrow.length}</div></div>
      </div>

      ${section('Overdue', overdue.length, overdue, { badgeBg:'#dc2626', headBg:'#fef2f2', headBorder:'#fecaca', titleColor:'#7f1d1d', accent:'#dc2626', showDays:true })}
      ${section('Due Today', dueToday.length, dueToday, { badgeBg:'#ea580c', headBg:'#fff7ed', headBorder:'#fed7aa', titleColor:'#7c2d12', accent:'#f59e0b', showDays:false })}
      ${section('Due Tomorrow', dueTomorrow.length, dueTomorrow, { badgeBg:'#2563eb', headBg:'#eff6ff', headBorder:'#bfdbfe', titleColor:'#1e3a8a', accent:'#3b82f6', showDays:false })}

      <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;padding:14px 16px;color:#475569;font-size:13px;"><strong style="color:#0f172a;">Note:</strong> Open cards only. Closed, completed-due, and Archive cards are excluded.</div>
    </div>
  </div>
</body></html>`;

  const text = [
    `Planka Due Reminders - ${dayStr} (${tz})`,
    `Overdue: ${overdue.length}, Due today: ${dueToday.length}, Due tomorrow: ${dueTomorrow.length}`,
    '',
    ...overdue.map(it => `[OVERDUE ${it.days}d] ${it.card_name} | ${it.board_name} / ${it.list_name} | ${it.members || 'Unassigned'} | due ${it.due_day}`),
    ...dueToday.map(it => `[TODAY] ${it.card_name} | ${it.board_name} / ${it.list_name} | ${it.members || 'Unassigned'} | due ${it.due_day}`),
    ...dueTomorrow.map(it => `[TOMORROW] ${it.card_name} | ${it.board_name} / ${it.list_name} | ${it.members || 'Unassigned'} | due ${it.due_day}`),
  ].join('\n');

  console.log(subject);
  console.log(`counts overdue=${overdue.length} today=${dueToday.length} tomorrow=${dueTomorrow.length} total=${total}`);

  if (DRY) {
    console.log('DRY_RUN=1: not sending email');
    return;
  }

  if (total === 0) {
    console.log('No due reminders to send. Skipping email.');
    saveJson(stateFile, { ...state, lastCheckedDay: today, lastResult: 'empty' });
    return;
  }

  await sendMail(subject, html, text);
  saveJson(stateFile, { ...state, lastSentDay: today, lastSentAt: new Date().toISOString(), lastResult: 'sent', lastCounts: { overdue: overdue.length, dueToday: dueToday.length, dueTomorrow: dueTomorrow.length } });
  console.log('sent to', to);
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});

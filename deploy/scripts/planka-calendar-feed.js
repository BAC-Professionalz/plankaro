#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { Client } = require('/var/www/planka/node_modules/pg');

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
function saveText(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function icsEscape(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}
function ymd(date) {
  const d = new Date(date);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth()+1).padStart(2,'0');
  const day = String(d.getUTCDate()).padStart(2,'0');
  return `${y}${m}${day}`;
}
function ymdPlusOne(date) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate()+1);
  return ymd(d);
}
function stamp() {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth()+1).padStart(2,'0');
  const day = String(d.getUTCDate()).padStart(2,'0');
  const hh = String(d.getUTCHours()).padStart(2,'0');
  const mm = String(d.getUTCMinutes()).padStart(2,'0');
  const ss = String(d.getUTCSeconds()).padStart(2,'0');
  return `${y}${m}${day}T${hh}${mm}${ss}Z`;
}

const env = readEnv('/var/www/planka/.env');
const cfg = readJson('/etc/planka-calendar-feed/config.json');
const DB = process.env.DATABASE_URL || env.DATABASE_URL;
const boardName = cfg.boardName || 'PC-Tasks';
const outputFile = cfg.outputFile || '/var/www/planka/public/insights/planka-due-dates.ics';
const calName = cfg.calendarName || `Planka Due Dates (${boardName})`;
const tzid = cfg.tz || 'Asia/Kolkata';

(async () => {
  if (!DB) throw new Error('DATABASE_URL not found');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const { rows } = await c.query(`
    SELECT
      c.id::text AS card_id,
      c.name AS card_name,
      c.description AS description,
      c.due_date,
      c.updated_at,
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
      AND ($1 = '' OR b.name = $1)
    ORDER BY c.due_date ASC, c.name ASC
  `, [boardName]);
  await c.end();

  const now = stamp();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Planka//Due Dates Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEscape(calName)}`,
    `X-WR-TIMEZONE:${icsEscape(tzid)}`,
  ];

  for (const r of rows) {
    const uid = `planka-card-${r.card_id}@planka.local`;
    const summary = r.card_name || 'Planka card';
    const desc = [
      `Board: ${r.board_name || ''}`,
      `List: ${r.list_name || ''}`,
      `Members: ${r.members || 'Unassigned'}`,
      r.description ? '' : null,
      r.description ? String(r.description) : null,
    ].filter(v => v !== null).join('\n');
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${icsEscape(uid)}`);
    lines.push(`DTSTAMP:${now}`);
    lines.push(`DTSTART;VALUE=DATE:${ymd(r.due_date)}`);
    lines.push(`DTEND;VALUE=DATE:${ymdPlusOne(r.due_date)}`);
    lines.push(`SUMMARY:${icsEscape(summary)}`);
    lines.push(`DESCRIPTION:${icsEscape(desc)}`);
    lines.push(`LOCATION:${icsEscape((r.board_name || '') + ' / ' + (r.list_name || ''))}`);
    if (r.updated_at) lines.push(`LAST-MODIFIED:${stamp(new Date(r.updated_at))}`.replace(stamp(new Date(r.updated_at)), stamp()));
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');

  // Fix LAST-MODIFIED properly
  const fixed = [];
  for (let i=0;i<lines.length;i++) {
    fixed.push(lines[i]);
  }
  // Rebuild properly
  const out = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Planka//Due Dates Feed//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEscape(calName)}`,
    `X-WR-TIMEZONE:${icsEscape(tzid)}`,
  ];
  for (const r of rows) {
    const uid = `planka-card-${r.card_id}@planka.local`;
    const desc = [
      `Board: ${r.board_name || ''}`,
      `List: ${r.list_name || ''}`,
      `Members: ${r.members || 'Unassigned'}`,
      r.description ? '' : null,
      r.description ? String(r.description) : null,
    ].filter(v => v !== null).join('\n');
    out.push('BEGIN:VEVENT');
    out.push(`UID:${icsEscape(uid)}`);
    out.push(`DTSTAMP:${now}`);
    out.push(`DTSTART;VALUE=DATE:${ymd(r.due_date)}`);
    out.push(`DTEND;VALUE=DATE:${ymdPlusOne(r.due_date)}`);
    out.push(`SUMMARY:${icsEscape(r.card_name || 'Planka card')}`);
    out.push(`DESCRIPTION:${icsEscape(desc)}`);
    out.push(`LOCATION:${icsEscape((r.board_name || '') + ' / ' + (r.list_name || ''))}`);
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR');

  saveText(outputFile, out.join('\r\n') + '\r\n');
  console.log(`ok cards=${rows.length} board=${boardName || '(all)'} output=${outputFile}`);
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});

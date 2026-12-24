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
function databaseUrlFromInsightsConfig() {
  const cfg = readJson('/etc/planka-insights/config.json');
  const d = cfg.database || {};
  if (!d.host || !d.database || !d.user || !d.password) return null;
  const port = d.port || 5432;
  return `postgresql://${encodeURIComponent(d.user)}:${encodeURIComponent(d.password)}@${d.host}:${port}/${encodeURIComponent(d.database)}`;
}
function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function toCsv(columns, rows) {
  const head = columns.map(c => csvEscape(c.label)).join(',');
  const body = rows.map(r => columns.map(c => csvEscape(r[c.key])).join(',')).join('\n');
  return head + '\n' + body + (body ? '\n' : '');
}
function usage() {
  console.error('Usage: planka-report.js <cards-by-list|overdue|workload|aging> [--board "Board Name"] [--format csv|pdf] [--out file]');
  process.exit(2);
}

/* ---------- minimal PDF writer (no external libs) ---------- */
function pdfEscape(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
}
function pdfTextWidth(text, size) {
  // Helvetica rough width: 0.52 * size per char (good enough for layout)
  return String(text ?? '').length * size * 0.52;
}
function truncateToWidth(text, maxWidth, size) {
  const s = String(text ?? '');
  if (pdfTextWidth(s, size) <= maxWidth) return s;
  const maxChars = Math.max(1, Math.floor(maxWidth / (size * 0.52)) - 3);
  return s.slice(0, maxChars) + '...';
}
function buildPdf({ title, subtitle, columns, rows, generatedAt }) {
  const pageW = 842, pageH = 595; // A4 landscape
  const margin = 28;
  const tableW = pageW - margin * 2;
  const rowH = 16;
  const headH = 18;
  const fontSize = 8.0;
  const headFontSize = 9;
  const footerH = 22;
  const topAreaH = 62;
  const usableH = pageH - margin * 2 - topAreaH - footerH;
  const rowsPerPage = Math.max(1, Math.floor((usableH - headH) / rowH));

  // column widths proportional to content, clamped
  const weights = columns.map(c => {
    const maxLen = Math.max(String(c.label).length, ...rows.map(r => String(r[c.key] ?? '').length), 4);
    return Math.min(42, Math.max(8, maxLen));
  });
  const totalW = weights.reduce((a, b) => a + b, 0);
  const widths = weights.map(w => (w / totalW) * tableW);

  const pages = [];
  for (let start = 0; start < Math.max(rows.length, 1); start += rowsPerPage) {
    pages.push(rows.slice(start, start + rowsPerPage));
  }

  const contentStreams = pages.map((pageRows, pageIndex) => {
    const ops = [];
    // header bar
    ops.push('q 0.043 0.463 0.443 rg ' + margin + ' ' + (pageH - margin - 26) + ' ' + tableW + ' 26 re f Q');
    ops.push('BT /F2 14 Tf 1 1 1 rg ' + (margin + 10) + ' ' + (pageH - margin - 17) + ' Td (' + pdfEscape(title) + ') Tj ET');
    ops.push('BT /F1 8 Tf 0.25 0.27 0.31 rg ' + margin + ' ' + (pageH - margin - 40) + ' Td (' + pdfEscape(subtitle) + ') Tj ET');
    ops.push('BT /F1 7.5 Tf 0.35 0.37 0.41 rg ' + (pageW - margin - 210) + ' ' + (pageH - margin - 40) + ' Td (' + pdfEscape('Generated: ' + generatedAt) + ') Tj ET');

    // table header
    let y = pageH - margin - topAreaH;
    ops.push('q 0.94 0.96 0.98 rg ' + margin + ' ' + (y - headH) + ' ' + tableW + ' ' + headH + ' re f Q');
    let x = margin;
    for (let ci = 0; ci < columns.length; ci++) {
      const label = truncateToWidth(columns[ci].label, widths[ci] - 6, headFontSize);
      ops.push('BT /F2 ' + headFontSize + ' Tf 0.09 0.12 0.18 rg ' + (x + 3) + ' ' + (y - 12) + ' Td (' + pdfEscape(label) + ') Tj ET');
      x += widths[ci];
    }
    // header underline
    ops.push('q 0.75 0.78 0.82 RG 0.6 w ' + margin + ' ' + (y - headH) + ' m ' + (margin + tableW) + ' ' + (y - headH) + ' l S Q');

    y -= headH;
    for (let ri = 0; ri < pageRows.length; ri++) {
      const r = pageRows[ri];
      if (ri % 2 === 0) ops.push('q 0.97 0.98 0.99 rg ' + margin + ' ' + (y - rowH) + ' ' + tableW + ' ' + rowH + ' re f Q');
      let cx = margin;
      for (let ci = 0; ci < columns.length; ci++) {
        const val = truncateToWidth(r[columns[ci].key], widths[ci] - 6, fontSize);
        ops.push('BT /F1 ' + fontSize + ' Tf 0.14 0.17 0.22 rg ' + (cx + 3) + ' ' + (y - 11) + ' Td (' + pdfEscape(val) + ') Tj ET');
        cx += widths[ci];
      }
      // row line
      ops.push('q 0.89 0.91 0.93 RG 0.4 w ' + margin + ' ' + (y - rowH) + ' m ' + (margin + tableW) + ' ' + (y - rowH) + ' l S Q');
      y -= rowH;
    }

    // footer
    ops.push('BT /F1 7.5 Tf 0.45 0.47 0.51 rg ' + margin + ' ' + (margin + 6) + ' Td (' + pdfEscape('Planka Report - ' + title) + ') Tj ET');
    ops.push('BT /F1 7.5 Tf 0.45 0.47 0.51 rg ' + (pageW - margin - 60) + ' ' + (margin + 6) + ' Td (' + pdfEscape('Page ' + (pageIndex + 1) + ' of ' + pages.length) + ') Tj ET');
    return ops.join('\n');
  });

  // Build PDF objects
  const objects = [];
  const addObj = (s) => { objects.push(s); return objects.length; };
  const fontRegular = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBold = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const pagesObjIndex = addObj(''); // placeholder
  const pageObjIndexes = [];
  const contentObjIndexes = [];
  for (const stream of contentStreams) {
    const idx = addObj('<< /Length ' + Buffer.byteLength(stream, 'binary') + ' >>\nstream\n' + stream + '\nendstream');
    contentObjIndexes.push(idx);
  }
  for (let i = 0; i < contentStreams.length; i++) {
    const idx = addObj('<< /Type /Page /Parent ' + pagesObjIndex + ' 0 R /MediaBox [0 0 ' + pageW + ' ' + pageH + '] /Resources << /Font << /F1 ' + fontRegular + ' 0 R /F2 ' + fontBold + ' 0 R >> >> /Contents ' + contentObjIndexes[i] + ' 0 R >>');
    pageObjIndexes.push(idx);
  }
  objects[pagesObjIndex - 1] = '<< /Type /Pages /Kids [' + pageObjIndexes.map(i => i + ' 0 R').join(' ') + '] /Count ' + pageObjIndexes.length + ' >>';
  const catalogIndex = addObj('<< /Type /Catalog /Pages ' + pagesObjIndex + ' 0 R >>');

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'binary'));
    pdf += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const xrefStart = Buffer.byteLength(pdf, 'binary');
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n';
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' + catalogIndex + ' 0 R >>\nstartxref\n' + xrefStart + '\n%%EOF\n';
  return Buffer.from(pdf, 'binary');
}

const args = process.argv.slice(2);
const report = args[0];
if (!report || report.startsWith('-')) usage();
let board = '';
let out = '';
let format = '';
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--board') { board = args[++i] || ''; continue; }
  if (args[i] === '--out') { out = args[++i] || ''; continue; }
  if (args[i] === '--format') { format = (args[++i] || '').toLowerCase(); continue; }
  usage();
}
if (!format) format = /\.pdf$/i.test(out) ? 'pdf' : 'csv';
if (!['csv', 'pdf'].includes(format)) usage();

const env = readEnv('/var/www/planka/.env');
const DB = process.env.DATABASE_URL || env.DATABASE_URL || databaseUrlFromInsightsConfig();
const tz = 'Asia/Kolkata';

const REPORTS = {
  'cards-by-list': {
    title: 'Cards by List',
    sql: `
      SELECT b.name AS board_name, l.name AS list_name, COUNT(c.id)::int AS card_count
      FROM list l
      JOIN board b ON b.id = l.board_id
      LEFT JOIN card c ON c.list_id = l.id AND c.is_closed = false
      WHERE ($1 = '' OR b.name = $1)
      GROUP BY b.name, l.position, l.name
      ORDER BY b.name ASC, l.position ASC, l.name ASC
    `,
    columns: [
      { key: 'board_name', label: 'Board' },
      { key: 'list_name', label: 'List' },
      { key: 'card_count', label: 'Open card count' },
    ],
  },
  'overdue': {
    title: 'Overdue Cards',
    sql: `
      SELECT
        c.name AS card_name,
        b.name AS board_name,
        l.name AS list_name,
        to_char((c.due_date AT TIME ZONE 'UTC') AT TIME ZONE $2, 'YYYY-MM-DD') AS due_date,
        GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - c.due_date)) / 86400))::int AS days_overdue,
        COALESCE((SELECT string_agg(u.name, ', ' ORDER BY u.name)
          FROM card_membership cm JOIN user_account u ON u.id = cm.user_id WHERE cm.card_id = c.id), '') AS assignees
      FROM card c
      JOIN board b ON b.id = c.board_id
      JOIN list l ON l.id = c.list_id
      WHERE c.is_closed = false
        AND c.due_date IS NOT NULL
        AND COALESCE(c.is_due_completed, false) = false
        AND c.due_date < NOW()
        AND COALESCE(lower(l.name), '') NOT IN ('done', 'daily completed tasks', 'archive')
        AND ($1 = '' OR b.name = $1)
      ORDER BY c.due_date ASC, b.name ASC, l.name ASC, c.name ASC
    `,
    columns: [
      { key: 'card_name', label: 'Card' },
      { key: 'board_name', label: 'Board' },
      { key: 'list_name', label: 'List' },
      { key: 'due_date', label: 'Due date' },
      { key: 'days_overdue', label: 'Days overdue' },
      { key: 'assignees', label: 'Assignees' },
    ],
  },
  'workload': {
    title: 'Workload by User',
    sql: `
      WITH open_cards AS (
        SELECT c.id, c.board_id, c.list_id
        FROM card c
        JOIN list l ON l.id = c.list_id
        WHERE c.is_closed = false
          AND COALESCE(lower(l.name), '') NOT IN ('archive')
      )
      SELECT
        u.name AS user_name,
        COUNT(DISTINCT oc.id)::int AS total_assigned,
        COUNT(DISTINCT oc.id) FILTER (WHERE lower(l.name) = 'to do')::int AS todo_count,
        COUNT(DISTINCT oc.id) FILTER (WHERE lower(l.name) = 'doing')::int AS doing_count,
        COUNT(DISTINCT oc.id) FILTER (WHERE lower(l.name) = 'on hold tasks')::int AS on_hold_count,
        COUNT(DISTINCT oc.id) FILTER (WHERE c.due_date IS NOT NULL AND c.due_date < NOW() AND COALESCE(c.is_due_completed,false)=false AND COALESCE(lower(l.name),'') NOT IN ('done','daily completed tasks','archive'))::int AS overdue_count
      FROM user_account u
      JOIN card_membership cm ON cm.user_id = u.id
      JOIN open_cards oc ON oc.id = cm.card_id
      JOIN card c ON c.id = oc.id
      JOIN board b ON b.id = c.board_id
      JOIN list l ON l.id = c.list_id
      WHERE ($1 = '' OR b.name = $1)
      GROUP BY u.name
      ORDER BY total_assigned DESC, u.name ASC
    `,
    columns: [
      { key: 'user_name', label: 'User' },
      { key: 'total_assigned', label: 'Total assigned (open)' },
      { key: 'todo_count', label: 'To Do' },
      { key: 'doing_count', label: 'Doing' },
      { key: 'on_hold_count', label: 'On Hold tasks' },
      { key: 'overdue_count', label: 'Overdue' },
    ],
  },
  'aging': {
    title: 'Aging Report (To Do / Doing)',
    sql: `
      WITH card_activity AS (
        SELECT
          c.id,
          c.name AS card_name,
          b.name AS board_name,
          l.name AS list_name,
          COALESCE((SELECT string_agg(u.name, ', ' ORDER BY u.name)
            FROM card_membership cm JOIN user_account u ON u.id = cm.user_id WHERE cm.card_id = c.id), '') AS assignees,
          GREATEST(
            COALESCE(c.list_changed_at, c.created_at),
            COALESCE(c.updated_at, c.created_at),
            COALESCE((SELECT MAX(cm2.created_at) FROM comment cm2 WHERE cm2.card_id = c.id), c.created_at),
            COALESCE((SELECT MAX(a.created_at) FROM action a WHERE a.card_id = c.id), c.created_at)
          ) AS last_activity_at
        FROM card c
        JOIN board b ON b.id = c.board_id
        JOIN list l ON l.id = c.list_id
        WHERE c.is_closed = false
          AND lower(l.name) IN ('to do', 'doing')
          AND ($1 = '' OR b.name = $1)
      )
      SELECT
        card_name,
        board_name,
        list_name,
        assignees,
        to_char((last_activity_at AT TIME ZONE 'UTC') AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS last_activity,
        FLOOR(EXTRACT(EPOCH FROM (NOW() - last_activity_at)) / 86400)::int AS age_days
      FROM card_activity
      ORDER BY age_days DESC, board_name ASC, list_name ASC, card_name ASC
    `,
    columns: [
      { key: 'card_name', label: 'Card' },
      { key: 'board_name', label: 'Board' },
      { key: 'list_name', label: 'List' },
      { key: 'assignees', label: 'Assignees' },
      { key: 'last_activity', label: 'Last activity (IST)' },
      { key: 'age_days', label: 'Age (days)' },
    ],
  },
};

(async () => {
  const def = REPORTS[report];
  if (!def) usage();
  if (!DB) throw new Error('DATABASE_URL not found');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const params = def.sql.includes('$2') ? [board, tz] : [board];
  const { rows } = await c.query(def.sql, params);
  await c.end();

  const generatedAt = new Date().toLocaleString('en-IN', { timeZone: tz });
  const boardLabel = board ? board : 'All boards';

  if (format === 'csv') {
    const csv = toCsv(def.columns, rows);
    if (out) {
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, csv);
      console.log(`ok report=${report} format=csv rows=${rows.length} out=${out}`);
    } else {
      process.stdout.write(csv);
    }
    return;
  }

  const pdf = buildPdf({
    title: def.title,
    subtitle: 'Board: ' + boardLabel + '  |  Rows: ' + rows.length,
    columns: def.columns,
    rows,
    generatedAt,
  });
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, pdf);
    console.log(`ok report=${report} format=pdf rows=${rows.length} out=${out}`);
  } else {
    process.stdout.write(pdf);
  }
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});

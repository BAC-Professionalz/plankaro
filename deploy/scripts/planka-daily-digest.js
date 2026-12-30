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
function saveState(file, s) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(s, null, 2)); }
function esc(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtDate(d, tz) { try { return new Date(d).toLocaleString('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }); } catch { return new Date(d).toISOString(); } }
function fmtTime(d, tz) { try { return new Date(d).toLocaleTimeString('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }); } catch { return ''; } }
function fmtDay(d, tz) { try { return new Date(d).toLocaleDateString('en-IN', { timeZone: tz, weekday:'long', day:'2-digit', month:'short', year:'numeric' }); } catch { return ''; } }

const env = readEnv('/var/www/planka/.env');
const emailFlags = readEnv('/etc/planka-notify/email-flags.env');
const EMAIL_ENABLED = /^(1|true|yes|on)$/i.test(String(emailFlags.EMAIL_ENABLED_DAILY_DIGEST || '').trim());
const cfgPath = '/etc/planka-notify/config.json';
const cfg = readJson(cfgPath);
const smtp = cfg.smtp || {};
const CFG = {
  db: process.env.DATABASE_URL || env.DATABASE_URL,
  stateFile: process.env.STATE_FILE || '/var/lib/planka-notify/state.json',
  tz: cfg.tz || 'Asia/Kolkata',
  from: smtp.from || smtp.user,
  to: smtp.to || smtp.user,
};
const DRY = process.env.DRY_RUN === '1';
const DIGEST_DUE_TIME = process.env.DIGEST_DUE_TIME || '18:15'; // IST HH:MM

function tzOffsetMs(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  // Timezone offsets are whole minutes; round to avoid sub-second drift
  return Math.round((asUTC - date.getTime()) / 60000) * 60000;
}

// Most recent scheduled digest instant (today's due time, or yesterday's if not reached yet)
function digestDueAt(nowMs, tz, hhmm) {
  const [hh, mm] = hhmm.split(':').map(Number);
  const off = tzOffsetMs(new Date(nowMs), tz);
  const local = new Date(nowMs + off);
  let due = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hh, mm) - off;
  if (due > nowMs) due -= 24 * 60 * 60 * 1000;
  return due;
}

async function sendMail(subject, html, text) {
  const tr = nodemailer.createTransport({
    host: smtp.host, port: smtp.port || 587, secure: !!smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  const maxAttempts = 3;
  let lastErr;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await tr.sendMail({ from: CFG.from, to: CFG.to, subject, html, text });
      return;
    } catch (e) {
      lastErr = e;
      console.error(`send attempt ${i} failed:`, e && e.message || e);
      if (i < maxAttempts) await new Promise(r => setTimeout(r, 60000 * i));
    }
  }
  throw lastErr;
}

function actionText(a) {
  const d = a.data || {};
  const card = d.card?.name || a.card_name || 'Card';
  switch (a.type) {
    case 'createCard': return `Created card <strong>${esc(card)}</strong>${d.list?.name ? ` in <strong>${esc(d.list.name)}</strong>` : ''}.`;
    case 'moveCard': return `Moved card <strong>${esc(card)}</strong> from <strong>${esc(d.fromList?.name || '?')}</strong> → <strong>${esc(d.toList?.name || '?')}</strong>.`;
    case 'addMemberToCard': return `Added <strong>${esc(d.user?.name || 'member')}</strong> to <strong>${esc(card)}</strong>.`;
    case 'removeMemberFromCard': return `Removed <strong>${esc(d.user?.name || 'member')}</strong> from <strong>${esc(card)}</strong>.`;
    case 'deleteCard': return `Deleted card <strong>${esc(card)}</strong>.`;
    case 'completeTask': return `Completed task <strong>${esc(d.task?.name || 'task')}</strong> on <strong>${esc(card)}</strong>.`;
    case 'uncompleteTask': return `Reopened task <strong>${esc(d.task?.name || 'task')}</strong> on <strong>${esc(card)}</strong>.`;
    case 'commentCard': return `Commented on <strong>${esc(card)}</strong>.`;
    default: return `${esc(a.type)} on <strong>${esc(card)}</strong>.`;
  }
}

(async () => {
  if (!CFG.db) throw new Error('DATABASE_URL not found');
  if (!EMAIL_ENABLED && !DRY) {
    console.log('skip: email disabled (EMAIL_ENABLED_DAILY_DIGEST != 1)');
    return;
  }
  if (!smtp.host || !smtp.user || !smtp.pass) throw new Error('SMTP config missing');
  const state = readJson(CFG.stateFile);
  const now = Date.now();
  if (!state.digestLastSentAt) {
    // Start from per-comment watcher lastTs to avoid re-sending already notified comments; fallback 24h
    state.digestLastSentAt = Number(state.lastTs || (now - 24*60*60*1000));
    state.mode = 'daily-digest';
    saveState(CFG.stateFile, state);
    console.log('baseline initialized from lastTs:', new Date(state.digestLastSentAt).toISOString());
  }
  if (!DRY) {
    const due = digestDueAt(now, CFG.tz, DIGEST_DUE_TIME);
    const last = Number(state.digestLastSentAt || 0);
    if (last >= due) {
      console.log(`skip: already sent for the ${DIGEST_DUE_TIME} ${CFG.tz} cycle`);
      return;
    }
  }
  const since = new Date(Number(state.digestLastSentAt) - 2000);
  const c = new Client({ connectionString: CFG.db });
  await c.connect();

  const { rows: comments } = await c.query(`
    SELECT cm.id, cm.card_id, cm.user_id, cm.text, cm.created_at, cm.updated_at,
           u.name AS user_name, u.username, u.email AS user_email,
           card.name AS card_name, card.board_id, card.list_id,
           b.name AS board_name, p.name AS project_name, l.name AS list_name
    FROM comment cm
    LEFT JOIN user_account u ON u.id = cm.user_id
    LEFT JOIN card ON card.id = cm.card_id
    LEFT JOIN board b ON b.id = card.board_id
    LEFT JOIN project p ON p.id = b.project_id
    LEFT JOIN list l ON l.id = card.list_id
    WHERE cm.created_at > $1 OR cm.updated_at > $1
    ORDER BY COALESCE(cm.updated_at, cm.created_at) ASC
  `, [since]);

  const { rows: actions } = await c.query(`
    SELECT a.id, a.type, a.data, a.card_id, a.user_id, a.created_at,
           u.name AS user_name, u.username, u.email AS user_email,
           card.name AS card_name, card.board_id, card.list_id,
           b.name AS board_name, p.name AS project_name, l.name AS list_name
    FROM action a
    LEFT JOIN user_account u ON u.id = a.user_id
    LEFT JOIN card ON card.id = a.card_id
    LEFT JOIN board b ON b.id = COALESCE(a.board_id, card.board_id)
    LEFT JOIN project p ON p.id = b.project_id
    LEFT JOIN list l ON l.id = card.list_id
    WHERE a.created_at > $1
      AND a.type <> 'commentCard'
    ORDER BY a.created_at ASC
  `, [since]);

  if (comments.length === 0 && actions.length === 0) {
    if (!DRY) { state.digestLastSentAt = now; state.mode = 'daily-digest'; saveState(CFG.stateFile, state); }
    console.log(`ok 0 updates${DRY ? ' (dry-run, state not advanced)' : '; window advanced'}`);
    await c.end();
    return;
  }

  const touchedCardIds = [...new Set([...comments.map(c=>String(c.card_id||'')), ...actions.map(a=>String(a.card_id||''))].filter(Boolean))];

  const byUser = new Map();
  function getBucket(key, name, email, isUnassigned) {
    const id = key || 'unassigned';
    if (!byUser.has(id)) byUser.set(id, { id, name: name || 'Unknown user', email: email || '', isUnassigned: !!isUnassigned, items: [] });
    return byUser.get(id);
  }

  // Grouping rule: show updates under card assignee(s), not creator/actor.
  // If multiple assignees, duplicate the item under each assignee.
  // If no assignee, show under "Unassigned".
  const assigneesByCardId = new Map();
  if (touchedCardIds.length > 0) {
    const { rows: memberRows } = await c.query(`
      SELECT cm.card_id::text AS card_id,
             u.id::text AS user_id,
             u.name AS user_name,
             u.username,
             u.email AS user_email
      FROM card_membership cm
      JOIN user_account u ON u.id = cm.user_id
      WHERE cm.card_id = ANY($1::bigint[])
      ORDER BY u.name NULLS LAST, u.username NULLS LAST
    `, [touchedCardIds]);
    for (const m of memberRows) {
      const cid = String(m.card_id);
      if (!assigneesByCardId.has(cid)) assigneesByCardId.set(cid, []);
      assigneesByCardId.get(cid).push({
        id: String(m.user_id),
        name: m.user_name || m.username || m.user_email || 'Unknown user',
        email: m.user_email || '',
      });
    }
  }
  function bucketsForCard(cardId) {
    const assignees = assigneesByCardId.get(String(cardId || '')) || [];
    if (assignees.length === 0) return [getBucket('unassigned', 'Unassigned', '', true)];
    return assignees.map(a => getBucket(a.id, a.name, a.email, false));
  }
  function actorName(row) {
    return row.user_name || row.username || row.user_email || 'Unknown user';
  }

  for (const cm of comments) {
    const ts = new Date(cm.updated_at || cm.created_at).getTime();
    const isEdit = cm.updated_at && new Date(cm.updated_at).getTime() > new Date(cm.created_at).getTime() + 1000;
    const actor = actorName(cm);
    const item = {
      kind: 'comment', ts, cardId: cm.card_id, cardName: cm.card_name || 'Unknown card',
      project: cm.project_name || 'No project', board: cm.board_name || 'Unknown board',
      html: `<div style="margin:0 0 8px 0;padding:10px 12px;background:#f8fafc;border-left:4px solid #0ea5e9;border-radius:6px;">
        <div style="font-size:12px;color:#0369a1;font-weight:bold;">${isEdit ? 'COMMENT UPDATED' : 'COMMENT'} by ${esc(actor)} • ${esc(fmtTime(ts, CFG.tz))}</div>
        <div style="font-size:14px;margin-top:4px;">${esc((cm.text||'').trim()).replace(/\n/g,'<br>')}</div></div>`
    };
    for (const b of bucketsForCard(cm.card_id)) b.items.push(item);
  }
  for (const a of actions) {
    const ts = new Date(a.created_at).getTime();
    const actor = actorName(a);
    const item = {
      kind: 'activity', ts, cardId: a.card_id, cardName: a.card_name || (a.data?.card?.name) || 'Card',
      project: a.project_name || 'No project', board: a.board_name || 'Unknown board',
      html: `<div style="margin:0 0 8px 0;padding:10px 12px;background:#fff7ed;border-left:4px solid #f59e0b;border-radius:6px;">
        <div style="font-size:12px;color:#b45309;font-weight:bold;">ACTIVITY by ${esc(actor)} • ${esc(fmtTime(ts, CFG.tz))}</div>
        <div style="font-size:14px;margin-top:4px;">${actionText(a)}</div></div>`
    };
    for (const b of bucketsForCard(a.card_id)) b.items.push(item);
  }

  const users = Array.from(byUser.values()).map(u => ({ ...u, items: u.items.sort((a,b)=>a.ts-b.ts) }));
  users.sort((a,b)=> (a.isUnassigned === b.isUnassigned ? a.name.localeCompare(b.name) : (a.isUnassigned ? 1 : -1)));
  const totalComments = comments.length;
  const totalActivities = actions.length;
  const assignedUsers = users.filter(u => !u.isUnassigned).length;
  const tasksTouched = touchedCardIds.length;

  // Status rule: Completed ONLY when card has "Completed" label (case-insensitive).
  // Otherwise show current list name as "Not completed".
  const cardStatusById = new Map();
  if (touchedCardIds.length > 0) {
    const { rows: labelRows } = await c.query(`
      SELECT cl.card_id::text AS card_id, lb.name AS label_name
      FROM card_label cl
      JOIN label lb ON lb.id = cl.label_id
      WHERE cl.card_id = ANY($1::bigint[])
    `, [touchedCardIds]);
    const completedById = new Set();
    for (const r of labelRows) {
      if (String(r.label_name || '').trim().toLowerCase() === 'completed') completedById.add(String(r.card_id));
    }
    const { rows: listRows } = await c.query(`
      SELECT card.id::text AS card_id, l.name AS list_name
      FROM card
      LEFT JOIN list l ON l.id = card.list_id
      WHERE card.id = ANY($1::bigint[])
    `, [touchedCardIds]);
    const listById = new Map(listRows.map(r => [String(r.card_id), r.list_name || 'Unknown list']));
    for (const id of touchedCardIds) {
      const isCompleted = completedById.has(String(id));
      const listName = listById.get(String(id)) || 'Unknown list';
      cardStatusById.set(String(id), {
        isCompleted,
        listName,
        label: isCompleted ? 'Completed' : `${listName} (Not completed)`,
      });
    }
  }

  const sinceStr = fmtDate(since, CFG.tz);
  const nowStr = fmtDate(now, CFG.tz);
  const dayStr = fmtDay(now, CFG.tz);

  const userBlocks = users.map((u, idx) => {
    const color = idx % 2 === 0 ? '#2563eb' : '#7c3aed';
    const byCard = new Map();
    for (const it of u.items) {
      const key = `${it.project}|||${it.board}|||${it.cardName}`;
      if (!byCard.has(key)) byCard.set(key, { ...it, items: [] });
      byCard.get(key).items.push(it);
    }
    const cardsHtml = Array.from(byCard.values()).map(g => {
      const st = cardStatusById.get(String(g.cardId || ''));
      const statusHtml = st
        ? (st.isCompleted
          ? `<span style="display:inline-block;margin-left:10px;background:#ecfdf5;color:#166534;border:1px solid #86efac;font-size:12px;padding:3px 10px;border-radius:999px;font-weight:bold;">✅ Status: Completed</span>`
          : `<span style="display:inline-block;margin-left:10px;background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;font-size:12px;padding:3px 10px;border-radius:999px;font-weight:bold;">⏳ Status: ${esc(st.label)}</span>`)
        : '';
      return `
      <div style="margin-bottom:16px;">
        <div style="font-size:14px;color:#475569;margin-bottom:8px;"><strong style="color:#0f172a;">${esc(g.project)} / ${esc(g.board)}</strong> &nbsp;›&nbsp; <span style="color:#2563eb;font-weight:bold;">${esc(g.cardName)}</span>${statusHtml}</div>
        ${g.items.map(i=>i.html).join('\n')}
      </div>`;
    }).join('');
    return `<div style="margin-bottom:24px;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
      <div style="background:#f8fafc;padding:14px 18px;border-bottom:1px solid #e5e7eb;">
        <span style="display:inline-block;background:${u.isUnassigned ? '#64748b' : color};color:#fff;font-size:12px;padding:4px 10px;border-radius:999px;font-weight:bold;margin-right:8px;">${u.isUnassigned ? 'Unassigned' : 'Assigned User'}</span>
        <span style="font-size:18px;font-weight:bold;color:#0f172a;">${esc(u.name)}</span>
        ${u.email ? `<span style="color:#64748b;font-size:13px;">&nbsp;•&nbsp;${esc(u.email)}</span>` : ''}
      </div>
      <div style="padding:18px;">${cardsHtml || '<div style="color:#64748b;">No items</div>'}</div>
    </div>`;
  }).join('\n');

  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px;background:#f3f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <div style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 24px rgba(15,23,42,.08);">
    <div style="background:linear-gradient(135deg,#0f766e,#2563eb);color:#fff;padding:28px 32px;">
      <div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;opacity:.9;">Planka Daily Digest</div>
      <h1 style="margin:8px 0 6px;font-size:28px;line-height:1.2;">Team Activity Report</h1>
      <div style="font-size:14px;opacity:.95;">${esc(dayStr)} &nbsp;•&nbsp; ${esc(sinceStr)} – ${esc(nowStr)} ${esc(CFG.tz)}</div>
    </div>
    <div style="padding:24px 32px;">
      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:24px;">
        <div style="flex:1;min-width:140px;background:#ecfeff;border:1px solid #a5f3fc;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#0f766e;font-weight:bold;text-transform:uppercase;">Comments</div><div style="font-size:28px;font-weight:bold;color:#134e4a;">${totalComments}</div></div>
        <div style="flex:1;min-width:140px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#1d4ed8;font-weight:bold;text-transform:uppercase;">Activities</div><div style="font-size:28px;font-weight:bold;color:#1e3a8a;">${totalActivities}</div></div>
        <div style="flex:1;min-width:140px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#15803d;font-weight:bold;text-transform:uppercase;">Assigned Users</div><div style="font-size:28px;font-weight:bold;color:#14532d;">${assignedUsers}</div></div>
        <div style="flex:1;min-width:140px;background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:14px;"><div style="font-size:12px;color:#c2410c;font-weight:bold;text-transform:uppercase;">Tasks Touched</div><div style="font-size:28px;font-weight:bold;color:#7c2d12;">${tasksTouched}</div></div>
      </div>
      ${userBlocks}
      <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;padding:14px 16px;color:#475569;font-size:13px;">
        <div><strong style="color:#0f172a;">Digest window:</strong> Only updates since last sent digest are included.</div>
        <div style="margin-top:6px;"><strong style="color:#0f172a;">Status rule:</strong> Only tasks with the <strong>Completed</strong> label are counted as Completed. Tasks without that label show their current list status as Not completed.</div>
      </div>
    </div>
  </div>
</body></html>`;

  const subject = `[Planka] Daily Digest - ${dayStr}`;
  const text = `Planka Daily Digest ${dayStr}\n${sinceStr} - ${nowStr} ${CFG.tz}\nComments: ${totalComments}\nActivities: ${totalActivities}\nAssigned users: ${assignedUsers}\nTasks touched: ${tasksTouched}`;

  if (DRY) {
    console.log('DRY subject:', subject);
    console.log('DRY comments:', totalComments, 'activities:', totalActivities, 'assigned users:', assignedUsers);
    console.log('DRY window:', since.toISOString(), '->', new Date(now).toISOString());
    console.log('DRY: state not advanced');
  } else {
    await sendMail(subject, html, text);
    console.log('sent', subject);
    state.digestLastSentAt = now;
    state.mode = 'daily-digest';
    saveState(CFG.stateFile, state);
  }
  await c.end();
  console.log(`ok ${totalComments} comments ${totalActivities} activities`);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });

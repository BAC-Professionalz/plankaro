#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { Client } = require('/var/www/planka/node_modules/pg');
const nodemailer = require('/var/www/planka/node_modules/nodemailer');

function readEnv(file) {
  const out = {};
  try { for (const line of fs.readFileSync(file,'utf8').split(/\r?\n/)) { const m=line.match(/^([A-Z0-9_]+)=(.*)$/); if(m) out[m[1]]=m[2]; } } catch {}
  return out;
}
function readJson(file){ try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return {}; } }
const env = readEnv('/var/www/planka/.env');
const emailFlags = readEnv('/etc/planka-notify/email-flags.env');
const EMAIL_ENABLED = /^(1|true|yes|on)$/i.test(String(emailFlags.EMAIL_ENABLED_COMMENT_NOTIFY || '').trim());
const DRY = process.env.DRY_RUN === '1';
const cfg = readJson('/etc/planka-notify/config.json');
const smtp = cfg.smtp || {};
const CFG = {
  db: process.env.DATABASE_URL || env.DATABASE_URL,
  stateFile: process.env.STATE_FILE || '/var/lib/planka-notify/state.json',
  tz: cfg.tz || process.env.TZ_NAME || 'Asia/Kolkata',
  from: smtp.from || smtp.user,
  to: smtp.to || smtp.user,
};

function loadState(){ try { return JSON.parse(fs.readFileSync(CFG.stateFile,'utf8')); } catch { return { lastTs: Date.now()-5*60*1000, seen:{} }; } }
function saveState(s){ fs.mkdirSync(path.dirname(CFG.stateFile),{recursive:true}); fs.writeFileSync(CFG.stateFile, JSON.stringify(s)); }
function fmtDate(d){ try { return new Date(d).toLocaleString('en-IN',{timeZone:CFG.tz}); } catch { return new Date(d).toISOString(); } }

let transporter;
function getTransporter(){
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: smtp.host, port: smtp.port || 587, secure: !!smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
  });
  return transporter;
}
async function sendMail(subject, text){
  if (DRY) {
    console.log('DRY would send:', subject, '->', CFG.to);
    return;
  }
  await getTransporter().sendMail({ from: CFG.from, to: CFG.to, subject, text });
}

(async () => {
  if (!CFG.db) throw new Error('DATABASE_URL not found');
  if (!EMAIL_ENABLED && !DRY) {
    console.log('skip: email disabled (EMAIL_ENABLED_COMMENT_NOTIFY != 1)');
    return;
  }
  if (!smtp.host || !smtp.user || !smtp.pass) throw new Error('SMTP config missing in /etc/planka-notify/config.json');
  const state = loadState();
  const lastTs = Number(state.lastTs || (Date.now()-5*60*1000));
  const since = new Date(lastTs - 2000);
  const c = new Client({ connectionString: CFG.db });
  await c.connect();

  const { rows: comments } = await c.query(`
    SELECT id, card_id, user_id, text, created_at, updated_at
    FROM comment
    WHERE created_at > $1 OR updated_at > $1
    ORDER BY COALESCE(updated_at, created_at) ASC
  `, [since]);

  let maxTs = lastTs;
  for (const cm of comments) {
    const created = cm.created_at ? new Date(cm.created_at).getTime() : 0;
    const modified = cm.updated_at ? new Date(cm.updated_at).getTime() : created;
    const ts = Math.max(created, modified);
    if (ts <= lastTs) continue;
    const key = `${cm.id}:${ts}`;
    if (state.seen && state.seen[key]) continue;

    const userR = cm.user_id ? await c.query('SELECT name, username, email FROM user_account WHERE id=$1',[cm.user_id]) : {rows:[]};
    const cardR = cm.card_id ? await c.query('SELECT name, board_id, list_id FROM card WHERE id=$1',[cm.card_id]) : {rows:[]};
    const card = cardR.rows[0] || {};
    const boardR = card.board_id ? await c.query('SELECT name, project_id FROM board WHERE id=$1',[card.board_id]) : {rows:[]};
    const board = boardR.rows[0] || {};
    const listR = card.list_id ? await c.query('SELECT name FROM list WHERE id=$1',[card.list_id]) : {rows:[]};
    const list = listR.rows[0] || {};
    const user = userR.rows[0] || {};

    const who = user.name || user.username || user.email || cm.user_id || 'Unknown user';
    const cardTitle = card.name || cm.card_id || 'Unknown card';
    const boardTitle = board.name || card.board_id || 'Unknown board';
    const listTitle = list.name ? ` / ${list.name}` : '';
    const when = fmtDate(new Date(ts));
    const text = (cm.text || '').toString().trim();
    const isEdit = modified > created + 1000 && created <= lastTs;
    const kind = isEdit ? 'Comment updated' : 'New comment';

    const subject = `[Planka] ${kind}: ${cardTitle}`.slice(0,180);
    const body = `Board: ${boardTitle}${listTitle}\nTask: ${cardTitle}\nBy: ${who}\nAt: ${when}\n\n${text}\n`;
    await sendMail(subject, body);
    if (!DRY) {
      console.log('sent', String(cm.id), kind);
      state.seen = state.seen || {};
      state.seen[key] = true;
      if (ts > maxTs) maxTs = ts;
    }
  }

  if (!DRY) {
    const keys = Object.keys(state.seen || {});
    if (keys.length > 500) { const keep=keys.slice(-200); const next={}; keep.forEach(k=>next[k]=true); state.seen=next; }
    state.lastTs = maxTs;
    saveState(state);
  }
  await c.end();
  console.log('ok', comments.length, 'checked');
})().catch(e => { console.error(e && e.stack || e); process.exit(1); });

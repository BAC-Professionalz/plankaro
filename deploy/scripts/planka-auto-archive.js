#!/usr/bin/env node
const fs = require('fs');
const { Client } = require('/var/www/planka/node_modules/pg');

function readEnv(file) {
  const out = {};
  try {
    for (const l of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}

const env = readEnv('/var/www/planka/.env');
const DB = process.env.DATABASE_URL || env.DATABASE_URL;
const DAYS = Number(process.env.ARCHIVE_DAYS || 7);
const DRY = process.env.DRY_RUN === '1';
const DAILY_MOVE = process.env.DAILY_MOVE === '1';
const DAILY_MOVE_REQUIRED_LABEL = process.env.DAILY_MOVE_REQUIRED_LABEL || 'Completed';

const ARCHIVE_NAMES = new Set(['archive', 'archived', 'archieve']);
const AGING_SOURCES = ['done', 'daily-completed-tasks'];
const DAILY_MOVES = [
  { from: 'tasks daily', to: 'daily-completed-tasks' },
  { from: 'doing', to: 'done' },
];

function norm(name) {
  return String(name || '').trim().toLowerCase();
}

async function moveCards(client, board, fromList, toList, cards, reasonFn) {
  if (cards.length === 0) return 0;
  const { rows: posRows } = await client.query(
    'SELECT COALESCE(MAX(position),0) AS maxpos FROM card WHERE list_id=$1 AND is_closed=false',
    [toList.id]
  );
  let pos = Number(posRows[0].maxpos || 0);
  let moved = 0;
  for (const r of cards) {
    pos += 65536;
    const reason = typeof reasonFn === 'function' ? reasonFn(r) : reasonFn;
    const msg = `${r.project_name || 'No project'} / ${r.board_name} / "${r.card_name}" (${reason}) -> ${toList.name}`;
    if (DRY) {
      console.log('DRY', msg);
    } else {
      await client.query(
        'UPDATE card SET list_id=$1, position=$2, list_changed_at=NOW(), updated_at=NOW() WHERE id=$3 AND is_closed=false',
        [toList.id, pos, r.id]
      );
      console.log('moved', msg);
    }
    moved++;
  }
  return moved;
}

(async () => {
  if (!DB) throw new Error('DATABASE_URL not found');
  const c = new Client({ connectionString: DB });
  await c.connect();
  const cutoff = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);

  const { rows: lists } = await c.query(`
    SELECT id, board_id, name, type
    FROM list
    WHERE type = 'active'
  `);
  const byBoard = new Map();
  for (const l of lists) {
    if (!byBoard.has(l.board_id)) byBoard.set(l.board_id, []);
    byBoard.get(l.board_id).push(l);
  }

  let movedCount = 0;
  for (const [boardId, blists] of byBoard.entries()) {
    const findByName = (name) => blists.find((l) => norm(l.name) === norm(name));
    const archive = blists.find((l) => ARCHIVE_NAMES.has(norm(l.name)));

    // Aging rules: Done / Daily-completed-tasks -> Archive after ARCHIVE_DAYS
    if (archive) {
      for (const srcName of AGING_SOURCES) {
        const src = findByName(srcName);
        if (!src) continue;
        const { rows: cards } = await c.query(`
          SELECT c.id, c.name AS card_name, c.list_changed_at, b.name AS board_name, p.name AS project_name
          FROM card c
          JOIN board b ON b.id = c.board_id
          LEFT JOIN project p ON p.id = b.project_id
          WHERE c.board_id = $1
            AND c.list_id = $2
            AND c.is_closed = false
            AND c.list_changed_at IS NOT NULL
            AND c.list_changed_at <= $3
            AND EXISTS (
              SELECT 1
              FROM card_label cl
              JOIN label lb ON lb.id = cl.label_id
              WHERE cl.card_id = c.id
                AND lower(lb.name) = lower($4)
            )
          ORDER BY c.list_changed_at ASC
        `, [boardId, src.id, cutoff, DAILY_MOVE_REQUIRED_LABEL]);

        const { rows: skipped } = await c.query(`
          SELECT c.id, c.name AS card_name
          FROM card c
          WHERE c.board_id = $1
            AND c.list_id = $2
            AND c.is_closed = false
            AND c.list_changed_at IS NOT NULL
            AND c.list_changed_at <= $3
            AND NOT EXISTS (
              SELECT 1
              FROM card_label cl
              JOIN label lb ON lb.id = cl.label_id
              WHERE cl.card_id = c.id
                AND lower(lb.name) = lower($4)
            )
          ORDER BY c.list_changed_at ASC
        `, [boardId, src.id, cutoff, DAILY_MOVE_REQUIRED_LABEL]);
        for (const r of skipped) {
          console.log('skip (no ' + DAILY_MOVE_REQUIRED_LABEL + ' label, archive rule)', (r.card_name || r.id));
        }

        movedCount += await moveCards(c, { id: boardId }, src, archive, cards, (r) => `in ${src.name} since ${r.list_changed_at ? new Date(r.list_changed_at).toISOString() : "unknown"} (label: ${DAILY_MOVE_REQUIRED_LABEL})`);
      }
    }

    // Daily move rules: only on DAILY_MOVE=1 runs
    // Move only cards that have the required Completed label (other labels allowed).
    if (DAILY_MOVE) {
      for (const rule of DAILY_MOVES) {
        const src = findByName(rule.from);
        const dst = findByName(rule.to);
        if (!src || !dst) continue;
        const { rows: cards } = await c.query(`
          SELECT c.id, c.name AS card_name, c.list_changed_at, b.name AS board_name, p.name AS project_name
          FROM card c
          JOIN board b ON b.id = c.board_id
          LEFT JOIN project p ON p.id = b.project_id
          WHERE c.board_id = $1
            AND c.list_id = $2
            AND c.is_closed = false
            AND EXISTS (
              SELECT 1
              FROM card_label cl
              JOIN label lb ON lb.id = cl.label_id
              WHERE cl.card_id = c.id
                AND lower(lb.name) = lower($3)
            )
          ORDER BY c.position ASC
        `, [boardId, src.id, DAILY_MOVE_REQUIRED_LABEL]);

        const { rows: skipped } = await c.query(`
          SELECT c.id, c.name AS card_name
          FROM card c
          WHERE c.board_id = $1
            AND c.list_id = $2
            AND c.is_closed = false
            AND NOT EXISTS (
              SELECT 1
              FROM card_label cl
              JOIN label lb ON lb.id = cl.label_id
              WHERE cl.card_id = c.id
                AND lower(lb.name) = lower($3)
            )
          ORDER BY c.position ASC
        `, [boardId, src.id, DAILY_MOVE_REQUIRED_LABEL]);
        for (const r of skipped) {
          console.log('skip (no ' + DAILY_MOVE_REQUIRED_LABEL + ' label, daily-move rule)', (r.card_name || r.id));
        }

        movedCount += await moveCards(c, { id: boardId }, src, dst, cards, `daily move from ${src.name} (label: ${DAILY_MOVE_REQUIRED_LABEL})`);
      }
    }
  }

  console.log(`ok ${movedCount} ${DRY ? 'would-move' : 'moved'}${DAILY_MOVE ? ' (daily-move)' : ''}`);
  await c.end();
})().catch((e) => {
  console.error(e && e.stack || e);
  process.exit(1);
});

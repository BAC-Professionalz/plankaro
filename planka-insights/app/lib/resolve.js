'use strict';

/** Turn names from a question into real ids, using the database only. */

const userCache = { at: 0, rows: [] };
const boardCache = { at: 0, rows: [] };
const TTL_MS = 60000;

async function loadUsers(pool) {
  if (Date.now() - userCache.at < TTL_MS && userCache.rows.length) return userCache.rows;
  const { rows } = await pool.query(
    'SELECT id, username, display_name, role FROM analytics.v_users WHERE NOT is_deactivated ORDER BY display_name',
  );
  userCache.at = Date.now();
  userCache.rows = rows;
  return rows;
}

async function loadBoards(pool) {
  if (Date.now() - boardCache.at < TTL_MS && boardCache.rows.length) return boardCache.rows;
  const { rows } = await pool.query(
    'SELECT board_id, board_name, project_name FROM analytics.v_boards ORDER BY board_name',
  );
  boardCache.at = Date.now();
  boardCache.rows = rows;
  return rows;
}

async function resolveUser(pool, name) {
  if (!name) return null;
  const needle = String(name).trim();
  if (!needle) return null;

  const { rows } = await pool.query(
    `SELECT id, username, display_name
       FROM analytics.v_users
      WHERE lower(display_name) = lower($1)
         OR lower(username)     = lower($1)
         OR display_name ILIKE '%' || $1 || '%'
         OR username     ILIKE '%' || $1 || '%'
      ORDER BY (lower(display_name) = lower($1) OR lower(username) = lower($1)) DESC,
               length(display_name)
      LIMIT 1`,
    [needle],
  );

  if (!rows.length) return null;
  return { id: String(rows[0].id), name: rows[0].display_name, username: rows[0].username };
}

async function resolveBoard(pool, name) {
  if (!name) return null;
  const needle = String(name).trim();
  if (!needle) return null;

  const { rows } = await pool.query(
    `SELECT board_id, board_name
       FROM analytics.v_boards
      WHERE lower(board_name) = lower($1)
         OR lower(project_name) = lower($1)
         OR board_name ILIKE '%' || $1 || '%'
         OR project_name ILIKE '%' || $1 || '%'
      ORDER BY (lower(board_name) = lower($1) OR lower(project_name) = lower($1)) DESC
      LIMIT 1`,
    [needle],
  );

  if (!rows.length) return null;
  return { id: String(rows[0].board_id), name: rows[0].board_name };
}

async function loadCoverage(pool) {
  const { rows } = await pool.query(
    `SELECT source, coverage_start, coverage_end, events FROM analytics.v_coverage`,
  );

  const trello = rows.find((r) => r.source === 'trello_export');
  const planka = rows.find((r) => r.source === 'planka_live');

  return {
    start: trello && trello.coverage_start ? new Date(trello.coverage_start).toISOString() : null,
    end: trello && trello.coverage_end ? new Date(trello.coverage_end).toISOString() : null,
    plankaStart: planka && planka.coverage_start ? new Date(planka.coverage_start).toISOString() : null,
    raw: rows,
  };
}

module.exports = { loadUsers, loadBoards, resolveUser, resolveBoard, loadCoverage };

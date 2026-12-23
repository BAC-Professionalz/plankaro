#!/usr/bin/env node
/*
 * Seed an empty default project/board/lists for a fresh Planka install.
 *
 * This script intentionally creates:
 *   - NO users
 *   - NO cards/tasks
 *   - NO comments/attachments
 *   - NO labels
 *
 * It only creates a project, one board, the standard active lists and the
 * internal archive/trash lists so that the automation scripts have the
 * expected lists to work with.
 *
 * If a bootstrap admin already exists (for example when PLANKA_ADMIN_EMAIL and
 * PLANKA_ADMIN_PASSWORD were supplied via CI secrets), that admin is linked as
 * project manager and board editor so the freshly seeded board is editable.
 * The project stays shared (no owner_project_manager_id), so admins can see it
 * while only project managers can manage it. With zero users it remains shared
 * and admin-visible; no users are created.
 */
const fs = require('fs');
const { Client } = require('/var/www/planka/node_modules/pg');

function readEnv(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    }
  } catch {}
  return out;
}

const env = readEnv('/var/www/planka/.env');
const DB = process.env.DATABASE_URL || env.DATABASE_URL;
const projectName = process.env.DEFAULT_PROJECT_NAME || 'Planka';
const boardName = process.env.DEFAULT_BOARD_NAME || 'My Board';
const rawLists = process.env.DEFAULT_LISTS || 'To Do,Doing,On Hold tasks,tasks daily,Done,Daily-completed-tasks,Archive';
const lists = rawLists.split(',').map((s) => s.trim()).filter(Boolean);
const forceLinkAdmin = process.env.LINK_ADMIN === '1';

if (!DB) {
  console.error('DATABASE_URL not found in /var/www/planka/.env');
  process.exit(1);
}
if (lists.length === 0) {
  console.error('DEFAULT_LISTS is empty');
  process.exit(1);
}

async function firstAdmin(client) {
  const { rows } = await client.query(
    `SELECT id
       FROM user_account
      WHERE role = 'admin' AND is_deactivated = false
      ORDER BY created_at ASC NULLS LAST, id ASC
      LIMIT 1`,
  );
  return rows.length ? rows[0].id : null;
}

async function ensureProjectManager(client, projectId, adminId) {
  if (!adminId) return null;

  const inserted = await client.query(
    `INSERT INTO project_manager (project_id, user_id, created_at, updated_at)
     VALUES ($1, $2, NOW(), NOW())
     ON CONFLICT (project_id, user_id) DO NOTHING
     RETURNING id`,
    [projectId, adminId],
  );
  if (inserted.rows.length > 0) return inserted.rows[0].id;

  const existing = await client.query(
    'SELECT id FROM project_manager WHERE project_id = $1 AND user_id = $2',
    [projectId, adminId],
  );
  return existing.rows.length ? existing.rows[0].id : null;
}

async function ensureBoardEditor(client, projectId, boardId, adminId) {
  if (!adminId) return;
  await client.query(
    `INSERT INTO board_membership
       (project_id, board_id, user_id, role, can_comment, created_at, updated_at)
     VALUES ($1, $2, $3, 'editor', NULL, NOW(), NOW())
     ON CONFLICT (board_id, user_id) DO NOTHING`,
    [projectId, boardId, adminId],
  );
}

async function linkAdminToBoard(client, projectId, boardId, adminId) {
  if (!adminId) return false;

  // Keep the seeded project shared (owner_project_manager_id stays NULL) so
  // the admin sees it through Planka's shared-project visibility. The explicit
  // project_manager + board_membership(editor) rows grant management/edit
  // rights without making the project private to this one account.
  await ensureProjectManager(client, projectId, adminId);
  await ensureBoardEditor(client, projectId, boardId, adminId);
  return true;
}

(async () => {
  const client = new Client({ connectionString: DB });
  await client.connect();
  try {
    await client.query('BEGIN');

    const { rows: boardRows } = await client.query(
      'SELECT id, project_id, name FROM board ORDER BY id LIMIT 1',
    );

    if (boardRows.length > 0) {
      const board = boardRows[0];
      const adminId = await firstAdmin(client);
      if (!adminId) {
        await client.query('ROLLBACK');
        console.log('seed skipped: a board already exists (no users created)');
        return;
      }

      // Link only when explicitly requested (bootstrap admin just created), or
      // when this looks like the untouched shared placeholder board seeded when
      // no admin existed. Never overwrite an already-managed project/board.
      // A linked placeholder has managers/members > 0, so it is not re-linked.
      let shouldLink = forceLinkAdmin;
      if (!shouldLink) {
        const { rows: meta } = await client.query(
          `SELECT p.name AS project_name,
                  p.owner_project_manager_id,
                  (SELECT count(*)::int FROM project_manager pm WHERE pm.project_id = p.id) AS managers,
                  (SELECT count(*)::int FROM board_membership bm WHERE bm.board_id = b.id) AS members,
                  (SELECT count(*)::int FROM card c WHERE c.board_id = b.id) AS cards
             FROM project p
             JOIN board b ON b.project_id = p.id
            WHERE p.id = $1 AND b.id = $2`,
          [board.project_id, board.id],
        );
        const info = meta[0];
        shouldLink = Boolean(
          info &&
            info.owner_project_manager_id === null &&
            info.managers === 0 &&
            info.members === 0 &&
            info.cards === 0 &&
            info.project_name === projectName &&
            board.name === boardName,
        );
      }

      if (shouldLink) {
        await linkAdminToBoard(client, board.project_id, board.id, adminId);
        await client.query('COMMIT');
        console.log('seed skipped: board exists; linked bootstrap admin to it (no cards created)');
      } else {
        await client.query('ROLLBACK');
        console.log('seed skipped: a board already exists');
      }
      return;
    }

    const adminId = await firstAdmin(client);

    let projectId;
    const { rows: projectRows } = await client.query(
      'SELECT id FROM project ORDER BY id LIMIT 1',
    );
    if (projectRows.length > 0) {
      projectId = projectRows[0].id;
    } else {
      const inserted = await client.query(
        `INSERT INTO project
           (name, background_type, background_gradient, is_hidden, created_at, updated_at)
         VALUES ($1, 'gradient', 'coral-reef', false, NOW(), NOW())
         RETURNING id`,
        [projectName],
      );
      projectId = inserted.rows[0].id;
    }

    const board = await client.query(
      `INSERT INTO board
         (project_id, position, name, default_view, default_card_type,
          limit_card_types_to_default_one, always_display_card_creator,
          created_at, updated_at, expand_task_lists_by_default,
          display_card_ages, show_card_counter)
       VALUES ($1, 65536, $2, 'kanban', 'project',
               false, false, NOW(), NOW(), false, false, false)
       RETURNING id`,
      [projectId, boardName],
    );
    const boardId = board.rows[0].id;

    if (adminId) {
      await linkAdminToBoard(client, projectId, boardId, adminId);
    }

    let position = 65536;
    for (const name of lists) {
      await client.query(
        `INSERT INTO list (board_id, type, name, position, created_at, updated_at)
         VALUES ($1, 'active', $2, $3, NOW(), NOW())`,
        [boardId, name, position],
      );
      position += 65536;
    }

    // Planka uses internal archive/trash lists; they are not user-visible kanban lists.
    await client.query(
      `INSERT INTO list (board_id, type, name, position, created_at, updated_at)
       VALUES ($1, 'archive', NULL, NULL, NOW(), NOW()),
              ($1, 'trash', NULL, NULL, NOW(), NOW())`,
      [boardId],
    );

    await client.query('COMMIT');
    console.log(
      `seeded project="${projectName}" board="${boardName}" lists=${lists.length} cards=0 users_created=0` +
        (adminId ? ' (bootstrap admin linked)' : ''),
    );
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    await client.end();
  }
})().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});

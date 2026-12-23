-- Read-only "business intelligence" views for the deterministic query-spec path.
--
-- These are NEW views. No existing view is replaced, so certified intents and
-- the AI-SQL path keep working unchanged.
--
-- Definitions (enforced in code, not by the model):
--   is_open     = NOT closed AND list not trash AND list name not archive/internal archive
--   is_archived = list name matches archive/internal archive
--   is_trash    = list.type = 'trash'
--   is_overdue  = due date set, not completed, due date in the past
--   age_days    = now - effective_created_at (Trello creation when available)
--
-- Apply with: sudo -u postgres psql -d planka -f sql/bi_views.sql

BEGIN;

-- ---------------------------------------------------------------- cards
CREATE OR REPLACE VIEW analytics.v_bi_cards AS
SELECT
  c.id                                                   AS card_id,
  c.board_id,
  b.name                                                 AS board_name,
  c.list_id,
  COALESCE(l.name, '(no list)')                           AS list_name,
  COALESCE(l.type, '')                                    AS list_type,
  c.name                                                 AS card_name,
  c.is_closed,
  (NOT c.is_closed
     AND COALESCE(l.type, '') NOT IN ('trash', 'archive')
     AND lower(COALESCE(l.name, '')) NOT LIKE '%archiv%') AS is_open,
  (lower(COALESCE(l.name, '')) LIKE '%archiv%' OR COALESCE(l.type,'') = 'archive') AS is_archived,
  (COALESCE(l.type, '') = 'trash')                        AS is_trash,
  (c.due_date IS NOT NULL AND NOT c.is_due_completed
     AND c.due_date < now())                              AS is_overdue,
  c.due_date,
  COALESCE(tc.created_at, c.created_at)                   AS effective_created_at,
  c.created_at                                            AS created_at,
  GREATEST(0, floor(EXTRACT(epoch FROM now() - COALESCE(tc.created_at, c.created_at)) / 86400))::integer AS age_days,
  CASE
    WHEN tc.created_at IS NOT NULL THEN 'trello_created_at'
    WHEN tc.planka_card_id IS NOT NULL THEN 'planka_import_date'
    ELSE 'planka_created_at'
  END                                                     AS age_basis,
  (SELECT max(e.occurred_at)
     FROM analytics.v_completion_events e
    WHERE e.card_id = c.id)                               AS completed_at,
  GREATEST(0, floor(EXTRACT(epoch FROM now() - c.list_changed_at) / 86400))::integer AS days_in_list,
  COALESCE(c.comments_total, 0)                           AS comments_total,
  (SELECT count(*) FROM comment cm WHERE cm.card_id = c.id) AS comment_count,
  cu.name                                                 AS creator_name,
  (SELECT string_agg(DISTINCT u.name, ', ' ORDER BY u.name)
     FROM card_membership cm
     JOIN user_account u ON u.id = cm.user_id
    WHERE cm.card_id = c.id)                              AS assigned_members,
  (SELECT count(DISTINCT cm.user_id)
     FROM card_membership cm
    WHERE cm.card_id = c.id)                              AS assigned_count,
  (SELECT string_agg(DISTINCT lb.name, ', ')
     FROM card_label cl
     JOIN label lb ON lb.id = cl.label_id
    WHERE cl.card_id = c.id
      AND lb.name IS NOT NULL AND btrim(lb.name) <> '')   AS label_names,
  (tc.planka_card_id IS NOT NULL)                         AS is_imported_trello
FROM card c
JOIN board b ON b.id = c.board_id
LEFT JOIN list l ON l.id = c.list_id
LEFT JOIN user_account cu ON cu.id = c.creator_user_id
LEFT JOIN analytics.trello_card tc ON tc.planka_card_id = c.id;

-- ------------------------------------------------- one row per card + member
CREATE OR REPLACE VIEW analytics.v_bi_card_members AS
SELECT
  m.card_id,
  m.user_id,
  m.username,
  m.display_name,
  m.assigned_at,
  c.card_name,
  c.board_name,
  c.list_name,
  c.is_open,
  c.is_archived,
  c.is_trash,
  c.is_overdue,
  c.due_date,
  c.effective_created_at,
  c.age_days,
  c.label_names,
  c.completed_at,
  c.days_in_list,
  c.comment_count
FROM analytics.v_card_members m
JOIN analytics.v_bi_cards c ON c.card_id = m.card_id;

-- ---------------------------------------------------------------- comments
CREATE OR REPLACE VIEW analytics.v_bi_comments AS
SELECT
  cm.id                       AS comment_id,
  cm.card_id,
  c.card_name,
  c.board_name,
  c.list_name,
  c.is_open,
  c.is_trash,
  c.is_archived,
  cm.user_id,
  u.username,
  u.name                      AS display_name,
  cm.created_at               AS occurred_at,
  (cm.text IS NOT NULL AND btrim(cm.text) <> '') AS has_text
FROM comment cm
JOIN analytics.v_bi_cards c ON c.card_id = cm.card_id
LEFT JOIN user_account u ON u.id = cm.user_id;

-- ------------------------------------------------------------- completions
CREATE OR REPLACE VIEW analytics.v_bi_completions AS
SELECT
  e.occurred_at,
  e.card_id,
  e.card_ext_id,
  e.card_name,
  e.board_name,
  e.from_list,
  e.to_list,
  m.user_id,
  m.username,
  m.display_name,
  u2.name                     AS actor_name
FROM analytics.v_completion_events e
LEFT JOIN analytics.v_card_members m ON m.card_id = e.card_id
LEFT JOIN user_account u2 ON u2.id = e.user_id;

-- ------------------------------------------------------------------ events
CREATE OR REPLACE VIEW analytics.v_bi_events AS
SELECT
  e.occurred_at,
  e.event_type,
  e.card_id,
  e.card_name,
  e.board_name,
  e.from_list,
  e.to_list,
  e.user_id,
  e.username,
  e.display_name
FROM analytics.v_events e;

-- -------------------------------------------------------------- checklists
CREATE OR REPLACE VIEW analytics.v_bi_tasks AS
SELECT
  t.id                        AS task_id,
  tl.card_id,
  c.card_name,
  c.list_name,
  c.is_open,
  c.is_archived,
  c.is_trash,
  t.name                      AS task_name,
  t.is_completed,
  u.name                      AS assignee_name,
  t.created_at,
  t.updated_at
FROM task t
JOIN task_list tl ON tl.id = t.task_list_id
JOIN analytics.v_bi_cards c ON c.card_id = tl.card_id
LEFT JOIN user_account u ON u.id = t.assignee_user_id;

-- ------------------------------------------------------------- lists / users
CREATE OR REPLACE VIEW analytics.v_bi_lists AS
SELECT
  l.id                        AS list_id,
  b.name                      AS board_name,
  l.name                      AS list_name,
  l.type                      AS list_type,
  count(c.id) FILTER (WHERE NOT c.is_closed) AS open_cards,
  count(c.id)                 AS total_cards
FROM list l
JOIN board b ON b.id = l.board_id
LEFT JOIN card c ON c.list_id = l.id
WHERE l.type = 'active'
GROUP BY l.id, b.name, l.name, l.type;

CREATE OR REPLACE VIEW analytics.v_bi_users AS
SELECT
  u.id                        AS user_id,
  u.username,
  u.name                      AS display_name,
  u.role,
  u.is_deactivated,
  count(DISTINCT cm.card_id) FILTER (WHERE c.is_open) AS open_cards,
  count(DISTINCT cm.card_id)  AS cards_assigned
FROM user_account u
LEFT JOIN card_membership cm ON cm.user_id = u.id
LEFT JOIN analytics.v_bi_cards c ON c.card_id = cm.card_id
GROUP BY u.id, u.username, u.name, u.role, u.is_deactivated;

COMMIT;

GRANT SELECT ON analytics.v_bi_cards, analytics.v_bi_card_members,
  analytics.v_bi_comments, analytics.v_bi_completions, analytics.v_bi_events,
  analytics.v_bi_tasks, analytics.v_bi_lists, analytics.v_bi_users
  TO planka_ro;

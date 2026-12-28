-- planka-insights : read-only analytics views
-- Every view is owned by postgres (so it may read Planka tables) while
-- planka_ro only ever gets SELECT on these views.

SET client_min_messages = warning;

-- views are rebuilt from scratch on every run (safe: analytics-owned only)
DROP VIEW IF EXISTS
  analytics.v_tasks,
  analytics.v_monthly_comments,
  analytics.v_monthly_completions,
  analytics.v_reconciliation,
  analytics.v_coverage,
  analytics.v_checklist_events,
  analytics.v_comments_effective,
  analytics.v_comments,
  analytics.v_trello_card_members,
  analytics.v_completion_events,
  analytics.v_events,
  analytics.v_card_members,
  analytics.v_cards,
  analytics.v_lists,
  analytics.v_boards,
  analytics.v_users
CASCADE;

-- ------------------------------------------------------------------ users
CREATE OR REPLACE VIEW analytics.v_users AS
SELECT u.id,
       u.username,
       u.name        AS display_name,
       u.role,
       u.is_deactivated,
       u.created_at
FROM public.user_account u;

-- ----------------------------------------------------------------- boards
CREATE OR REPLACE VIEW analytics.v_boards AS
SELECT b.id           AS board_id,
       b.name         AS board_name,
       p.id           AS project_id,
       p.name         AS project_name
FROM public.board b
LEFT JOIN public.project p ON p.id = b.project_id;

-- ------------------------------------------------------------------ lists
CREATE OR REPLACE VIEW analytics.v_lists AS
SELECT l.id      AS list_id,
       l.board_id,
       b.name    AS board_name,
       l.name    AS list_name,
       l.type    AS list_type,
       l.position,
       (SELECT count(*) FROM public.card c
         WHERE c.list_id = l.id AND NOT c.is_closed) AS open_cards
FROM public.list l
JOIN public.board b ON b.id = l.board_id
WHERE l.type = 'active';

-- ------------------------------------------------------------------ cards
CREATE OR REPLACE VIEW analytics.v_cards AS
SELECT c.id                AS card_id,
       c.board_id,
       b.name              AS board_name,
       c.list_id,
       COALESCE(l.name, '(no list)') AS list_name,
       c.name              AS card_name,
       c.creator_user_id,
       cu.name             AS creator_name,
       c.is_closed,
       c.due_date,
       c.is_due_completed,
       c.created_at,
       c.list_changed_at,
       c.updated_at,
       c.comments_total,
       GREATEST(0, floor(extract(epoch FROM (now() - c.list_changed_at)) / 86400))::int AS days_in_list,
       (c.due_date IS NOT NULL AND c.due_date < now() AND NOT c.is_due_completed) AS is_overdue,
       (SELECT tc.ext_id FROM analytics.trello_card tc WHERE tc.planka_card_id = c.id LIMIT 1) AS trello_card_id
FROM public.card c
JOIN public.board b ON b.id = c.board_id
LEFT JOIN public.list l ON l.id = c.list_id
LEFT JOIN public.user_account cu ON cu.id = c.creator_user_id;

-- ---------------------------------------------------------- card assignees
CREATE OR REPLACE VIEW analytics.v_card_members AS
SELECT cm.card_id,
       cm.user_id,
       u.username,
       u.name       AS display_name,
       cm.created_at AS assigned_at
FROM public.card_membership cm
LEFT JOIN public.user_account u ON u.id = cm.user_id;

-- ----------------------------------------------------------------- events
-- One normalised activity stream: Trello history + live Planka activity.
CREATE OR REPLACE VIEW analytics.v_events AS
WITH trello_ev AS (
  SELECT 'trello'::text AS source,
         a.ext_id     AS source_id,
         CASE
           WHEN a.action_type = 'createCard'                THEN 'create'
           WHEN a.action_type = 'commentCard'               THEN 'comment'
           WHEN a.action_type = 'addMemberToCard'           THEN 'assign'
           WHEN a.action_type = 'removeMemberFromCard'      THEN 'unassign'
           WHEN a.action_type = 'updateCheckItemStateOnCard'
                AND a.body = 'complete'                     THEN 'checklist_complete'
           WHEN a.action_type = 'updateCheckItemStateOnCard' THEN 'checklist_uncomplete'
           WHEN a.action_type = 'addChecklistToCard'        THEN 'checklist_add'
           WHEN a.action_type = 'removeChecklistFromCard'   THEN 'checklist_remove'
           WHEN a.action_type = 'updateCard'
                AND a.list_before IS NOT NULL
                AND a.list_after  IS NOT NULL
                AND a.list_before <> a.list_after           THEN 'move'
           WHEN a.action_type = 'updateCard' AND a.body = 'archived'  THEN 'archive'
           WHEN a.action_type = 'updateCard' AND a.body = 'reopened'  THEN 'unarchive'
           WHEN a.action_type = 'deleteCard'                THEN 'delete'
           WHEN a.action_type = 'moveCardToBoard'           THEN 'move_board'
           WHEN a.action_type = 'addAttachmentToCard'       THEN 'attachment'
           WHEN a.action_type = 'updateCustomFieldItem'     THEN 'custom_field'
           ELSE 'other'
         END          AS event_type,
         a.occurred_at,
         tm.planka_user_id AS user_id,
         tm.username,
         COALESCE(u.name, tm.full_name, tm.username, a.ext_member_id) AS display_name,
         bm.planka_board_id AS board_id,
         b.name        AS board_name,
         tc.planka_card_id AS card_id,
         a.ext_card_id AS card_ext_id,
         COALESCE(a.card_name, tc.name) AS card_name,
         a.list_before AS from_list,
         a.list_after  AS to_list,
         a.body,
         false AS is_excluded,
         NULL::text AS exclude_reason
  FROM analytics.trello_action a
  LEFT JOIN analytics.trello_member tm ON tm.ext_id = a.ext_member_id
  LEFT JOIN public.user_account  u  ON u.id  = tm.planka_user_id
  LEFT JOIN analytics.trello_card tc ON tc.ext_id = a.ext_card_id
  LEFT JOIN analytics.board_map bm  ON bm.trello_board_id = a.ext_board_id
  LEFT JOIN public.board b ON b.id = bm.planka_board_id
),
planka_ev AS (
  SELECT 'planka'::text AS source,
         a.id::text     AS source_id,
         CASE a.type
           WHEN 'moveCard'             THEN 'move'
           WHEN 'createCard'           THEN 'create'
           WHEN 'addMemberToCard'      THEN 'assign'
           WHEN 'removeMemberFromCard' THEN 'unassign'
           WHEN 'completeTask'         THEN 'checklist_complete'
           WHEN 'uncompleteTask'       THEN 'checklist_uncomplete'
           WHEN 'addTask'              THEN 'checklist_add'
           WHEN 'updateTask'           THEN 'checklist_update'
           WHEN 'commentCard'          THEN 'comment'
           WHEN 'deleteCard'           THEN 'delete'
           WHEN 'addAttachmentToCard'  THEN 'attachment'
           ELSE 'other'
         END            AS event_type,
         a.created_at   AS occurred_at,
         a.user_id,
         u.username,
         u.name         AS display_name,
         a.board_id,
         b.name         AS board_name,
         a.card_id,
         (SELECT tc.ext_id FROM analytics.trello_card tc WHERE tc.planka_card_id = a.card_id LIMIT 1) AS card_ext_id,
         COALESCE(a.data->'card'->>'name', c.name) AS card_name,
         a.data->'fromList'->>'name' AS from_list,
         a.data->'toList'->>'name'   AS to_list,
         NULL::text     AS body,
         false AS is_excluded,
         NULL::text AS exclude_reason
  FROM public.action a
  LEFT JOIN public.user_account u ON u.id = a.user_id
  LEFT JOIN public.board b        ON b.id = a.board_id
  LEFT JOIN public.card  c        ON c.id = a.card_id
),
planka_cm AS (
  SELECT 'planka'::text,
         'comment-' || cm.id,
         'comment',
         COALESCE(analytics.imported_at(cm.text), cm.created_at) AS occurred_at,
         COALESCE(au.id, cm.user_id)         AS user_id,
         COALESCE(au.username, u.username)   AS username,
         COALESCE(au.name, u.name)           AS display_name,
         cd.board_id,
         b.name,
         cd.id,
         (SELECT tc.ext_id FROM analytics.trello_card tc WHERE tc.planka_card_id = cd.id LIMIT 1),
         cd.name,
         NULL::text,
         NULL::text,
         cm.text,
         false,
         NULL::text
  FROM public.comment cm
  JOIN public.card cd ON cd.id = cm.card_id
  LEFT JOIN public.board b  ON b.id = cd.board_id
  LEFT JOIN public.user_account u ON u.id = cm.user_id
  LEFT JOIN public.user_account au
         ON lower(au.username) = lower(analytics.imported_author(cm.text))
),
all_ev AS (
  SELECT * FROM trello_ev
  UNION ALL SELECT * FROM planka_ev
  UNION ALL SELECT * FROM planka_cm
)
SELECT e.source,
       e.source_id,
       e.event_type,
       e.occurred_at,
       e.user_id,
       e.username,
       e.display_name,
       e.board_id,
       e.board_name,
       e.card_id,
       e.card_ext_id,
       e.card_name,
       e.from_list,
       e.to_list,
       e.body,
       CASE
         WHEN e.event_type = 'move'
              AND e.from_list = 'Daily-completed-tasks'
              AND e.to_list IN ('Archived', 'Archive')        THEN true
         WHEN e.source = 'planka' AND e.event_type = 'comment'
              AND EXISTS (
                SELECT 1
                FROM analytics.trello_action ta
                WHERE ta.action_type = 'commentCard'
                  AND analytics.norm_text(ta.body) = analytics.norm_text(e.body)
              )                                                THEN true
         ELSE false
       END AS is_excluded,
       CASE
         WHEN e.event_type = 'move'
              AND e.from_list = 'Daily-completed-tasks'
              AND e.to_list IN ('Archived', 'Archive')        THEN 'bulk_archive_cleanup'
         WHEN e.source = 'planka' AND e.event_type = 'comment'
              AND EXISTS (
                SELECT 1
                FROM analytics.trello_action ta
                WHERE ta.action_type = 'commentCard'
                  AND analytics.norm_text(ta.body) = analytics.norm_text(e.body)
              )                                                THEN 'duplicate_of_trello_comment'
         ELSE NULL
       END AS exclude_reason
FROM all_ev e;

-- ------------------------------------------------------------ completions
-- "Completed" = moved into Done or Daily-completed-tasks AND card has the "Completed" label.
CREATE OR REPLACE VIEW analytics.v_completion_events AS
SELECT e.*
FROM analytics.v_events e
WHERE e.event_type = 'move'
  AND e.to_list IN ('Done', 'Daily-completed-tasks')
  AND NOT e.is_excluded
  AND EXISTS (
    SELECT 1
    FROM card_label cl
    JOIN label lb ON lb.id = cl.label_id
    WHERE cl.card_id = e.card_id
      AND lower(lb.name) = 'completed'
  );

-- --------------------------------------------------------------- comments
CREATE OR REPLACE VIEW analytics.v_comments AS
SELECT e.source,
       e.source_id                                    AS comment_id,
       e.occurred_at,
       e.user_id,
       e.username,
       e.display_name,
       e.board_id,
       e.board_name,
       e.card_id,
       e.card_ext_id,
       e.card_name,
       analytics.strip_import_note(e.body)              AS comment_text
FROM analytics.v_events e
WHERE e.event_type = 'comment' AND NOT e.is_excluded;

-- --------------------------------------------- effective comments (all eras)
-- Includes both Trello-imported and live Planka comments. Pre-floor history is
-- kept for ticket lookups and marked via era_label; no reporting floor filter.
CREATE OR REPLACE VIEW analytics.v_comments_effective AS
SELECT c.comment_id,
       c.occurred_at,
       c.user_id,
       c.username,
       c.display_name,
       c.board_id,
       c.board_name,
       c.card_id,
       c.card_ext_id,
       c.card_name,
       c.comment_text,
       CASE WHEN c.source = 'trello' THEN 'trello_comment' ELSE 'planka_comment' END AS source,
       CASE WHEN c.occurred_at >= '2026-11-30 18:30:00+00'::timestamptz
            THEN 'post-floor'
            ELSE 'pre-floor (history)'
       END AS era_label
FROM analytics.v_comments c;

-- ---------------------------------------- Trello-era card members (as at export)
-- Reconstructs membership from Trello member actions: the latest add/remove
-- action per card+member decides presence (add = member, remove = not a member).
CREATE OR REPLACE VIEW analytics.v_trello_card_members AS
WITH last_member_action AS (
  SELECT DISTINCT ON (a.ext_card_id, a.ext_member_id)
         a.ext_card_id,
         a.ext_member_id,
         a.action_type
  FROM analytics.trello_action a
  WHERE a.action_type IN ('addMemberToCard', 'removeMemberFromCard')
    AND a.ext_card_id IS NOT NULL
    AND a.ext_member_id IS NOT NULL
  ORDER BY a.ext_card_id, a.ext_member_id, a.occurred_at DESC, a.ext_id DESC
)
SELECT la.ext_card_id,
       la.ext_member_id,
       tm.username,
       COALESCE(tm.full_name, tm.username, la.ext_member_id) AS trello_name,
       tm.planka_user_id,
       u.name AS planka_name
FROM last_member_action la
LEFT JOIN analytics.trello_member tm ON tm.ext_id = la.ext_member_id
LEFT JOIN public.user_account u ON u.id = tm.planka_user_id
WHERE la.action_type = 'addMemberToCard';

-- ---------------------------------------------------------------- checklists
CREATE OR REPLACE VIEW analytics.v_tasks AS
SELECT t.id            AS task_id,
       tl.card_id,
       c.name          AS card_name,
       c.board_id,
       tl.name         AS task_list_name,
       t.name          AS task_name,
       t.is_completed,
       t.assignee_user_id,
       u.name          AS assignee_name,
       t.created_at,
       t.updated_at
FROM public.task t
JOIN public.task_list tl ON tl.id = t.task_list_id
JOIN public.card c       ON c.id = tl.card_id
LEFT JOIN public.user_account u ON u.id = t.assignee_user_id;

-- ------------------------------------------------------------- checklists
CREATE OR REPLACE VIEW analytics.v_checklist_events AS
SELECT source, source_id, occurred_at, user_id, username, display_name,
       board_id, board_name, card_id, card_ext_id, card_name,
       (event_type = 'checklist_complete') AS is_complete
FROM analytics.v_events
WHERE event_type IN ('checklist_complete', 'checklist_uncomplete')
  AND NOT is_excluded;

-- --------------------------------------------------------------- coverage
CREATE OR REPLACE VIEW analytics.v_coverage AS
SELECT 'trello_export'::text                     AS source,
       'Trello export (PC-Tasks)'::text          AS label,
       min(occurred_at)                          AS coverage_start,
       max(occurred_at)                          AS coverage_end,
       count(*)                                  AS events,
       'Trello caps exports at 1000 actions; older history is unrecoverable.'::text AS note
FROM analytics.trello_action
UNION ALL
SELECT 'planka_live',
       'Planka activity log + comments',
       LEAST(
         COALESCE((SELECT min(created_at) FROM public.action), now()),
         COALESCE((SELECT min(created_at) FROM public.comment), now())
       ),
       now(),
       (SELECT count(*) FROM public.action) + (SELECT count(*) FROM public.comment),
       'Authoritative from Planka go-live onwards.'
UNION ALL
SELECT 'planka_cards',
       'Current board state',
       NULL,
       now(),
       (SELECT count(*) FROM public.card),
       'Live snapshot, always current.';

-- ------------------------------------------------- monthly user summaries
-- User-wise monthly completion list (headline = distinct cards).
CREATE OR REPLACE VIEW analytics.v_monthly_completions AS
SELECT date_trunc('month', e.occurred_at)::date AS month,
       e.user_id,
       e.username,
       e.display_name,
       count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed,
       count(*)                                                AS completion_events
FROM analytics.v_completion_events e
GROUP BY 1, 2, 3, 4;

-- User-wise monthly comment list.
CREATE OR REPLACE VIEW analytics.v_monthly_comments AS
SELECT date_trunc('month', c.occurred_at)::date AS month,
       c.user_id,
       c.username,
       c.display_name,
       count(*) AS comments,
       count(DISTINCT COALESCE(c.card_id::text, c.card_ext_id)) AS cards_commented
FROM analytics.v_comments c
GROUP BY 1, 2, 3, 4;

-- -------------------------------------------------------- reconciliation
-- expected = what the source data says should exist, actual = what we built.
CREATE OR REPLACE VIEW analytics.v_reconciliation AS
SELECT 'trello cards linked to planka' AS check_name,
       (SELECT count(*) FROM analytics.trello_card) AS expected,
       (SELECT count(*) FROM analytics.trello_card WHERE planka_card_id IS NOT NULL) AS actual
UNION ALL
SELECT 'trello members linked to planka',
       (SELECT count(*) FROM analytics.trello_member),
       (SELECT count(*) FROM analytics.trello_member WHERE planka_user_id IS NOT NULL)
UNION ALL
SELECT 'trello comments (canonical history)',
       (SELECT count(*) FROM analytics.trello_action WHERE action_type = 'commentCard'),
       (SELECT count(*) FROM analytics.v_comments WHERE source = 'trello')
UNION ALL
SELECT 'planka comments recognised as duplicates',
       (SELECT count(*) FROM public.comment
         WHERE EXISTS (SELECT 1 FROM analytics.trello_action ta
                       WHERE ta.action_type = 'commentCard'
                         AND analytics.norm_text(ta.body) = analytics.norm_text(public.comment.text))),
       (SELECT count(*) FROM analytics.v_events
         WHERE source = 'planka' AND event_type = 'comment' AND is_excluded)
UNION ALL
SELECT 'comments visible after dedup',
       (SELECT count(*) FROM public.comment),
       (SELECT count(*) FROM analytics.v_comments)
UNION ALL
SELECT 'trello completion events kept',
       (SELECT count(*) FROM analytics.v_events
         WHERE source = 'trello' AND event_type = 'move'
           AND to_list IN ('Done', 'Daily-completed-tasks')),
       (SELECT count(*) FROM analytics.v_completion_events WHERE source = 'trello')
UNION ALL
SELECT 'bulk archive moves flagged',
       94,
       (SELECT count(*) FROM analytics.v_events
         WHERE exclude_reason = 'bulk_archive_cleanup');

-- ------------------------------------------------- per-user monthly report
CREATE OR REPLACE FUNCTION analytics.report_users(
  p_from     timestamptz,
  p_to       timestamptz,
  p_board_id bigint DEFAULT NULL
)
RETURNS TABLE (
  user_id           bigint,
  username          text,
  display_name      text,
  cards_completed   bigint,
  completion_events bigint,
  comments          bigint,
  cards_commented   bigint,
  cards_created     bigint,
  checklist_done    bigint,
  open_assigned     bigint
)
LANGUAGE sql STABLE
AS $$
  WITH comp AS (
    SELECT e.user_id,
           count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards,
           count(*)                                                AS events
    FROM analytics.v_completion_events e
    WHERE e.occurred_at >= p_from AND e.occurred_at < p_to
      AND (p_board_id IS NULL OR e.board_id = p_board_id)
    GROUP BY e.user_id
  ),
  cmt AS (
    SELECT c.user_id, count(*) AS comments,
           count(DISTINCT COALESCE(c.card_id::text, c.card_ext_id)) AS cards
    FROM analytics.v_comments c
    WHERE c.occurred_at >= p_from AND c.occurred_at < p_to
      AND (p_board_id IS NULL OR c.board_id = p_board_id)
    GROUP BY c.user_id
  ),
  crt AS (
    SELECT e.user_id, count(*) AS cards
    FROM analytics.v_events e
    WHERE e.event_type = 'create'
      AND e.occurred_at >= p_from AND e.occurred_at < p_to
      AND (p_board_id IS NULL OR e.board_id = p_board_id)
    GROUP BY e.user_id
  ),
  chk AS (
    SELECT k.user_id, count(*) AS items
    FROM analytics.v_checklist_events k
    WHERE k.is_complete
      AND k.occurred_at >= p_from AND k.occurred_at < p_to
      AND (p_board_id IS NULL OR k.board_id = p_board_id)
    GROUP BY k.user_id
  ),
  cur AS (
    SELECT m.user_id, count(DISTINCT m.card_id) AS cards
    FROM analytics.v_card_members m
    JOIN analytics.v_cards vc ON vc.card_id = m.card_id
    WHERE NOT vc.is_closed
      AND (p_board_id IS NULL OR vc.board_id = p_board_id)
    GROUP BY m.user_id
  )
  SELECT u.id,
         u.username,
         u.display_name,
         COALESCE(comp.cards, 0),
         COALESCE(comp.events, 0),
         COALESCE(cmt.comments, 0),
         COALESCE(cmt.cards, 0),
         COALESCE(crt.cards, 0),
         COALESCE(chk.items, 0),
         COALESCE(cur.cards, 0)
  FROM analytics.v_users u
  LEFT JOIN comp ON comp.user_id = u.id
  LEFT JOIN cmt  ON cmt.user_id  = u.id
  LEFT JOIN crt  ON crt.user_id  = u.id
  LEFT JOIN chk  ON chk.user_id  = u.id
  LEFT JOIN cur  ON cur.user_id  = u.id
  WHERE NOT u.is_deactivated
  ORDER BY 4 DESC, 6 DESC, 2;
$$;

-- ------------------------------------------- comments for a user/period
CREATE OR REPLACE FUNCTION analytics.report_comments(
  p_from     timestamptz,
  p_to       timestamptz,
  p_user_id  bigint DEFAULT NULL,
  p_board_id bigint DEFAULT NULL
)
RETURNS TABLE (
  occurred_at  timestamptz,
  display_name text,
  board_name   text,
  card_name    text,
  source       text,
  comment_text text
)
LANGUAGE sql STABLE
AS $$
  SELECT c.occurred_at, c.display_name, c.board_name, c.card_name, c.source, c.comment_text
  FROM analytics.v_comments c
  WHERE c.occurred_at >= p_from AND c.occurred_at < p_to
    AND (p_user_id  IS NULL OR c.user_id  = p_user_id)
    AND (p_board_id IS NULL OR c.board_id = p_board_id)
  ORDER BY c.occurred_at;
$$;

-- ------------------------------------------------------------- privileges
GRANT USAGE ON SCHEMA analytics TO planka_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO planka_ro;
GRANT EXECUTE ON FUNCTION analytics.report_users(timestamptz, timestamptz, bigint) TO planka_ro;
GRANT EXECUTE ON FUNCTION analytics.report_comments(timestamptz, timestamptz, bigint, bigint) TO planka_ro;

'use strict';
// Completion definitions/rules are config-driven (config.completionRules / docs/business_rules.md). v2 source: analytics.v_completion_events_v2.

const { naiveUtcToIst, timestamptzToIst, naiveUtcAsTimestamptz } = require('./sqltime');

/**
 * Fixed query catalogue.
 *
 * Every query takes the same six positional parameters so nothing about the SQL
 * is ever generated from a question:
 *   $1 from   timestamptz | null
 *   $2 to     timestamptz | null
 *   $3 board  bigint      | null
 *   $4 user   bigint      | null
 *   $5 n      int          (day threshold, default 7)
 *   $6 text   text         (search needle, default '')
 *
 * The model may only choose an id and supply filter values. It never writes SQL.
 */

const Q = (id, group, title, example, sql) => ({ id, group, title, example, sql });

const catalog = [
  // ---------------------------------------------------------------- A. now
  Q('A1', 'Current state', 'Open cards per list (excl. archive)', 'How many open cards are in each list right now?',
    `SELECT vc.board_name, vc.list_name, count(*) AS cards
       FROM analytics.v_cards vc
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
      GROUP BY vc.board_name, vc.list_name
      ORDER BY vc.board_name, cards DESC`),

  Q('A2', 'Current state', 'Board summary', 'Give me a summary of every board',
    `SELECT b.board_name,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id
                AND lower(coalesce(c.list_name,'')) NOT IN ('archive','archived')
                AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = c.list_id AND vl.list_type <> 'trash')) AS cards_not_archived,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id
                AND (lower(coalesce(c.list_name,'')) IN ('archive','archived')
                     OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = c.list_id))) AS archived_cards,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id
                AND lower(coalesce(c.list_name,'')) IN ('archive','archived'))       AS archived_in_archive_list,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id
                AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = c.list_id)) AS archived_internal_system,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id AND NOT c.is_closed AND c.is_overdue
                AND lower(coalesce(c.list_name,'')) NOT IN ('done','daily-completed-tasks','archive','archived','on hold tasks')
                AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = c.list_id AND vl.list_type <> 'trash')) AS overdue_cards,
            (SELECT count(DISTINCT m.user_id) FROM analytics.v_card_members m
               JOIN analytics.v_cards c ON c.card_id = m.card_id
              WHERE c.board_id = b.board_id AND NOT c.is_closed
                AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = c.list_id AND vl.list_type <> 'trash')) AS people_assigned
       FROM analytics.v_boards b
      ORDER BY b.board_name`),

  Q('A3', 'Current state', 'Open cards per person', 'How many open cards does each person have?',
    `SELECT u.display_name, vc.board_name, count(DISTINCT vc.card_id) AS open_cards
       FROM analytics.v_card_members m
       JOIN analytics.v_users u  ON u.id = m.user_id
       JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id   = $4)
      GROUP BY 1, 2
      ORDER BY 3 DESC`),

  Q('A4', 'Current state', 'Unassigned open cards', 'Which open cards have nobody assigned?',
    `SELECT vc.board_name, vc.list_name, vc.card_name, vc.created_at::date AS created
       FROM analytics.v_cards vc
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
        AND NOT EXISTS (SELECT 1 FROM analytics.v_card_members m WHERE m.card_id = vc.card_id)
        AND ($3::bigint IS NULL OR vc.board_id = $3)
      ORDER BY vc.created_at`),

  Q('A5', 'Current state', 'Overdue cards', 'Which cards are overdue?',
    `SELECT vc.card_id,
            vc.card_name,
            vc.list_name,
            COALESCE(NULLIF(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name), ''), 'Unassigned') AS members,
            vc.due_date::date AS due,
            (CURRENT_DATE - vc.due_date::date)::int AS days_overdue
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u        ON u.id = m.user_id
      WHERE NOT vc.is_closed
        AND vc.due_date IS NOT NULL
        AND vc.due_date < now()
        AND COALESCE(vc.is_due_completed, false) = false
        AND lower(coalesce(vc.list_name,'')) NOT IN ('done','daily-completed-tasks','archive','archived')
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR EXISTS (SELECT 1 FROM analytics.v_card_members m2 WHERE m2.card_id = vc.card_id AND m2.user_id = $4))
      GROUP BY vc.card_id, vc.card_name, vc.list_name, vc.due_date
      ORDER BY vc.due_date ASC, vc.card_name ASC`),

  Q('A6', 'Current state', 'Cards stuck in a list', 'Which cards have been in a list longer than 7 days?',
    `SELECT vc.card_id,
            vc.card_name,
            vc.list_name,
            COALESCE(NULLIF(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name), ''), 'Unassigned') AS members,
            vc.days_in_list::int AS days_in_list
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u        ON u.id = m.user_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(trim(coalesce(vc.list_name,''))) IN ('to do','doing','on hold tasks','tasks daily')
        AND vc.days_in_list >= $5::int
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR EXISTS (
              SELECT 1 FROM analytics.v_card_members m2
               WHERE m2.card_id = vc.card_id AND m2.user_id = $4))
      GROUP BY vc.card_id, vc.card_name, vc.list_name, vc.days_in_list
      ORDER BY vc.days_in_list DESC, vc.card_name ASC`),

  Q('A7', 'Current state', 'Archive contents', 'How many cards are in the archive?',
    `SELECT vc.board_name, count(*) AS archived_cards,
            min(vc.list_changed_at)::date AS oldest, max(vc.list_changed_at)::date AS newest
       FROM analytics.v_cards vc
      WHERE lower(coalesce(vc.list_name,'')) IN ('archive','archived')
         OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('A8', 'Current state', 'Quiet cards', 'Which cards have had no activity for 14 days?',
    `SELECT vc.card_name, vc.list_name, vc.updated_at::date AS last_update,
            (now()::date - vc.updated_at::date) AS days_quiet
       FROM analytics.v_cards vc
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ${naiveUtcAsTimestamptz('vc.updated_at')} < now() - ($5::int * interval '1 day')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
      ORDER BY vc.updated_at`),

  Q('A9', 'Current state', 'Workload by list', 'What is each person working on right now?',
    `SELECT u.display_name, vc.list_name, count(DISTINCT vc.card_id) AS cards
       FROM analytics.v_card_members m
       JOIN analytics.v_users u  ON u.id = m.user_id
       JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
      GROUP BY 1, 2
      ORDER BY 1, 3 DESC`),

  Q('A10', 'Current state', 'Find a card', 'Find the card called onboarding script',
    `SELECT vc.board_name, vc.list_name, vc.card_name, vc.due_date::date AS due, vc.is_closed
       FROM analytics.v_cards vc
      WHERE ($6::text = '' OR vc.card_name ILIKE '%' || $6 || '%')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
      ORDER BY vc.card_name
      LIMIT 50`),

  Q('A11', 'Current state', 'Total cards', 'How many cards in total?',
    `SELECT count(*) FILTER (WHERE lower(coalesce(list_name,'')) NOT IN ('archive','archived')
              AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id AND vl.list_type <> 'trash')) AS cards_not_archived,
            count(*) FILTER (WHERE lower(coalesce(list_name,'')) IN ('archive','archived')
              OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS archived_cards,
            count(*) FILTER (WHERE lower(coalesce(list_name,'')) IN ('archive','archived')) AS archived_in_archive_list,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS archived_internal_system
       FROM analytics.v_cards
      WHERE ($3::bigint IS NULL OR board_id = $3)
        AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = v_cards.list_id AND vlt.list_type = 'trash')`),

  Q('LC1', 'Current state', 'Comments in a list', 'Comments on cards in Tasks daily.',
    `-- handled by answer.js (list-level comment lookup, no SQL template)`,
    { adminOnly:false, exposesMemberData:false, isTrend:false, certified:true, intentType:'list_comment_lookup', defaultOrder:'newest first' }),

  Q('L1', 'Current state', 'List/count cards in a specific list', 'List all the cards in Doing',
    `SELECT vc.card_id,
            vc.card_name AS title,
            COALESCE(string_agg(DISTINCT vu.display_name, ', ' ORDER BY vu.display_name), 'Unassigned') AS members,
            to_char(${naiveUtcToIst('vc.due_date')}, 'YYYY-MM-DD') AS due_date,
            to_char(${naiveUtcToIst('vc.list_changed_at')}, 'YYYY-MM-DD HH24:MI') AS last_moved_ist
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members vcm ON vcm.card_id = vc.card_id
       LEFT JOIN analytics.v_users vu ON vu.id = vcm.user_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(trim(vc.list_name)) = lower(trim($6::text))
      GROUP BY vc.card_id, vc.card_name, vc.due_date, vc.list_changed_at
      ORDER BY vc.list_changed_at DESC NULLS LAST, vc.card_name ASC`),

  Q('A12', 'Current state', 'Cards on hold', 'Which cards are on hold?',
    `SELECT vc.board_name, vc.list_name, vc.card_name, vc.due_date::date AS due,
            COALESCE(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name)
                     FILTER (WHERE u.display_name IS NOT NULL), '(Unassigned)') AS assignee
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u        ON u.id = m.user_id
      WHERE NOT vc.is_closed
        AND lower(coalesce(vc.list_name,'')) LIKE 'on hold%'
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR EXISTS (
              SELECT 1 FROM analytics.v_card_members mm
               WHERE mm.card_id = vc.card_id AND mm.user_id = $4))
      GROUP BY vc.board_name, vc.list_name, vc.card_name, vc.due_date
      ORDER BY vc.card_name`),

  Q('A13', 'Current state', 'Working on now (Doing)', 'What is each person working on now?',
    `SELECT COALESCE(u.display_name, '(Unassigned)') AS display_name,
            vc.board_name, vc.list_name, vc.card_name, vc.due_date::date AS due
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u        ON u.id = m.user_id
      WHERE NOT vc.is_closed
        AND lower(coalesce(vc.list_name,'')) = 'doing'
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id = $4 OR ($4 IS NULL AND m.user_id IS NULL) OR ($4 IS NULL AND u.id IS NOT NULL))
      ORDER BY (CASE WHEN u.display_name IS NULL THEN 1 ELSE 0 END), u.display_name NULLS LAST, vc.card_name`),

  // -------------------------------------------------------- B. completions
  Q('B1', 'Completed work', 'Completed cards in a period', 'Which cards were completed in November?',
    `SELECT e.occurred_at::date AS completed_on, e.display_name, e.card_name,
            e.to_list AS completed_into, e.source
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      ORDER BY e.occurred_at DESC`),

  Q('B2', 'Completed work', 'Completed tasks per person (credited to assigned members)', 'How many tasks did each person complete in November?',
    `SELECT u.display_name AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS tasks_completed
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC, 1`),

  Q('B9', 'Completed work', 'Completed cards per person (moved to Done by)', 'Who moved cards to Done last month?',
    `SELECT e.display_name AS moved_to_done_by,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed,
            count(*)                                                 AS completion_events
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC, 3 DESC`),

  Q('B10', 'Completed work', 'Completed cards (mover and assignee)', 'Completed tasks in November mover and assignee',
    `SELECT e.display_name AS moved_to_done_by,
            string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name) AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed,
            count(*)                                                 AS completion_events
       FROM analytics.v_completion_events e
       LEFT JOIN analytics.v_card_members m ON m.card_id = e.card_id
       LEFT JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 3 DESC, 4 DESC`),

  Q('B3', 'Completed work', 'Top completer (credited to assigned members)', 'Who completed the most tasks in November?',
    `SELECT u.display_name AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS tasks_completed
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC, 1
      LIMIT 1`),

  Q('B4', 'Completed work', 'Completions over time', 'Show the completion trend by month',
    `SELECT date_trunc('month', e.occurred_at)::date AS month, count(*) AS completion_events,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 1`),

  Q('B5', 'Completed work', 'Completions per month per person (credited to assigned members)', 'Month by month, who completed what?',
    `SELECT date_trunc('month', e.occurred_at)::date AS month, u.display_name AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS tasks_completed
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id  = $4)
      GROUP BY 1, 2
      ORDER BY 1 DESC, 3 DESC, 2`),

  Q('B11', 'Completed work', 'Completed cards (distinct count)', 'How many cards were completed this week?',
    `SELECT count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS distinct_cards_completed,
            count(*) AS completion_events
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)`),

  Q('B6', 'Completed work', 'Where cards were completed', 'Were cards completed into Done or Daily-completed-tasks?',
    `SELECT e.to_list AS completed_into, count(*) AS completion_events,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('B7', 'Completed work', 'Completed then reopened', 'Which cards were completed and then reopened?',
    `WITH done AS (
       SELECT COALESCE(e.card_id::text, e.card_ext_id) AS ck, e.card_name,
              e.display_name, e.occurred_at
         FROM analytics.v_completion_events e
        WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
          AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
          AND ($3::bigint IS NULL OR e.board_id = $3)
          AND ($4::bigint IS NULL OR e.user_id  = $4)
     ), re AS (
       SELECT COALESCE(ev.card_id::text, ev.card_ext_id) AS ck, ev.occurred_at
         FROM analytics.v_events ev
        WHERE ev.event_type = 'move' AND NOT ev.is_excluded
          AND ev.from_list IN ('Done','Daily-completed-tasks')
          AND ev.to_list NOT IN ('Done','Daily-completed-tasks','Archived','Archive')
     )
     SELECT d.card_name, d.display_name,
            d.occurred_at::date AS completed_on, min(r.occurred_at)::date AS reopened_on
       FROM done d
       JOIN re r ON r.ck = d.ck AND r.occurred_at > d.occurred_at
      GROUP BY 1, 2, 3
      ORDER BY 4 DESC`),

  Q('B8', 'Completed work', 'Average days Doing to Done', 'How long do tasks take from Doing to Done?',
    `WITH m AS (
       SELECT COALESCE(ev.card_id::text, ev.card_ext_id) AS ck, ev.occurred_at, ev.to_list
         FROM analytics.v_events ev
        WHERE ev.event_type = 'move' AND NOT ev.is_excluded
          AND ($1::timestamptz IS NULL OR ev.occurred_at >= $1)
          AND ($2::timestamptz IS NULL OR ev.occurred_at <  $2)
          AND ($3::bigint IS NULL OR ev.board_id = $3)
          AND ($4::bigint IS NULL OR ev.user_id  = $4)
     ), steps AS (
       SELECT ck, occurred_at, to_list,
              lag(to_list)   OVER (PARTITION BY ck ORDER BY occurred_at) AS prev_to,
              lag(occurred_at) OVER (PARTITION BY ck ORDER BY occurred_at) AS prev_at
         FROM m
     )
     SELECT round(avg(extract(epoch FROM (occurred_at - prev_at)) / 86400)::numeric, 1) AS avg_days,
            count(*) AS cycles
       FROM steps
      WHERE prev_to = 'Doing' AND to_list IN ('Done','Daily-completed-tasks')`),

  // ------------------------------------------------------------ C. comments
  Q('C1', 'Comments', 'Comments per person', 'How many comments did each person write in November?',
    `SELECT c.display_name, count(*) AS comments
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('C2', 'Comments', 'Distinct cards commented', 'How many different cards did each person comment on?',
    `SELECT c.display_name,
            count(DISTINCT COALESCE(c.card_id::text, c.card_ext_id)) AS cards_commented
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('C3', 'Comments', 'Top commenter', 'Who commented the most in November?',
    `SELECT c.display_name, count(*) AS comments
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 1`),

  Q('C4', 'Comments', 'Comment text', 'Show me the comments with their text',
    `SELECT c.occurred_at::date AS day, c.display_name, c.board_name, c.card_name,
            c.source, c.era_label, c.comment_text
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      ORDER BY c.occurred_at`),

  Q('C5', 'Comments', 'Comments per card', 'Which cards have the most comments?',
    `SELECT c.card_name, c.board_name, count(*) AS comments,
            count(DISTINCT c.display_name) AS people
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      GROUP BY 1, 2
      ORDER BY 3 DESC`),

  Q('C6', 'Comments', 'Comment trend by month', 'Show the comment trend by month',
    `SELECT date_trunc('month', c.occurred_at)::date AS month, c.display_name, count(*) AS comments
       FROM analytics.v_comments_effective c
      WHERE ($1::timestamptz IS NULL OR c.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR c.occurred_at <  $2)
        AND ($3::bigint IS NULL OR c.board_id = $3)
        AND ($4::bigint IS NULL OR c.user_id  = $4)
      GROUP BY 1, 2
      ORDER BY 1 DESC, 3 DESC`),

  // --------------------------------------------------- D. creation / people
  Q('D1', 'Cards created', 'Cards created per person', 'Who created the most cards in November?',
    `SELECT e.display_name, count(*) AS cards_created
       FROM analytics.v_events e
      WHERE e.event_type = 'create'
        AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('D2', 'Cards created', 'Top creator', 'Who created the most cards?',
    `SELECT e.display_name, count(*) AS cards_created
       FROM analytics.v_events e
      WHERE e.event_type = 'create'
        AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 1`),

  Q('D3', 'Cards created', 'Creation trend by month', 'How many cards were created each month?',
    `SELECT date_trunc('month', e.occurred_at)::date AS month, count(*) AS cards_created
       FROM analytics.v_events e
      WHERE e.event_type = 'create'
        AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
      GROUP BY 1
      ORDER BY 1`),

  Q('D4', 'Cards created', 'Who is assigned what', 'Show me every card assigned to a person',
    `SELECT u.display_name, vc.board_name, vc.list_name, vc.card_name
       FROM analytics.v_card_members m
       JOIN analytics.v_users u  ON u.id = m.user_id
       JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id   = $4)
      ORDER BY 1, 2, 4`),

  Q('D8', 'Cards created', 'Latest card created', 'What is the latest card created?',
    `SELECT vc.card_name, vc.board_name, vc.list_name,
            to_char(${timestamptzToIst('vc.effective_created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
            vc.age_basis,
            vc.creator_name,
            COALESCE(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name) FILTER (WHERE u.display_name IS NOT NULL), '(Unassigned)') AS assigned_to,
            CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u ON u.id = m.user_id
      WHERE EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id = $4)
      GROUP BY vc.card_id, vc.card_name, vc.board_name, vc.list_name, vc.effective_created_at, vc.age_basis, vc.creator_name, vc.is_closed
      ORDER BY vc.effective_created_at DESC NULLS LAST
      LIMIT 1`),

  Q('D9', 'Cards created', 'Oldest and newest card', 'Which card was made first and which is latest?',
    `WITH ranked AS (
       SELECT vc.card_name, vc.board_name, vc.list_name,
              to_char(${timestamptzToIst('vc.effective_created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
              vc.age_basis, vc.creator_name,
              COALESCE(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name) FILTER (WHERE u.display_name IS NOT NULL), '(Unassigned)') AS assigned_to,
              CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status,
              vc.effective_created_at
         FROM analytics.v_cards vc
         LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
         LEFT JOIN analytics.v_users u ON u.id = m.user_id
        WHERE EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
          AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
          AND ($3::bigint IS NULL OR vc.board_id = $3)
        GROUP BY vc.card_id, vc.card_name, vc.board_name, vc.list_name, vc.effective_created_at, vc.age_basis, vc.creator_name, vc.is_closed
     )
     (SELECT 'oldest (first created)' AS which, card_name, board_name, list_name, created_ist, age_basis, creator_name, assigned_to, status
        FROM ranked ORDER BY effective_created_at ASC NULLS LAST LIMIT 1)
     UNION ALL
     (SELECT 'newest (latest created)' AS which, card_name, board_name, list_name, created_ist, age_basis, creator_name, assigned_to, status
        FROM ranked ORDER BY effective_created_at DESC NULLS LAST LIMIT 1)`),

  Q('D5', 'Cards created', 'Assignment changes', 'How many times did people assign or unassign cards?',
    `SELECT e.display_name,
            count(*) FILTER (WHERE e.event_type = 'assign')   AS assignments,
            count(*) FILTER (WHERE e.event_type = 'unassign') AS removals
       FROM analytics.v_events e
      WHERE e.event_type IN ('assign','unassign')
        AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  // ---------------------------------------------------------- E. checklists
  Q('E1', 'Checklists', 'Checklist items completed', 'How many checklist items did each person finish?',
    `SELECT k.display_name, count(*) AS items_completed
       FROM analytics.v_checklist_events k
      WHERE k.is_complete
        AND ($1::timestamptz IS NULL OR k.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR k.occurred_at <  $2)
        AND ($3::bigint IS NULL OR k.board_id = $3)
        AND ($4::bigint IS NULL OR k.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC`),

  Q('E2', 'Checklists', 'Checklist rate per card', 'How complete is each card checklist?',
    `SELECT t.card_name,
            count(*) AS items,
            count(*) FILTER (WHERE t.is_completed) AS done,
            round(100.0 * count(*) FILTER (WHERE t.is_completed) / count(*), 0) AS percent_done
       FROM analytics.v_tasks t
      WHERE ($3::bigint IS NULL OR t.board_id = $3)
      GROUP BY 1
      ORDER BY percent_done, items DESC`),

  Q('E3', 'Checklists', 'Top checklist completer', 'Who completed the most checklist items?',
    `SELECT k.display_name, count(*) AS items_completed
       FROM analytics.v_checklist_events k
      WHERE k.is_complete
        AND ($1::timestamptz IS NULL OR k.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR k.occurred_at <  $2)
        AND ($3::bigint IS NULL OR k.board_id = $3)
        AND ($4::bigint IS NULL OR k.user_id  = $4)
      GROUP BY 1
      ORDER BY 2 DESC
      LIMIT 1`),

  Q('E4', 'Checklists', 'Outstanding checklist items', 'Which checklist items are still open?',
    `SELECT t.card_name, t.task_list_name, t.task_name, t.assignee_name
       FROM analytics.v_tasks t
      WHERE NOT t.is_completed
        AND ($3::bigint IS NULL OR t.board_id = $3)
        AND ($4::bigint IS NULL OR t.assignee_user_id = $4)
      ORDER BY 1, 2`),

  // -------------------------------------------------------------- F. reports
  Q('F1', 'Reports', 'Full report for one person', 'Give me the full monthly report for Ashish',
    `SELECT * FROM analytics.report_users($1::timestamptz, $2::timestamptz, $3::bigint)
      WHERE ($4::bigint IS NULL OR user_id = $4)`),

  Q('F2', 'Reports', 'Full report for every board', 'Give me a full report for every board',
    `SELECT b.board_name,
            (SELECT count(*) FROM analytics.v_cards c
              WHERE c.board_id = b.board_id AND NOT c.is_closed)                       AS open_cards,
            (SELECT count(*) FROM analytics.v_completion_events e
              WHERE e.board_id = b.board_id
                AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
                AND ($2::timestamptz IS NULL OR e.occurred_at <  $2))                  AS completions,
            (SELECT count(*) FROM analytics.v_comments_effective cm
              WHERE cm.board_id = b.board_id
                AND ($1::timestamptz IS NULL OR cm.occurred_at >= $1)
                AND ($2::timestamptz IS NULL OR cm.occurred_at <  $2))                 AS comments,
            (SELECT count(*) FROM analytics.v_events ev
              WHERE ev.board_id = b.board_id AND ev.event_type = 'create'
                AND ($1::timestamptz IS NULL OR ev.occurred_at >= $1)
                AND ($2::timestamptz IS NULL OR ev.occurred_at <  $2))                 AS cards_created
       FROM analytics.v_boards b
      ORDER BY b.board_name`),

  Q('F3', 'Reports', 'Compare boards per month', 'Compare boards month by month',
    `SELECT date_trunc('month', e.occurred_at)::date AS month, e.board_name,
            count(*) AS completion_events,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed
       FROM analytics.v_completion_events e
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
      GROUP BY 1, 2
      ORDER BY 1 DESC, 2`),

  Q('F4', 'Reports', 'Person activity timeline', 'Show me everything Ashish did',
    `SELECT e.occurred_at, e.event_type, e.board_name, e.card_name,
            e.from_list, e.to_list, e.source
       FROM analytics.v_events e
      WHERE NOT e.is_excluded
        AND ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR e.user_id  = $4)
      ORDER BY e.occurred_at DESC
      LIMIT 300`),

  Q('D7', 'Cards created', 'Cards created in period', 'Which cards were created today?',
    `SELECT vc.board_name, vc.card_name, vc.list_name,
            to_char(${timestamptzToIst('vc.effective_created_at')},'YYYY-MM-DD HH24:MI') AS created_at_ist,
            vc.creator_name,
            COALESCE(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name) FILTER (WHERE u.display_name IS NOT NULL), '(Unassigned)') AS assigned_members
       FROM analytics.v_cards vc
       LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
       LEFT JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR vc.effective_created_at >= $1)
        AND ($2::timestamptz IS NULL OR vc.effective_created_at <  $2)
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND ($4::bigint IS NULL OR vc.creator_user_id = $4)
        AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = vc.list_id AND vlt.list_type = 'trash')
      GROUP BY vc.board_name, vc.card_name, vc.list_name, vc.effective_created_at, vc.creator_name
      ORDER BY vc.effective_created_at DESC NULLS LAST`),

  Q('D6', 'Daily tasks', 'Daily tasks auto-moved', 'How many daily tasks were auto-moved?',
    `SELECT vc.board_name, vc.card_name, vc.list_name,
            (${naiveUtcToIst('vc.list_changed_at')})::date AS moved_date_ist,
            to_char(${naiveUtcToIst('vc.list_changed_at')},'HH24:MI:SS') AS moved_time_ist,
            CASE WHEN to_char(${naiveUtcToIst('vc.list_changed_at')},'HH24:MI') BETWEEN '19:55' AND '20:10'
                 THEN 'likely_auto_move_script' ELSE 'manual_or_other' END AS move_type
       FROM analytics.v_cards vc
      WHERE lower(coalesce(vc.list_name,'')) = 'daily-completed-tasks'
        AND vc.list_changed_at IS NOT NULL
        AND ($1::timestamptz IS NULL OR ${naiveUtcAsTimestamptz('vc.list_changed_at')} >= $1)
        AND ($2::timestamptz IS NULL OR ${naiveUtcAsTimestamptz('vc.list_changed_at')} <  $2)
        AND ($3::bigint IS NULL OR vc.board_id = $3)
        AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = vc.list_id AND vlt.list_type = 'trash')
      ORDER BY vc.list_changed_at DESC`),

  // ------------------------------------------------- performance reports (certified)
  Q('R1', 'Reports', 'Monthly completed per person (assigned credit)', 'Tasks completed per user this month',
    `SELECT u.display_name AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS distinct_cards_completed,
            count(*) AS completion_events
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id = $4)
      GROUP BY 1
      ORDER BY 2 DESC, 1`),

  Q('R2', 'Reports', 'Quarterly completed per person (monthly breakdown)', 'Quarterly report',
    `SELECT u.display_name AS assigned_to,
            to_char(date_trunc('month', ${timestamptzToIst('e.occurred_at')}), 'YYYY-MM') AS month,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS distinct_cards_completed
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id = $4)
      GROUP BY 1, 2
      ORDER BY 2, 3 DESC, 1`),

  Q('R3', 'Reports', 'Top 3 by completed cards (assigned credit)', 'Best performer of the quarter',
    `SELECT u.display_name AS assigned_to,
            count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS distinct_cards_completed,
            count(*) AS completion_events
       FROM analytics.v_completion_events e
       JOIN analytics.v_card_members m ON m.card_id = e.card_id
       JOIN analytics.v_users u ON u.id = m.user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR m.user_id = $4)
      GROUP BY 1
      ORDER BY 2 DESC, 1`),

  // ---------------------------------------------------------------- G. meta
  Q('G1', 'About the data', 'Data coverage', 'How far back does the data go?',
    `SELECT * FROM analytics.v_coverage`),

  Q('G2', 'About the data', 'Data quality checks', 'How reliable is the data?',
    `SELECT * FROM analytics.v_reconciliation`),

  Q('G3', 'People', 'Users in Planka', 'How many users are in Planka?',
    `SELECT u.display_name, u.username, u.role,
            CASE WHEN u.is_deactivated THEN 'deactivated' ELSE 'active' END AS status,
            count(DISTINCT m.card_id) FILTER (WHERE vc.is_closed = false
              AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
              AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')) AS open_assigned_cards
       FROM analytics.v_users u
       LEFT JOIN analytics.v_card_members m ON m.user_id = u.id
       LEFT JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      GROUP BY u.display_name, u.username, u.role, u.is_deactivated
      ORDER BY u.is_deactivated, open_assigned_cards DESC, u.display_name`),

  Q('G4', 'People', 'Board count', 'How many boards are in Planka?',
    `SELECT count(*) AS board_count, string_agg(board_name, ', ' ORDER BY board_name) AS boards
       FROM analytics.v_boards`),

  Q('G5', 'People', 'Project count', 'How many projects are in Planka?',
    `SELECT count(DISTINCT project_name) AS project_count,
            string_agg(DISTINCT project_name, ', ' ORDER BY project_name) AS projects
       FROM analytics.v_boards`),

  // ---------------------------------------------------------------- T. ticket lookup (Phase 7)
  Q('T1', 'Ticket lookup', 'Ticket lookup (details/comments/history)', 'ticket lookup "pbx server updation"',
    `SELECT vc.card_id, vc.board_name, vc.card_name, vc.list_name,
            to_char(${naiveUtcToIst('vc.due_date')},'YYYY-MM-DD') AS due_ist,
            CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status
       FROM analytics.v_cards vc
      WHERE vc.card_name ILIKE '%' || $6 || '%'
      ORDER BY vc.list_changed_at DESC NULLS LAST
      LIMIT 20`),
];

const byId = new Map(catalog.map((q) => [q.id, q]));

module.exports = { catalog, byId };

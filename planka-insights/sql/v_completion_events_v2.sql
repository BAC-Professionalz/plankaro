-- analytics.v_completion_events_v2 (BUILT SIDE-BY-SIDE; NOT WIRED TO INTENTS/REPORTS)
-- Purpose: completion-event source of truth per docs/business_rules.md v2026-12-09.
-- Rules: first arrival in Done/Daily-completed-tasks on/after 2026-12-01 00:00:00 IST
-- (2026-11-30T18:30:00Z). Source = manual (moveCard action), script (DB-evidence signature),
-- created_in_list (createCard in completed list). Reopen keeps first completion.
-- Credit/members NOT baked in (apply at query time via card_membership).
-- Unattributed rows are exposed but MUST be excluded by query layer unless
-- count_unattributed_moves=true (config default false).
-- Archive move is never a completion. Cards with no completion event = archived completion date unknown (separate query).

DROP VIEW IF EXISTS analytics.v_completion_events_v2;
CREATE VIEW analytics.v_completion_events_v2 AS
WITH floor AS (
  SELECT timestamptz '2026-11-30T18:30:00Z' AS floor_utc  -- 2026-12-01 00:00:00 IST
),
board_lists AS (
  SELECT l.id, l.board_id, l.name, lower(l.name) AS lname, l.type
  FROM list l
),
/* Manual: moveCard action into a completed list (Planka action row exists). */
manual_arrivals AS (
  SELECT
    a.card_id,
    (a.created_at AT TIME ZONE 'UTC') AS completed_at_utc,
    NULLIF(a.data->'fromList'->>'name','') AS from_list,
    NULLIF(a.data->'toList'->>'name','')  AS to_list,
    a.user_id,
    u.name AS display_name,
    'manual'::text AS source,
    'moveCard action row'::text AS source_note
  FROM action a
  JOIN floor f ON TRUE
  LEFT JOIN user_account u ON u.id = a.user_id
  WHERE a.type = 'moveCard'
    AND lower(coalesce(a.data->'toList'->>'name','')) IN ('done','daily-completed-tasks')
    AND (a.created_at AT TIME ZONE 'UTC') >= f.floor_utc
),
/* Created directly in a completed list. */
created_in_list_arrivals AS (
  SELECT
    a.card_id,
    (a.created_at AT TIME ZONE 'UTC') AS completed_at_utc,
    NULL::text AS from_list,
    NULLIF(a.data->'list'->>'name','') AS to_list,
    a.user_id,
    u.name AS display_name,
    'created_in_list'::text AS source,
    'createCard in completed list'::text AS source_note
  FROM action a
  JOIN floor f ON TRUE
  LEFT JOIN user_account u ON u.id = a.user_id
  WHERE a.type = 'createCard'
    AND lower(coalesce(a.data->'list'->>'name','')) IN ('done','daily-completed-tasks')
    AND (a.created_at AT TIME ZONE 'UTC') >= f.floor_utc
),
/* No-action candidates: card currently in a completed list, no moveCard action explaining this arrival,
   and not created in that completed list. Script signature is DB-evidence only:
   - to_list is Daily-completed-tasks (nightly script target)
   - list_changed_at has sub-millisecond precision (script now() microseconds; Planka writes ms precision)
   - no matching moveCard action row exists for this card's arrival into a completed list
   - not a createCard in that completed list
   Evidence (2026-12-10, read-only, all cards): 25/25 known script-moved cards sub-ms & no moveCard;
   0/4 moveCard-action cards sub-ms; no other sub-ms cards in DB. Risk: ~1/1000 genuine now() lands on ms boundary (false negative -> unattributed).
   run_group = same-second cluster (display/note only; not the signature). */
no_action_candidates AS (
  SELECT
    c.id AS card_id,
    c.board_id,
    (c.list_changed_at AT TIME ZONE 'UTC') AS completed_at_utc,
    c.list_changed_at AS list_changed_at_raw,
    l.name AS to_list,
    lower(l.name) AS to_lname,
    (floor(extract(microseconds from c.list_changed_at))::bigint % 1000) <> 0 AS sub_ms,
    date_trunc('second', c.list_changed_at AT TIME ZONE 'UTC') AS run_group_utc
  FROM card c
  JOIN board_lists l ON l.id = c.list_id
  JOIN floor f ON TRUE
  WHERE lower(l.name) IN ('done', 'daily-completed-tasks')
    AND c.list_changed_at IS NOT NULL
    AND (c.list_changed_at AT TIME ZONE 'UTC') >= f.floor_utc
    -- exclude if a moveCard action explains this same arrival (same card, to completed list, near same time)
    AND NOT EXISTS (
      SELECT 1 FROM action a
      WHERE a.card_id = c.id AND a.type = 'moveCard'
        AND lower(coalesce(a.data->'toList'->>'name','')) IN ('done','daily-completed-tasks')
        AND abs(extract(epoch from ((a.created_at AT TIME ZONE 'UTC') - (c.list_changed_at AT TIME ZONE 'UTC')))) <= 120
    )
    -- exclude if card was created directly in this completed list
    AND NOT EXISTS (
      SELECT 1 FROM action a
      WHERE a.card_id = c.id AND a.type = 'createCard'
        AND lower(coalesce(a.data->'list'->>'name','')) IN ('done','daily-completed-tasks')
    )
),
no_action_classified AS (
  SELECT
    n.card_id,
    n.completed_at_utc,
    NULL::text AS from_list,
    n.to_list,
    NULL::bigint AS user_id,
    NULL::text AS display_name,
    CASE
      WHEN n.to_lname = 'daily-completed-tasks' AND n.sub_ms THEN 'script'
      ELSE 'unattributed'
    END AS source,
    CASE
      WHEN n.to_lname = 'daily-completed-tasks' AND n.sub_ms THEN 'subms_no_move_no_create_in_list; nightly script signature (DB evidence)'
      WHEN n.to_lname = 'daily-completed-tasks' AND NOT n.sub_ms THEN 'no_action_no_move_no_create_ms_precision'
      ELSE 'no_action_no_move_no_create_in_done_or_other'
    END AS source_note,
    n.run_group_utc
  FROM no_action_candidates n
),
all_arrivals AS (
  SELECT card_id, completed_at_utc, from_list, to_list, user_id, display_name, source, source_note,
         date_trunc('second', completed_at_utc) AS run_group_utc
  FROM manual_arrivals
  UNION ALL
  SELECT card_id, completed_at_utc, from_list, to_list, user_id, display_name, source, source_note,
         date_trunc('second', completed_at_utc) AS run_group_utc
  FROM created_in_list_arrivals
  UNION ALL
  SELECT card_id, completed_at_utc, from_list, to_list, user_id, display_name, source, source_note, run_group_utc
  FROM no_action_classified
),
/* Exclude trash-list cards. Internal archive list is excluded by rule at query layer; archive destination is never a completion. */
eligible AS (
  SELECT a.*
  FROM all_arrivals a
  JOIN card c ON c.id = a.card_id
  LEFT JOIN list l ON l.id = c.list_id
  WHERE (l.type IS DISTINCT FROM 'trash')
),
first_completion AS (
  SELECT DISTINCT ON (card_id)
    card_id,
    completed_at_utc,
    from_list,
    to_list,
    user_id,
    display_name,
    source,
    source_note,
    run_group_utc
  FROM eligible
  ORDER BY card_id, completed_at_utc ASC,
    CASE source WHEN 'manual' THEN 0 WHEN 'created_in_list' THEN 1 WHEN 'script' THEN 2 ELSE 3 END ASC
)
SELECT
  fc.card_id,
  fc.completed_at_utc,
  (fc.completed_at_utc AT TIME ZONE 'Asia/Kolkata') AS completed_at_ist,
  to_char((fc.completed_at_utc AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') AS completed_date_ist,
  fc.source,
  fc.source_note,
  to_char(fc.run_group_utc AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS') AS run_group,
  to_char(fc.run_group_utc AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS') AS run_group_ist,
  fc.from_list,
  fc.to_list,
  fc.user_id,
  fc.display_name
FROM first_completion fc;

GRANT SELECT ON analytics.v_completion_events_v2 TO planka_ro;

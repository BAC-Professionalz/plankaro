-- analytics.v_completion_events_v2
-- Purpose: completion-event source of truth per docs/business_rules.md v2026-12-09.
-- Rules: first arrival in Done/Daily-completed-tasks on/after 2026-12-01 00:00:00 IST
-- (2026-11-30T18:30:00Z), AND card must have the "Completed" label.
-- Source = manual (moveCard action), script (DB-evidence signature),
-- created_in_list (createCard in completed list). Reopen keeps first completion.
-- Credit/members NOT baked in (apply at query time via card_membership).
-- Unattributed rows are exposed but MUST be excluded by query layer unless
-- count_unattributed_moves=true (config default false).
-- Archive move is never a completion. Cards with no completion event = archived completion date unknown (separate query).

DROP VIEW IF EXISTS analytics.v_completion_events_v2;
CREATE VIEW analytics.v_completion_events_v2 AS
 WITH floor AS (
         SELECT '2026-11-30 18:30:00+00'::timestamp with time zone AS floor_utc
        ), board_lists AS (
         SELECT l.id,
            l.board_id,
            l.name,
            lower(l.name) AS lname,
            l.type
           FROM list l
        ), manual_arrivals AS (
         SELECT a.card_id,
            (a.created_at AT TIME ZONE 'UTC'::text) AS completed_at_utc,
            NULLIF((a.data -> 'fromList'::text) ->> 'name'::text, ''::text) AS from_list,
            NULLIF((a.data -> 'toList'::text) ->> 'name'::text, ''::text) AS to_list,
            a.user_id,
            u.name AS display_name,
            'manual'::text AS source,
            'moveCard action row'::text AS source_note
           FROM action a
             JOIN floor f ON true
             LEFT JOIN user_account u ON u.id = a.user_id
          WHERE a.type = 'moveCard'::text AND (lower(COALESCE((a.data -> 'toList'::text) ->> 'name'::text, ''::text)) = ANY (ARRAY['done'::text, 'daily-completed-tasks'::text])) AND (a.created_at AT TIME ZONE 'UTC'::text) >= f.floor_utc
        ), created_in_list_arrivals AS (
         SELECT a.card_id,
            (a.created_at AT TIME ZONE 'UTC'::text) AS completed_at_utc,
            NULL::text AS from_list,
            NULLIF((a.data -> 'list'::text) ->> 'name'::text, ''::text) AS to_list,
            a.user_id,
            u.name AS display_name,
            'created_in_list'::text AS source,
            'createCard in completed list'::text AS source_note
           FROM action a
             JOIN floor f ON true
             LEFT JOIN user_account u ON u.id = a.user_id
          WHERE a.type = 'createCard'::text AND (lower(COALESCE((a.data -> 'list'::text) ->> 'name'::text, ''::text)) = ANY (ARRAY['done'::text, 'daily-completed-tasks'::text])) AND (a.created_at AT TIME ZONE 'UTC'::text) >= f.floor_utc
        ), no_action_candidates AS (
         SELECT c.id AS card_id,
            c.board_id,
            (c.list_changed_at AT TIME ZONE 'UTC'::text) AS completed_at_utc,
            c.list_changed_at AS list_changed_at_raw,
            l.name AS to_list,
            lower(l.name) AS to_lname,
            (floor(EXTRACT(microseconds FROM c.list_changed_at))::bigint % 1000::bigint) <> 0 AS sub_ms,
            date_trunc('second'::text, (c.list_changed_at AT TIME ZONE 'UTC'::text)) AS run_group_utc
           FROM card c
             JOIN board_lists l ON l.id = c.list_id
             JOIN floor f ON true
          WHERE (lower(l.name) = ANY (ARRAY['done'::text, 'daily-completed-tasks'::text])) AND c.list_changed_at IS NOT NULL AND (c.list_changed_at AT TIME ZONE 'UTC'::text) >= f.floor_utc AND NOT (EXISTS ( SELECT 1
                   FROM action a
                  WHERE a.card_id = c.id AND a.type = 'moveCard'::text AND (lower(COALESCE((a.data -> 'toList'::text) ->> 'name'::text, ''::text)) = ANY (ARRAY['done'::text, 'daily-completed-tasks'::text])) AND abs(EXTRACT(epoch FROM (a.created_at AT TIME ZONE 'UTC'::text) - (c.list_changed_at AT TIME ZONE 'UTC'::text))) <= 120::numeric)) AND NOT (EXISTS ( SELECT 1
                   FROM action a
                  WHERE a.card_id = c.id AND a.type = 'createCard'::text AND (lower(COALESCE((a.data -> 'list'::text) ->> 'name'::text, ''::text)) = ANY (ARRAY['done'::text, 'daily-completed-tasks'::text]))))
        ), no_action_classified AS (
         SELECT n.card_id,
            n.completed_at_utc,
            NULL::text AS from_list,
            n.to_list,
            NULL::bigint AS user_id,
            NULL::text AS display_name,
                CASE
                    WHEN n.to_lname = 'daily-completed-tasks'::text AND n.sub_ms THEN 'script'::text
                    ELSE 'unattributed'::text
                END AS source,
                CASE
                    WHEN n.to_lname = 'daily-completed-tasks'::text AND n.sub_ms THEN 'subms_no_move_no_create_in_list; nightly script signature (DB evidence)'::text
                    WHEN n.to_lname = 'daily-completed-tasks'::text AND NOT n.sub_ms THEN 'no_action_no_move_no_create_ms_precision'::text
                    ELSE 'no_action_no_move_no_create_in_done_or_other'::text
                END AS source_note,
            n.run_group_utc
           FROM no_action_candidates n
        ), all_arrivals AS (
         SELECT manual_arrivals.card_id,
            manual_arrivals.completed_at_utc,
            manual_arrivals.from_list,
            manual_arrivals.to_list,
            manual_arrivals.user_id,
            manual_arrivals.display_name,
            manual_arrivals.source,
            manual_arrivals.source_note,
            date_trunc('second'::text, manual_arrivals.completed_at_utc) AS run_group_utc
           FROM manual_arrivals
        UNION ALL
         SELECT created_in_list_arrivals.card_id,
            created_in_list_arrivals.completed_at_utc,
            created_in_list_arrivals.from_list,
            created_in_list_arrivals.to_list,
            created_in_list_arrivals.user_id,
            created_in_list_arrivals.display_name,
            created_in_list_arrivals.source,
            created_in_list_arrivals.source_note,
            date_trunc('second'::text, created_in_list_arrivals.completed_at_utc) AS run_group_utc
           FROM created_in_list_arrivals
        UNION ALL
         SELECT no_action_classified.card_id,
            no_action_classified.completed_at_utc,
            no_action_classified.from_list,
            no_action_classified.to_list,
            no_action_classified.user_id,
            no_action_classified.display_name,
            no_action_classified.source,
            no_action_classified.source_note,
            no_action_classified.run_group_utc
           FROM no_action_classified
        ), eligible AS (
         SELECT a.card_id,
            a.completed_at_utc,
            a.from_list,
            a.to_list,
            a.user_id,
            a.display_name,
            a.source,
            a.source_note,
            a.run_group_utc
           FROM all_arrivals a
             JOIN card c ON c.id = a.card_id
             LEFT JOIN list l ON l.id = c.list_id
             JOIN card_label cl ON cl.card_id = c.id
             JOIN label lb ON lb.id = cl.label_id AND lower(lb.name) = 'completed'
          WHERE l.type IS DISTINCT FROM 'trash'::text
        ), first_completion AS (
         SELECT DISTINCT ON (eligible.card_id) eligible.card_id,
            eligible.completed_at_utc,
            eligible.from_list,
            eligible.to_list,
            eligible.user_id,
            eligible.display_name,
            eligible.source,
            eligible.source_note,
            eligible.run_group_utc
           FROM eligible
          ORDER BY eligible.card_id, eligible.completed_at_utc, (
                CASE eligible.source
                    WHEN 'manual'::text THEN 0
                    WHEN 'created_in_list'::text THEN 1
                    WHEN 'script'::text THEN 2
                    ELSE 3
                END)
        )
 SELECT card_id,
    completed_at_utc,
    (completed_at_utc AT TIME ZONE 'Asia/Kolkata'::text) AS completed_at_ist,
    to_char((completed_at_utc AT TIME ZONE 'Asia/Kolkata'::text), 'YYYY-MM-DD'::text) AS completed_date_ist,
    source,
    source_note,
    to_char((run_group_utc AT TIME ZONE 'Asia/Kolkata'::text), 'YYYY-MM-DD HH24:MI:SS'::text) AS run_group,
    to_char((run_group_utc AT TIME ZONE 'Asia/Kolkata'::text), 'YYYY-MM-DD HH24:MI:SS'::text) AS run_group_ist,
    from_list,
    to_list,
    user_id,
    display_name
   FROM first_completion fc;

GRANT SELECT ON analytics.v_completion_events_v2 TO planka_ro;

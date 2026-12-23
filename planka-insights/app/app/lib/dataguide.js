'use strict';

/**
 * Compact data guide for the model.
 *
 * It is appended to both AI prompts (intent router and text-to-SQL) so the
 * model sees the same definitions the certified SQL uses. It contains no
 * secrets: only view names, column names, and metric rules.
 */
function dataGuide({ floorIso, floorLabel }) {
  const floor = floorIso || '2026-11-30T18:30:00.000Z';
  const label = floorLabel || '1 Dec 2026';

  return `DATA GUIDE (Planka analytics, schema analytics)

Current-state views (today's board, no activity time filter needed):
- v_cards(card_id, board_id, board_name, list_id, list_name, card_name, due_date, is_closed, is_overdue, created_at, list_changed_at, creator_user_id, creator_name, days_in_list, comments_total, trello_card_id, trello_created_at, trello_last_activity_at, is_imported_trello, effective_created_at, age_basis)
  * "age of card" = now() - effective_created_at (real age). For imported Trello cards use trello_created_at/effective_created_at and label "Trello creation date". age_basis tells the source ('trello_created_at' | 'planka_import_date (trello created_at missing)' | 'planka_created_at').
  * created_at is the Planka row/import timestamp (misleading for imported Trello cards). Do NOT use created_at for age on imported cards unless trello_created_at is missing; if missing, say "age since import, not real age".
  * "Open cards" = NOT is_closed AND in active/non-trash list AND NOT in Archive/archived list (lower(list_name) not in archive/archived). Exclude internal archive lists (v_lists active-only) too.
- v_lists(list_id, board_id, board_name, list_name, list_type)  -- list_type='trash' is the Planka trash (v_cards does NOT have list_type; join v_lists when you need list_type)
- v_card_members(card_id, user_id, board_id)                     -- one row per member per card (USE THIS for card assignment/workload/"assigned to")
- v_users(id, username, display_name, role, is_deactivated)
- v_boards(board_id, board_name, project_id, project_name)
- v_tasks(task_id,card_id,task_list_name,task_name,is_completed,assignee_user_id,assignee_name,...) checklist SUBTASKS only (often unassigned). Do NOT use for card assignment/workload.

Activity views (historical; ALWAYS add the floor filter on the event timestamp):
- v_events(event_type, card_id, card_ext_id, board_id, list_before, list_after,
           occurred_at, user_id, display_name, source, is_excluded)
- v_completion_events(card_id, card_ext_id, board_id, occurred_at, source, is_excluded)
      -- a completion = human move into Done or Daily-completed-tasks
- v_comments_effective(comment_id, occurred_at, user_id, display_name, card_id,
           board_id, card_name, comment_text, era_label)
- v_checklist_events(...)
- trello_action(ext_id, occurred_at, action_type, ext_member_id, ext_card_id, card_name, list_before, list_after)

Rules (must match /opt/planka-insights/docs/business_rules.md v2026-12-09):
- Board lists: tasks daily, To Do, Doing, On Hold tasks, Done, Daily-completed-tasks, Archive.
- Reporting floor: 2026-12-01 00:00:00 IST (2026-11-30 18:30:00 UTC). Activity before it is not reportable. Every activity-view query must filter occurred_at >= '${floor}'.
- Nightly script: moves ONLY cards from "tasks daily" to "Daily-completed-tasks" by direct DB update (no action row), normally 20:00 IST (14:30:00 UTC); missed runs may be caught up later. Recognition rule is pending script-signature build (Part 4); do not hard-code a time window.
- Aging script: moves cards from "Done" and "Daily-completed-tasks" to "Archive" 7 days after arrival (list_changed_at), direct update, no action row, overwrites list_changed_at. An Archive move is never a completion and never changes a completion date.
- COMPLETED: first arrival in "Done" or "Daily-completed-tasks" on/after 2026-12-01 00:00:00 IST (2026-11-30 18:30:00 UTC), by a person (manual), by the nightly script (script), or by creating the card directly in one of those lists (created_in_list). Date = that event, in IST.
- REOPEN: a card returning to another list keeps its first completion. Never credited twice; a later move into Done does not create a new completion.
- CREDIT: every assigned member gets the same full credit (1 card each, no split); a card counts once per person per period and once in the total; credit uses members assigned at query time. Unassigned cards count in the total and are shown as "unassigned", credited to nobody.
- EXCLUDED: trash, internal archive list, deactivated users, test account @local.invalid, and activity before the floor.
- A card moved directly to Archive with no earlier completion event is "archived, completion date unknown" and is not counted.
- Moves with no action row that do not match the script signature are "unattributed" and not credited (switch: count_unattributed_moves).
- Known limits: script moves inferred from data; an auto-move cannot be dated after the aging run without a snapshot; credit follows current assignments; imported Trello history is incomplete.
- Current-state questions (on hold, in Doing, overdue now, active vs archived, who is working on what now) describe today's board and need no floor filter, but historical activity before the floor is still not reported.
- Trello-era imports appear in current state; they are not activity evidence after ${label}.

Certified metric shortcuts:
- per-person completions  -> v_completion_events e JOIN v_card_members m ON m.card_id=e.card_id
                             JOIN v_users u ON u.id=m.user_id
                             count(DISTINCT COALESCE(e.card_id::text,e.card_ext_id))
- on hold                  -> v_cards where NOT is_closed AND lower(list_name) LIKE 'on hold%'
- Doing                    -> v_cards where NOT is_closed AND lower(list_name)='doing'
- overdue                  -> v_cards where is_overdue AND NOT is_closed, excluding Done/archive/on hold
- comments per person      -> v_comments_effective where occurred_at >= floor, group by display_name

Example shapes:
SELECT u.display_name AS assigned_to,
       count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS cards_completed
  FROM analytics.v_completion_events e
  JOIN analytics.v_card_members m ON m.card_id = e.card_id
  JOIN analytics.v_users u ON u.id = m.user_id
 WHERE e.occurred_at >= '${floor}'
   AND e.occurred_at < '2027-01-01T00:00:00+05:30'
 GROUP BY 1 ORDER BY 2 DESC, 1;
VOCABULARY (no rule change):
- Exact list names: tasks daily, To Do, Doing, On Hold tasks, Done, Daily-completed-tasks, Archive.
- Synonyms: column/status/stage = list; ticket/task = card; in progress = Doing; finished = Done or Daily-completed-tasks.
- "completed" = arrival in Done or Daily-completed-tasks (completion event), not "currently in Done".
- "archived" = in Archive (not a completion).
`;
}

module.exports = { dataGuide };

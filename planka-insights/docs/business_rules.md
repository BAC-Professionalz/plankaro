# Planka Insights Business Rules
Version: 2026-12-09 (dev)

All times are written as IST with the UTC equivalent.

## Board lists
- Board lists: `tasks daily`, `To Do`, `Doing`, `On Hold tasks`, `Done`, `Daily-completed-tasks`, `Archive`.

## Nightly script
- Nightly script: moves ONLY cards from `tasks daily` to `Daily-completed-tasks` by a direct database update, no action row, normally at 20:00 IST (14:30:00 UTC). A missed run can be caught up at another time. The recognition rule is pending script-signature build (Part 4); do not hard-code a time window.

## Aging script
- Aging script: moves cards from `Done` and `Daily-completed-tasks` to `Archive` 7 days after they arrived (`list_changed_at`), by direct database update, no action row, and it overwrites `list_changed_at`. An Archive move is never a completion and never changes a completion date.

## COMPLETED / PROCESSED (classification, config-driven)
- First arrival in `Done` or `Daily-completed-tasks` on or after 2026-12-01 00:00:00 IST (2026-11-30 18:30:00 UTC) = the event date (IST).
- `daily_task_processed_script` (credited): arrival in `Daily-completed-tasks` matching the script signature (no action row, sub-millisecond `list_changed_at`). Script moves EVERY open card in `tasks daily` to `Daily-completed-tasks` with no check of the work and no action row (NOW() per card).
- `project_task_completed_manual` (credited): human `moveCard` into `Done` (action row). Owner rule: people move project cards into Done.
- `test_unexpected` (NOT credited, NOT in total unless `countUnexpected=true`, default false): human move into `Daily-completed-tasks`, or a card created directly in `Done` or `Daily-completed-tasks`. Shown in its own row.
- `unattributed` (excluded unless `countUnattributedMoves=true`, default false): no action row and does not match script signature.

## REOPEN
- REOPEN: a card that returns to another list keeps its first completion. It is never credited twice, and a later move into `Done` does not create a new completion.

## CREDIT
- CREDIT: every assigned member gets the same full credit (1 card each, no split); a card counts once per person per period and once in the total; credit uses the members assigned at query time. Unassigned cards count in the total and are shown as "unassigned", credited to nobody.

## EXCLUDED
- EXCLUDED: trash, the internal archive list, deactivated users, the test account `@local.invalid`, and activity before the floor.

## Archived with no completion
- A card moved directly to `Archive` with no earlier completion event is "archived, completion date unknown" and is not counted.

## Unattributed moves
- Moves with no action row that do not match the script signature are "unattributed" and not credited (switch: `count_unattributed_moves`).

## Known limits
- Known limits: script moves are inferred from the data; an auto-move cannot be dated after the aging run without a snapshot; credit follows current assignments; imported Trello history is incomplete.


## Vocabulary (names/synonyms; no rule change)

**Exact board list names (canonical):** `tasks daily`, `To Do`, `Doing`, `On Hold tasks`, `Done`, `Daily-completed-tasks`, `Archive`.

**List meanings:**
- `tasks daily` — daily task intake; nightly script moves cards from here to `Daily-completed-tasks`.
- `To Do` — planned work not started.
- `Doing` — work in progress.
- `On Hold tasks` — paused/blocked work.
- `Done` — manually completed work.
- `Daily-completed-tasks` — completed daily tasks (nightly script destination; also may contain direct-created completions).
- `Archive` — aged/archived cards (7 days after arrival in Done/Daily-completed-tasks). Archive is not a completion.

**Synonyms (interpretation only):** column/status/stage -> list; ticket/task -> card; in progress -> Doing; finished -> Done or Daily-completed-tasks.
**Definitions:** "completed" means arrival in Done or Daily-completed-tasks (a completion event), not "currently in Done". "archived" means in Archive.

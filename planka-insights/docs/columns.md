# Column dictionary

This is the only schema the model sees. The deterministic compiler validates
every column, operator and aggregate against this file before any SQL runs.

Definitions enforced in code:

- `is_open` = not closed **and** list is not trash **and** list name is not an archive/internal archive list.
- `is_archived` = the card sits in a list whose name matches `archive`/`archived`.
- `is_trash` = list type is `trash`.
- `is_overdue` = due date set, not completed, due date in the past.
- `age_days` = now − `effective_created_at` (Trello creation date for imported cards).
- `completed_at` = last move into `Done`/`Daily-completed-tasks` (1 Dec 2026 floor).
- The compiler excludes trash and archived cards from every card-scoped source by default.
- The compiler always applies the 1 Dec 2026 IST reporting floor to activity sources.

## cards

View: `analytics.v_bi_cards`

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `card_id` | int | =, !=, in | — | Unique card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"Gemini CI-CD upgrade"` |
| `board_name` | text | =, !=, like, in | — | Board the card lives on | `"Planka"` |
| `list_name` | text | =, !=, like, in | — | Current list (todo, doing, done, on hold ...) | `"Doing"` |
| `list_type` | text | =, !=, in | — | List type: 'active' or 'trash' | `"active"` |
| `is_open` | bool | =, != | — | Not closed, not trash, not archive | `true` |
| `is_closed` | bool | =, != | — | Card is closed/done | `false` |
| `is_archived` | bool | =, != | — | Card sits in an archive list | `false` |
| `is_trash` | bool | =, != | — | Card sits in the trash list | `false` |
| `is_overdue` | bool | =, != | — | Due date passed and not completed | `false` |
| `due_date` | timestamptz | =, !=, <, >, <=, >=, is_null, not_null | — | Due date (UTC) | `"2026-12-15T12:00:00Z"` |
| `effective_created_at` | timestamptz | <, >, <=, >= | — | Real creation time (Trello creation for imported cards) | `"2026-11-20T09:00:00Z"` |
| `created_at` | timestamptz | <, >, <=, >= | — | Planka row/import time (misleading for imported cards) | `"2026-11-28T18:00:00Z"` |
| `age_days` | int | =, !=, <, >, <=, >= | avg, min, max, sum | Age of card in days | `42` |
| `age_basis` | text | =, !=, in | — | Where the age comes from: trello_created_at | planka_import_date | planka_created_at | `"trello_created_at"` |
| `completed_at` | timestamptz | <, >, <=, >=, is_null, not_null | — | Last time the card moved to Done/Daily-completed-tasks | `"2026-12-05T10:00:00Z"` |
| `days_in_list` | int | =, !=, <, >, <=, >= | avg, min, max, sum | Days spent in the current list | `3` |
| `comment_count` | int | =, !=, <, >, <=, >= | sum, avg, min, max | Number of comments on the card | `4` |
| `assigned_members` | text | like, is_null, not_null | — | Comma separated display names of assignees | `"Anirudh, Shubham"` |
| `assigned_count` | int | =, !=, <, >, <=, >= | sum, avg, min, max | Number of people assigned | `2` |
| `label_names` | text | like, is_null, not_null | — | Comma separated label names | `"bug, backend"` |
| `is_imported_trello` | bool | =, != | — | Card was imported from Trello | `true` |
| `creator_name` | text | =, !=, like, in | — | Who created the card | `"Saksham"` |

## assignments

View: `analytics.v_bi_card_members`

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `card_id` | int | =, !=, in | — | Unique card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"Gemini CI-CD upgrade"` |
| `board_name` | text | =, !=, like, in | — | Board name | `"Planka"` |
| `list_name` | text | =, !=, like, in | — | Current list | `"Doing"` |
| `user_id` | int | =, !=, in | — | Assigned user id | `7` |
| `username` | text | =, !=, like, in | — | Assigned username | `"anirudhx7"` |
| `display_name` | text | =, !=, like, in | — | Assigned display name | `"Anirudh"` |
| `assigned_at` | timestamptz | <, >, <=, >= | — | When the person was assigned | `"2026-12-01T09:00:00Z"` |
| `is_open` | bool | =, != | — | Card is open | `true` |
| `is_archived` | bool | =, != | — | Card is archived | `false` |
| `is_trash` | bool | =, != | — | Card is in trash | `false` |
| `is_overdue` | bool | =, != | — | Card is overdue | `false` |
| `due_date` | timestamptz | =, !=, <, >, <=, >=, is_null, not_null | — | Due date (UTC) | `"2026-12-15T12:00:00Z"` |
| `effective_created_at` | timestamptz | <, >, <=, >= | — | Real creation time | `"2026-11-20T09:00:00Z"` |
| `age_days` | int | =, !=, <, >, <=, >= | avg, min, max, sum | Card age in days | `42` |
| `label_names` | text | like, is_null, not_null | — | Comma separated label names | `"bug, backend"` |
| `completed_at` | timestamptz | <, >, <=, >=, is_null, not_null | — | Last completion time | `"2026-12-05T10:00:00Z"` |
| `days_in_list` | int | =, !=, <, >, <=, >= | avg, min, max, sum | Days in current list | `3` |
| `comment_count` | int | =, !=, <, >, <=, >= | sum, avg, min, max | Comments on the card | `4` |

## comments

View: `analytics.v_bi_comments` (activity, floor enforced)

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `comment_id` | int | =, !=, in | — | Unique comment id | `55` |
| `card_id` | int | =, !=, in | — | Card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"Gemini CI-CD upgrade"` |
| `list_name` | text | =, !=, like, in | — | Current list of the card | `"Doing"` |
| `board_name` | text | =, !=, like, in | — | Board name | `"Planka"` |
| `user_id` | int | =, !=, in | — | Comment author id | `7` |
| `username` | text | =, !=, like, in | — | Comment author username | `"anirudhx7"` |
| `display_name` | text | =, !=, like, in | — | Comment author display name | `"Anirudh"` |
| `occurred_at` | timestamptz | <, >, <=, >= | — | When the comment was posted | `"2026-12-03T10:00:00Z"` |
| `is_open` | bool | =, != | — | Card is open | `true` |
| `is_trash` | bool | =, != | — | Card is in trash | `false` |
| `is_archived` | bool | =, != | — | Card is archived | `false` |

## completions

View: `analytics.v_bi_completions` (activity, floor enforced)

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `occurred_at` | timestamptz | <, >, <=, >= | — | When the card was completed | `"2026-12-03T10:00:00Z"` |
| `card_id` | int | =, !=, in | — | Card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"PBX server updation"` |
| `board_name` | text | =, !=, like, in | — | Board name | `"Planka"` |
| `from_list` | text | =, !=, like, in | — | List moved from | `"Doing"` |
| `to_list` | text | =, !=, like, in | — | List moved to | `"Done"` |
| `user_id` | int | =, !=, in | — | Assignee user id | `7` |
| `username` | text | =, !=, like, in | — | Assignee username | `"anirudhx7"` |
| `display_name` | text | =, !=, like, in | — | Assignee display name | `"Anirudh"` |
| `actor_name` | text | =, !=, like, in | — | Person who moved the card | `"Anirudh"` |

## events

View: `analytics.v_bi_events` (activity, floor enforced)

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `occurred_at` | timestamptz | <, >, <=, >= | — | When the event happened | `"2026-12-03T10:00:00Z"` |
| `event_type` | text | =, !=, in | — | create | move | comment | assign | unassign | checklist_complete | archive ... | `"move"` |
| `card_id` | int | =, !=, in | — | Card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"Gemini CI-CD upgrade"` |
| `board_name` | text | =, !=, like, in | — | Board name | `"Planka"` |
| `from_list` | text | =, !=, like, in | — | List moved from | `"Doing"` |
| `to_list` | text | =, !=, like, in | — | List moved to | `"Done"` |
| `user_id` | int | =, !=, in | — | Person id | `7` |
| `username` | text | =, !=, like, in | — | Person username | `"anirudhx7"` |
| `display_name` | text | =, !=, like, in | — | Person display name | `"Anirudh"` |

## checklists

View: `analytics.v_bi_tasks`

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `task_id` | int | =, !=, in | — | Checklist task id | `88` |
| `card_id` | int | =, !=, in | — | Card id | `123` |
| `card_name` | text | =, !=, like, in | — | Card title | `"Gemini CI-CD upgrade"` |
| `list_name` | text | =, !=, like, in | — | Card current list | `"Doing"` |
| `task_name` | text | =, !=, like, in | — | Checklist subtask name | `"Write test plan"` |
| `is_completed` | bool | =, != | — | Subtask completed | `true` |
| `is_open` | bool | =, != | — | Parent card is open | `true` |
| `is_archived` | bool | =, != | — | Parent card is archived | `false` |
| `is_trash` | bool | =, != | — | Parent card is in trash | `false` |
| `assignee_name` | text | =, !=, like, is_null, not_null | — | Subtask assignee (often null) | `"Anirudh"` |
| `created_at` | timestamptz | <, >, <=, >= | — | Subtask created time | `"2026-12-01T09:00:00Z"` |
| `updated_at` | timestamptz | <, >, <=, >= | — | Subtask last update time | `"2026-12-03T09:00:00Z"` |

## lists

View: `analytics.v_bi_lists`

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `list_id` | int | =, !=, in | — | List id | `12` |
| `board_name` | text | =, !=, like, in | — | Board name | `"Planka"` |
| `list_name` | text | =, !=, like, in | — | List name | `"Doing"` |
| `list_type` | text | =, !=, in | — | List type ('active') | `"active"` |
| `open_cards` | int | =, !=, <, >, <=, >= | sum, avg, min, max | Open cards in the list | `12` |
| `total_cards` | int | =, !=, <, >, <=, >= | sum, avg, min, max | All cards in the list | `20` |

## users

View: `analytics.v_bi_users`

| Column | Type | Operators | Aggregates | Meaning | Example |
|---|---|---|---|---|---|
| `user_id` | int | =, !=, in | — | User id | `7` |
| `username` | text | =, !=, like, in | — | Username | `"anirudhx7"` |
| `display_name` | text | =, !=, like, in | — | Display name | `"Anirudh"` |
| `role` | text | =, !=, in | — | Role | `"admin"` |
| `is_deactivated` | bool | =, != | — | Account deactivated | `false` |
| `open_cards` | int | =, !=, <, >, <=, >= | sum, avg, min, max | Open cards currently assigned | `12` |
| `cards_assigned` | int | =, !=, <, >, <=, >= | sum, avg, min, max | All cards currently assigned | `20` |

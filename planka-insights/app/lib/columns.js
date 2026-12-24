'use strict';
// Completion rules reference: config.completionRules / docs/business_rules.md (v2 completionSource).

/**
 * Column dictionary — the ONLY schema the model ever sees.
 *
 * Every entry is part of the contract between the model (which returns a JSON
 * query spec) and the deterministic compiler (which builds parameterised SQL).
 * The compiler validates every column, operator and aggregate against this
 * file, so an unknown field can never reach the database.
 *
 * Keep this file in sync with sql/bi_views.sql.
 */

// ops: allowed filter operators. aggs: allowed aggregates.
const C = (type, meaning, example, ops, aggs = []) => ({ type, meaning, example, ops, aggs });

const COLUMNS = {
  cards: {
    card_id:        C('int', 'Unique card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'Gemini CI-CD upgrade', ['=', '!=', 'like', 'in']),
    board_name:     C('text', 'Board the card lives on', 'Planka', ['=', '!=', 'like', 'in']),
    list_name:      C('text', 'Current list (todo, doing, done, on hold ...)', 'Doing', ['=', '!=', 'like', 'in']),
    list_type:      C('text', "List type: 'active' or 'trash'", 'active', ['=', '!=', 'in']),
    is_open:        C('bool', 'Not closed, not trash, not archive', true, ['=', '!=']),
    is_closed:      C('bool', 'Card is closed/done', false, ['=', '!=']),
    is_archived:    C('bool', 'Card sits in an archive list', false, ['=', '!=']),
    is_trash:       C('bool', 'Card sits in the trash list', false, ['=', '!=']),
    is_overdue:     C('bool', 'Due date passed and not completed', false, ['=', '!=']),
    due_date:       C('timestamptz', 'Due date (UTC)', '2026-12-15T12:00:00Z', ['=', '!=', '<', '>', '<=', '>=', 'is_null', 'not_null'], ['min', 'max']),
    effective_created_at: C('timestamptz', 'Real creation time (Trello creation for imported cards)', '2026-11-20T09:00:00Z', ['<', '>', '<=', '>=']),
    created_at:     C('timestamptz', 'Planka row/import time (misleading for imported cards)', '2026-11-28T18:00:00Z', ['<', '>', '<=', '>=']),
    age_days:       C('int', 'Age of card in days', 42, ['=', '!=', '<', '>', '<=', '>='], ['avg', 'min', 'max', 'sum']),
    age_basis:      C('text', "Where the age comes from: trello_created_at | planka_import_date | planka_created_at", 'trello_created_at', ['=', '!=', 'in']),
    completed_at:   C('timestamptz', 'Last time the card moved to Done/Daily-completed-tasks', '2026-12-05T10:00:00Z', ['<', '>', '<=', '>=', 'is_null', 'not_null']),
    days_in_list:   C('int', 'Days spent in the current list', 3, ['=', '!=', '<', '>', '<=', '>='], ['avg', 'min', 'max', 'sum']),
    comment_count:  C('int', 'Number of comments on the card', 4, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
    assigned_members: C('text', 'Comma separated display names of assignees', 'Anirudh, Shubham', ['like', 'is_null', 'not_null']),
    assigned_count: C('int', 'Number of people assigned', 2, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
    label_names:    C('text', 'Comma separated label names', 'bug, backend', ['like', 'is_null', 'not_null']),
    is_imported_trello: C('bool', 'Card was imported from Trello', true, ['=', '!=']),
    creator_name:   C('text', 'Who created the card', 'Saksham', ['=', '!=', 'like', 'in']),
  },

  assignments: {
    card_id:        C('int', 'Unique card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'Gemini CI-CD upgrade', ['=', '!=', 'like', 'in']),
    board_name:     C('text', 'Board name', 'Planka', ['=', '!=', 'like', 'in']),
    list_name:      C('text', 'Current list', 'Doing', ['=', '!=', 'like', 'in']),
    user_id:        C('int', 'Assigned user id', 7, ['=', '!=', 'in']),
    username:       C('text', 'Assigned username', 'anirudhx7', ['=', '!=', 'like', 'in']),
    display_name:   C('text', 'Assigned display name', 'Anirudh', ['=', '!=', 'like', 'in']),
    assigned_at:    C('timestamptz', 'When the person was assigned', '2026-12-01T09:00:00Z', ['<', '>', '<=', '>=']),
    is_open:        C('bool', 'Card is open', true, ['=', '!=']),
    is_archived:    C('bool', 'Card is archived', false, ['=', '!=']),
    is_trash:       C('bool', 'Card is in trash', false, ['=', '!=']),
    is_overdue:     C('bool', 'Card is overdue', false, ['=', '!=']),
    due_date:       C('timestamptz', 'Due date (UTC)', '2026-12-15T12:00:00Z', ['=', '!=', '<', '>', '<=', '>=', 'is_null', 'not_null'], ['min', 'max']),
    effective_created_at: C('timestamptz', 'Real creation time', '2026-11-20T09:00:00Z', ['<', '>', '<=', '>=']),
    age_days:       C('int', 'Card age in days', 42, ['=', '!=', '<', '>', '<=', '>='], ['avg', 'min', 'max', 'sum']),
    label_names:    C('text', 'Comma separated label names', 'bug, backend', ['like', 'is_null', 'not_null']),
    completed_at:   C('timestamptz', 'Last completion time', '2026-12-05T10:00:00Z', ['<', '>', '<=', '>=', 'is_null', 'not_null']),
    days_in_list:   C('int', 'Days in current list', 3, ['=', '!=', '<', '>', '<=', '>='], ['avg', 'min', 'max', 'sum']),
    comment_count:  C('int', 'Comments on the card', 4, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
  },

  comments: {
    comment_id:     C('int', 'Unique comment id', 55, ['=', '!=', 'in']),
    card_id:        C('int', 'Card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'Gemini CI-CD upgrade', ['=', '!=', 'like', 'in']),
    list_name:      C('text', 'Current list of the card', 'Doing', ['=', '!=', 'like', 'in']),
    board_name:     C('text', 'Board name', 'Planka', ['=', '!=', 'like', 'in']),
    user_id:        C('int', 'Comment author id', 7, ['=', '!=', 'in']),
    username:       C('text', 'Comment author username', 'anirudhx7', ['=', '!=', 'like', 'in']),
    display_name:   C('text', 'Comment author display name', 'Anirudh', ['=', '!=', 'like', 'in']),
    occurred_at:    C('timestamptz', 'When the comment was posted', '2026-12-03T10:00:00Z', ['<', '>', '<=', '>=']),
    is_open:        C('bool', 'Card is open', true, ['=', '!=']),
    is_trash:       C('bool', 'Card is in trash', false, ['=', '!=']),
    is_archived:    C('bool', 'Card is archived', false, ['=', '!=']),
  },

  completions: {
    occurred_at:    C('timestamptz', 'When the card was completed', '2026-12-03T10:00:00Z', ['<', '>', '<=', '>=']),
    card_id:        C('int', 'Card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'PBX server updation', ['=', '!=', 'like', 'in']),
    board_name:     C('text', 'Board name', 'Planka', ['=', '!=', 'like', 'in']),
    from_list:      C('text', 'List moved from', 'Doing', ['=', '!=', 'like', 'in']),
    to_list:        C('text', 'List moved to', 'Done', ['=', '!=', 'like', 'in']),
    user_id:        C('int', 'Assignee user id', 7, ['=', '!=', 'in']),
    username:       C('text', 'Assignee username', 'anirudhx7', ['=', '!=', 'like', 'in']),
    display_name:   C('text', 'Assignee display name', 'Anirudh', ['=', '!=', 'like', 'in']),
    actor_name:     C('text', 'Person who moved the card', 'Anirudh', ['=', '!=', 'like', 'in']),
  },

  events: {
    occurred_at:    C('timestamptz', 'When the event happened', '2026-12-03T10:00:00Z', ['<', '>', '<=', '>=']),
    event_type:     C('text', 'create | move | comment | assign | unassign | checklist_complete | archive ...', 'move', ['=', '!=', 'in']),
    card_id:        C('int', 'Card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'Gemini CI-CD upgrade', ['=', '!=', 'like', 'in']),
    board_name:     C('text', 'Board name', 'Planka', ['=', '!=', 'like', 'in']),
    from_list:      C('text', 'List moved from', 'Doing', ['=', '!=', 'like', 'in']),
    to_list:        C('text', 'List moved to', 'Done', ['=', '!=', 'like', 'in']),
    user_id:        C('int', 'Person id', 7, ['=', '!=', 'in']),
    username:       C('text', 'Person username', 'anirudhx7', ['=', '!=', 'like', 'in']),
    display_name:   C('text', 'Person display name', 'Anirudh', ['=', '!=', 'like', 'in']),
  },

  checklists: {
    task_id:        C('int', 'Checklist task id', 88, ['=', '!=', 'in']),
    card_id:        C('int', 'Card id', 123, ['=', '!=', 'in']),
    card_name:      C('text', 'Card title', 'Gemini CI-CD upgrade', ['=', '!=', 'like', 'in']),
    list_name:      C('text', 'Card current list', 'Doing', ['=', '!=', 'like', 'in']),
    task_name:      C('text', 'Checklist subtask name', 'Write test plan', ['=', '!=', 'like', 'in']),
    is_completed:   C('bool', 'Subtask completed', true, ['=', '!=']),
    is_open:        C('bool', 'Parent card is open', true, ['=', '!=']),
    is_archived:    C('bool', 'Parent card is archived', false, ['=', '!=']),
    is_trash:       C('bool', 'Parent card is in trash', false, ['=', '!=']),
    assignee_name:  C('text', 'Subtask assignee (often null)', 'Anirudh', ['=', '!=', 'like', 'is_null', 'not_null']),
    created_at:     C('timestamptz', 'Subtask created time', '2026-12-01T09:00:00Z', ['<', '>', '<=', '>=']),
    updated_at:     C('timestamptz', 'Subtask last update time', '2026-12-03T09:00:00Z', ['<', '>', '<=', '>=']),
  },

  lists: {
    list_id:        C('int', 'List id', 12, ['=', '!=', 'in']),
    board_name:     C('text', 'Board name', 'Planka', ['=', '!=', 'like', 'in']),
    list_name:      C('text', 'List name', 'Doing', ['=', '!=', 'like', 'in']),
    list_type:      C('text', "List type ('active')", 'active', ['=', '!=', 'in']),
    open_cards:     C('int', 'Open cards in the list', 12, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
    total_cards:    C('int', 'All cards in the list', 20, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
  },

  users: {
    user_id:        C('int', 'User id', 7, ['=', '!=', 'in']),
    username:       C('text', 'Username', 'anirudhx7', ['=', '!=', 'like', 'in']),
    display_name:   C('text', 'Display name', 'Anirudh', ['=', '!=', 'like', 'in']),
    role:           C('text', 'Role', 'admin', ['=', '!=', 'in']),
    is_deactivated: C('bool', 'Account deactivated', false, ['=', '!=']),
    open_cards:     C('int', 'Open cards currently assigned', 12, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
    cards_assigned: C('int', 'All cards currently assigned', 20, ['=', '!=', '<', '>', '<=', '>='], ['sum', 'avg', 'min', 'max']),
  },
};

// Source metadata: physical view, alias, whether rows represent a card, and
// whether the source is historical activity (needs the 1 Dec floor).
const SOURCES = {
  cards:       { view: 'analytics.v_bi_cards',        kind: 'card',      activity: false },
  assignments: { view: 'analytics.v_bi_card_members', kind: 'card',      activity: false },
  comments:    { view: 'analytics.v_bi_comments',     kind: 'comment',   activity: true  },
  completions: { view: 'analytics.v_bi_completions',  kind: 'completion',activity: true  },
  events:      { view: 'analytics.v_bi_events',       kind: 'event',     activity: true  },
  checklists:  { view: 'analytics.v_bi_tasks',        kind: 'task',      activity: false },
  lists:       { view: 'analytics.v_bi_lists',        kind: 'list',      activity: false },
  users:       { view: 'analytics.v_bi_users',        kind: 'user',      activity: false },
};

const SOURCE_NAMES = Object.keys(SOURCES);
const ACTIVITY_SOURCES = SOURCE_NAMES.filter((s) => SOURCES[s].activity);

// Columns where a default "exclude trash/archive" rule applies.
const CARD_SCOPED_SOURCES = ['cards', 'assignments', 'comments', 'checklists'];

const AGGREGATES = ['count', 'count_distinct', 'avg', 'min', 'max', 'sum'];
const OPERATORS = ['=', '!=', '<', '>', '<=', '>=', 'in', 'is_null', 'not_null', 'like'];

function hasColumn(source, col) {
  return Boolean(COLUMNS[source] && Object.prototype.hasOwnProperty.call(COLUMNS[source], col));
}

function columnMeta(source, col) {
  return hasColumn(source, col) ? COLUMNS[source][col] : null;
}

/**
 * Render the dictionary as compact text for the model prompt. This text is the
 * only schema the model sees — no view definitions, no base tables.
 */
function dictionaryText() {
  const lines = [];
  for (const src of SOURCE_NAMES) {
    lines.push(`SOURCE ${src}`);
    for (const [name, meta] of Object.entries(COLUMNS[src])) {
      const aggs = meta.aggs.length ? ` aggs=${meta.aggs.join('|')}` : '';
      lines.push(`  ${name} (${meta.type}) ops=${meta.ops.join('|')}${aggs} — ${meta.meaning}; e.g. ${JSON.stringify(meta.example)}`);
    }
  }
  return lines.join('\n');
}

/** Machine-readable dictionary (used by docs generator and tests). */
function dictionaryJSON() {
  return {
    sources: SOURCE_NAMES.map((name) => ({
      name,
      view: SOURCES[name].view,
      activity: SOURCES[name].activity,
      columns: Object.entries(COLUMNS[name]).map(([col, meta]) => ({ name: col, ...meta })),
    })),
  };
}

module.exports = {
  COLUMNS,
  SOURCES,
  SOURCE_NAMES,
  ACTIVITY_SOURCES,
  CARD_SCOPED_SOURCES,
  AGGREGATES,
  OPERATORS,
  hasColumn,
  columnMeta,
  dictionaryText,
  dictionaryJSON,
};

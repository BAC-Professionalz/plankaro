#!/usr/bin/env node
'use strict';

/**
 * P2 unit tests for the query-spec compiler. No AI is involved.
 *
 * For every spec we check:
 *   1. the validator accepts it,
 *   2. the compiled SQL has the expected shape (clauses/operators present),
 *   3. the compiled+parameterised result equals an INDEPENDENT base-table SQL
 *      computed at run time.
 *
 * Run on the dev VM (needs the BI views and read access to Planka):
 *   sudo /usr/local/bin/node /opt/planka-insights/tests/spec_unit.js
 */

const path = require('path');
const fs = require('fs');

const APP = process.env.PI_APP || '/opt/planka-insights/app';
const { validateSpec } = require(path.join(APP, 'lib/spec'));
const { compileSpec } = require(path.join(APP, 'lib/compiler'));
const { Client } = require(path.join(APP, 'node_modules/pg'));
const { execFileSync } = require('child_process');

const CONFIG = process.env.PI_CONFIG || '/etc/planka-insights/config.json';
const FLOOR = '2026-11-30T18:30:00.000Z';

const CASES = [];
function S(name, spec, goldSql, includes) {
  CASES.push({ name, spec, goldSql, includes: includes || [] });
}

const OPEN = "NOT c.is_closed AND coalesce(l.type,'') NOT IN ('trash','archive') AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'";

// ---------------------------------------------------------------- cards
S('cards: count open per list', {
  source: 'cards',
  select: [{ col: 'list_name' }, { agg: 'count', col: 'card_id', as: 'cards' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  group_by: ['list_name'],
  order_by: [{ col: 'list_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'open cards per list',
}, `SELECT coalesce(l.name,'(no list)') AS list_name, count(*)::int AS cards FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} GROUP BY l.name ORDER BY list_name ASC LIMIT 50`, ['count(t."card_id")', 'group by t."list_name"']);

S('cards: overdue list', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'list_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'is_overdue', op: '=', val: true }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'overdue open cards',
}, `SELECT c.name AS card_name, coalesce(l.name,'(no list)') AS list_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date IS NOT NULL AND NOT c.is_due_completed AND c.due_date < now()
    ORDER BY card_name ASC LIMIT 200`, ['is_overdue', 't."is_overdue" = $']);

S('cards: no due date', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: 'is_null' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards with no due date',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date IS NULL ORDER BY card_name ASC LIMIT 200`, ['IS NULL']);

S('cards: has due date', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: 'not_null' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards with a due date',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date IS NOT NULL ORDER BY card_name ASC LIMIT 200`, ['IS NOT NULL']);

S('cards: due after date', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: '>', val: '2026-12-01' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards due after 1 Dec',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date > '2026-12-01' ORDER BY card_name ASC LIMIT 200`, ['due_date > $']);

S('cards: due before date', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: '<', val: '2026-12-31' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards due before end of Dec',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date < '2026-12-31' ORDER BY card_name ASC LIMIT 200`, ['due_date < $']);

S('cards: list like doing', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'list_name', op: 'like', val: 'doing' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards in Doing',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND l.name ILIKE '%doing%' ORDER BY card_name ASC LIMIT 200`, ['ILIKE $']);

S('cards: list in two values', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'list_name', op: 'in', val: ['Doing', 'To Do'] }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards in Doing or To Do',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND l.name = ANY(ARRAY['Doing','To Do']) ORDER BY card_name ASC LIMIT 200`, ['= ANY($', 'text[]']);

S('cards: list not equal', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'list_name', op: '!=', val: 'Done' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards not in Done',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND coalesce(l.name,'(no list)') <> 'Done' ORDER BY card_name ASC LIMIT 200`, ['!= $']);

S('cards: unassigned', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'assigned_count', op: '=', val: 0 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards with no assignee',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND (SELECT count(*) FROM card_membership m WHERE m.card_id=c.id)=0
    ORDER BY card_name ASC LIMIT 200`, ['assigned_count']);

S('cards: more than one assignee', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'assigned_count' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'assigned_count', op: '>', val: 1 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards with 2+ assignees',
}, `SELECT c.name AS card_name, (SELECT count(DISTINCT m.user_id) FROM card_membership m WHERE m.card_id=c.id)::int AS assigned_count
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN}
    AND (SELECT count(DISTINCT m.user_id) FROM card_membership m WHERE m.card_id=c.id) > 1
    ORDER BY card_name ASC LIMIT 200`, ['assigned_count > $']);

S('cards: comment_count = 0', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'comment_count', op: '=', val: 0 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards with no comments',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN}
    AND (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)=0 ORDER BY card_name ASC LIMIT 200`, ['comment_count']);

S('cards: comment_count >= 3', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'comment_count' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'comment_count', op: '>=', val: 3 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards with 3+ comments',
}, `SELECT c.name AS card_name, (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::int AS comment_count
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN}
    AND (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)>=3 ORDER BY card_name ASC LIMIT 200`, ['>= $']);

S('cards: top comment counts', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'comment_count' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  order_by: [{ col: 'comment_count', dir: 'desc' }, { col: 'card_name', dir: 'asc' }],
  limit: 5,
  interpretation: 'top 5 cards by comments',
}, `SELECT c.name AS card_name, (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::int AS comment_count
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN}
    ORDER BY comment_count DESC, card_name ASC LIMIT 5`, ['ORDER BY', 'DESC', 'LIMIT 5']);

S('cards: avg age by list', {
  source: 'cards',
  select: [{ col: 'list_name' }, { agg: 'avg', col: 'age_days', as: 'avg_age' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  group_by: ['list_name'],
  order_by: [{ col: 'list_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'average card age per list',
}, `SELECT coalesce(l.name,'(no list)') AS list_name, avg(GREATEST(0, floor(EXTRACT(epoch FROM now()-coalesce(tc.created_at,c.created_at))/86400)))::numeric AS avg_age
    FROM card c LEFT JOIN list l ON l.id=c.list_id LEFT JOIN analytics.trello_card tc ON tc.planka_card_id=c.id WHERE ${OPEN}
    GROUP BY l.name ORDER BY list_name ASC LIMIT 50`, ['avg(t."age_days")']);

S('cards: max days in list', {
  source: 'cards',
  select: [{ agg: 'max', col: 'days_in_list', as: 'max_days' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  limit: 10,
  interpretation: 'oldest days in current list',
}, `SELECT max(GREATEST(0, floor(EXTRACT(epoch FROM now()-c.list_changed_at)/86400)))::int AS max_days
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN} LIMIT 10`, ['max(t."days_in_list")']);

S('cards: sum comments', {
  source: 'cards',
  select: [{ agg: 'sum', col: 'comment_count', as: 'total_comments' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  limit: 10,
  interpretation: 'total comments on open cards',
}, `SELECT sum((SELECT count(*) FROM comment cm WHERE cm.card_id=c.id))::int AS total_comments
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN} LIMIT 10`, ['sum(t."comment_count")']);

S('cards: creator like', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'creator_name', op: 'like', val: 'saksham' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards created by Saksham',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=c.creator_user_id
    WHERE ${OPEN} AND u.name ILIKE '%saksham%' ORDER BY card_name ASC LIMIT 200`, ['creator_name', 'ILIKE']);

S('cards: created today IST', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'effective_created_at' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  time_range: { col: 'effective_created_at', from: '2026-12-09T00:00:00+05:30', to: '2026-12-09T23:59:59+05:30' },
  order_by: [{ col: 'effective_created_at', dir: 'desc' }],
  limit: 200,
  interpretation: 'cards created today IST',
}, `SELECT c.name AS card_name, coalesce(tc.created_at, c.created_at) AS effective_created_at
    FROM card c LEFT JOIN list l ON l.id=c.list_id LEFT JOIN analytics.trello_card tc ON tc.planka_card_id=c.id
    WHERE ${OPEN} AND coalesce(tc.created_at, c.created_at) >= '2026-12-09T00:00:00+05:30'
      AND coalesce(tc.created_at, c.created_at) <= '2026-12-09T23:59:59+05:30'
    ORDER BY effective_created_at DESC LIMIT 200`, ['>= $', '<= $']);

S('cards: is_open excludes archive list and internal archive list', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'list_name' }, { col: 'list_type' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'is_archived', op: '=', val: true }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards that are archived should not exist',
}, `SELECT c.name AS card_name, coalesce(l.name,'(no list)') AS list_name, coalesce(l.type,'') AS list_type
    FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND (lower(coalesce(l.name,'')) LIKE '%archiv%' OR coalesce(l.type,'') = 'archive')
    ORDER BY card_name ASC LIMIT 200`, ['is_open = $', 'is_archived = $']);

S('cards: archived excluded by default', {
  source: 'cards',
  select: [{ agg: 'count', col: 'card_id', as: 'n' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  limit: 1,
  interpretation: 'count open cards',
}, `SELECT count(*)::int AS n FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN} LIMIT 1`, ['is_trash = false', 'is_archived = false']);

// ----------------------------------------------------------- assignments
S('assignments: per person open', {
  source: 'assignments',
  select: [{ col: 'display_name' }, { agg: 'count', col: 'card_id', as: 'open_cards' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  group_by: ['display_name'],
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'open cards per assignee',
}, `SELECT u.name AS display_name, count(DISTINCT c.id)::int AS open_cards
    FROM card_membership m JOIN card c ON c.id=m.card_id LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=m.user_id
    WHERE ${OPEN} GROUP BY u.name ORDER BY display_name ASC LIMIT 50`, ['count(DISTINCT t.card_id)']);

S('assignments: person like', {
  source: 'assignments',
  select: [{ col: 'card_name' }, { col: 'list_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'display_name', op: 'like', val: 'anirudh' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'open cards of Anirudh',
}, `SELECT c.name AS card_name, coalesce(l.name,'(no list)') AS list_name FROM card_membership m JOIN card c ON c.id=m.card_id
    LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=m.user_id
    WHERE ${OPEN} AND u.name ILIKE '%anirudh%' ORDER BY card_name ASC LIMIT 200`, ['display_name', 'ILIKE']);

S('assignments: username in list', {
  source: 'assignments',
  select: [{ col: 'card_name' }, { col: 'username' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'username', op: 'in', val: ['anirudhx7', 'shubham'] }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards for two usernames',
}, `SELECT c.name AS card_name, u.username FROM card_membership m JOIN card c ON c.id=m.card_id
    LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=m.user_id
    WHERE ${OPEN} AND u.username = ANY(ARRAY['anirudhx7','shubham'])
    ORDER BY card_name ASC LIMIT 200`, ['= ANY($', 'text[]']);

S('assignments: list like doing', {
  source: 'assignments',
  select: [{ col: 'card_name' }, { col: 'display_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'list_name', op: 'like', val: 'doing' }],
  order_by: [{ col: 'card_name', dir: 'asc' }, { col: 'display_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'Doing cards with assignees',
}, `SELECT c.name AS card_name, u.name AS display_name FROM card_membership m JOIN card c ON c.id=m.card_id
    LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=m.user_id
    WHERE ${OPEN} AND l.name ILIKE '%doing%' ORDER BY card_name ASC, display_name ASC LIMIT 200`, ['list_name']);

S('assignments: count distinct cards', {
  source: 'assignments',
  select: [{ agg: 'count_distinct', col: 'card_id', as: 'cards' }],
  filters: [{ col: 'is_open', op: '=', val: true }],
  limit: 5,
  interpretation: 'distinct open assigned cards',
}, `SELECT count(DISTINCT c.id)::int AS cards FROM card_membership m JOIN card c ON c.id=m.card_id
    LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN} LIMIT 5`, ['count(DISTINCT']);

S('assignments: assigned_at >=', {
  source: 'assignments',
  select: [{ col: 'card_name' }, { col: 'assigned_at' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'assigned_at', op: '>=', val: '2026-12-01' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'assigned since 1 Dec',
}, `SELECT c.name AS card_name, m.created_at AS assigned_at FROM card_membership m JOIN card c ON c.id=m.card_id
    LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN} AND m.created_at >= '2026-12-01'
    ORDER BY card_name ASC LIMIT 200`, ['assigned_at >= $']);

// -------------------------------------------------------------- comments
S('comments: count since floor', {
  source: 'comments',
  select: [{ agg: 'count', col: 'comment_id', as: 'comments' }],
  filters: [],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  limit: 10,
  interpretation: 'comments since 1 Dec',
}, `SELECT count(*)::int AS comments FROM comment cm JOIN card c ON c.id=cm.card_id
    LEFT JOIN list l ON l.id=c.list_id WHERE cm.created_at >= '2026-11-30T18:30:00+00' LIMIT 10`, ['occurred_at >= $']);

S('comments: per person since floor', {
  source: 'comments',
  select: [{ col: 'display_name' }, { agg: 'count', col: 'comment_id', as: 'comments' }],
  filters: [],
  group_by: ['display_name'],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'comments per person since 1 Dec',
}, `SELECT u.name AS display_name, count(*)::int AS comments FROM comment cm JOIN card c ON c.id=cm.card_id
    LEFT JOIN list l ON l.id=c.list_id LEFT JOIN user_account u ON u.id=cm.user_id
    WHERE cm.created_at >= '2026-11-30T18:30:00+00' GROUP BY u.name ORDER BY display_name ASC LIMIT 50`, ['group by t."display_name"']);

S('comments: author like', {
  source: 'comments',
  select: [{ col: 'card_name' }, { col: 'occurred_at' }],
  filters: [{ col: 'display_name', op: 'like', val: 'shubham' }],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'occurred_at', dir: 'desc' }],
  limit: 20,
  interpretation: 'comments by Shubham',
}, `SELECT c.name AS card_name, cm.created_at AS occurred_at FROM comment cm JOIN card c ON c.id=cm.card_id
    LEFT JOIN list l ON l.id=c.list_id LEFT JOIN user_account u ON u.id=cm.user_id
    WHERE cm.created_at >= '2026-11-30T18:30:00+00' AND u.name ILIKE '%shubham%'
    ORDER BY occurred_at DESC LIMIT 20`, ['ILIKE']);

S('comments: floor clamps pre-floor range', {
  source: 'comments',
  select: [{ agg: 'count', col: 'comment_id', as: 'comments' }],
  filters: [],
  time_range: { col: 'occurred_at', from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' },
  limit: 10,
  interpretation: 'comments in November (should floor)',
}, `SELECT count(*)::int AS comments FROM comment cm JOIN card c ON c.id=cm.card_id LEFT JOIN list l ON l.id=c.list_id
    WHERE cm.created_at >= '2026-11-30T18:30:00+00' AND cm.created_at <= '2026-11-30T23:59:59Z' LIMIT 10`, ['$1']);

// ----------------------------------------------------------- completions
S('completions: per person', {
  source: 'completions',
  select: [{ col: 'display_name' }, { agg: 'count', col: 'card_id', as: 'completed' }],
  filters: [],
  group_by: ['display_name'],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'cards completed per assignee since 1 Dec',
}, `SELECT u.name AS display_name, count(DISTINCT e.card_id)::int AS completed
    FROM analytics.v_completion_events e LEFT JOIN card_membership m ON m.card_id=e.card_id
    LEFT JOIN user_account u ON u.id=m.user_id
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' GROUP BY u.name ORDER BY display_name ASC LIMIT 50`, ['count(DISTINCT t.card_id)']);

S('completions: count total', {
  source: 'completions',
  select: [{ agg: 'count_distinct', col: 'card_id', as: 'cards' }],
  filters: [],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  limit: 10,
  interpretation: 'distinct cards completed since 1 Dec',
}, `SELECT count(DISTINCT e.card_id)::int AS cards FROM analytics.v_completion_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' LIMIT 10`, ['count(DISTINCT t.card_id)']);

S('completions: to_list like done', {
  source: 'completions',
  select: [{ col: 'card_name' }, { col: 'occurred_at' }],
  filters: [{ col: 'to_list', op: 'like', val: 'Done' }],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'occurred_at', dir: 'desc' }],
  limit: 20,
  interpretation: 'completions into Done',
}, `SELECT e.card_name, e.occurred_at FROM analytics.v_completion_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' AND e.to_list ILIKE '%Done%'
    ORDER BY occurred_at DESC LIMIT 20`, ['to_list', 'ILIKE']);

// ---------------------------------------------------------------- events
S('events: moves to done since floor', {
  source: 'events',
  select: [{ col: 'card_name' }, { col: 'occurred_at' }],
  filters: [{ col: 'event_type', op: '=', val: 'move' }, { col: 'to_list', op: 'like', val: 'done' }],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'occurred_at', dir: 'desc' }],
  limit: 50,
  interpretation: 'moves into Done since 1 Dec',
}, `SELECT e.card_name, e.occurred_at FROM analytics.v_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' AND e.event_type='move' AND e.to_list ILIKE '%done%'
    ORDER BY occurred_at DESC LIMIT 50`, ['event_type = $']);

S('events: creates since floor', {
  source: 'events',
  select: [{ agg: 'count', col: '*', as: 'created' }],
  filters: [{ col: 'event_type', op: '=', val: 'create' }],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  limit: 10,
  interpretation: 'create events since 1 Dec',
}, `SELECT count(*)::int AS created FROM analytics.v_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' AND e.event_type='create' LIMIT 10`, ['event_type']);

S('events: per actor', {
  source: 'events',
  select: [{ col: 'display_name' }, { agg: 'count', col: 'card_id', as: 'events' }],
  filters: [{ col: 'event_type', op: '=', val: 'comment' }],
  group_by: ['display_name'],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'comment events per person',
}, `SELECT e.display_name, count(*)::int AS events FROM analytics.v_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' AND e.event_type='comment'
    GROUP BY e.display_name ORDER BY display_name ASC LIMIT 50`, ['group by t."display_name"']);

S('events: event_type in list', {
  source: 'events',
  select: [{ agg: 'count', col: '*', as: 'n' }],
  filters: [{ col: 'event_type', op: 'in', val: ['move', 'create'] }],
  time_range: { col: 'occurred_at', from: '2026-11-30T18:30:00Z' },
  limit: 10,
  interpretation: 'moves and creates',
}, `SELECT count(*)::int AS n FROM analytics.v_events e
    WHERE e.occurred_at >= '2026-11-30T18:30:00+00' AND e.event_type = ANY(ARRAY['move','create']) LIMIT 10`, ['= ANY($', 'text[]']);

// ------------------------------------------------------------ checklists
S('checklists: completed subtasks', {
  source: 'checklists',
  select: [{ agg: 'count', col: 'task_id', as: 'tasks' }],
  filters: [{ col: 'is_completed', op: '=', val: true }],
  limit: 10,
  interpretation: 'completed checklist subtasks',
}, `SELECT count(*)::int AS tasks FROM task t JOIN task_list tl ON tl.id=t.task_list_id
    JOIN card c ON c.id=tl.card_id LEFT JOIN list l ON l.id=c.list_id
    WHERE t.is_completed = true AND NOT c.is_closed AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
    LIMIT 10`, ['is_completed']);

S('checklists: per card', {
  source: 'checklists',
  select: [{ col: 'card_name' }, { agg: 'count', col: 'task_id', as: 'tasks' }],
  filters: [{ col: 'is_completed', op: '=', val: true }],
  group_by: ['card_name'],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 20,
  interpretation: 'completed subtasks per card',
}, `SELECT c.name AS card_name, count(*)::int AS tasks FROM task t JOIN task_list tl ON tl.id=t.task_list_id
    JOIN card c ON c.id=tl.card_id LEFT JOIN list l ON l.id=c.list_id
    WHERE t.is_completed = true AND NOT c.is_closed AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
    GROUP BY c.name ORDER BY card_name ASC LIMIT 20`, ['group by']);

S('checklists: assignee like', {
  source: 'checklists',
  select: [{ col: 'task_name' }],
  filters: [{ col: 'assignee_name', op: 'like', val: 'anirudh' }],
  order_by: [{ col: 'task_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'subtasks assigned to Anirudh',
}, `SELECT t.name AS task_name FROM task t JOIN task_list tl ON tl.id=t.task_list_id
    JOIN card c ON c.id=tl.card_id LEFT JOIN list l ON l.id=c.list_id JOIN user_account u ON u.id=t.assignee_user_id
    WHERE NOT c.is_closed AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
      AND u.name ILIKE '%anirudh%' ORDER BY task_name ASC LIMIT 50`, ['assignee_name', 'ILIKE']);

S('checklists: not completed', {
  source: 'checklists',
  select: [{ agg: 'count', col: 'task_id', as: 'open_tasks' }],
  filters: [{ col: 'is_completed', op: '=', val: false }],
  limit: 10,
  interpretation: 'open checklist subtasks',
}, `SELECT count(*)::int AS open_tasks FROM task t JOIN task_list tl ON tl.id=t.task_list_id
    JOIN card c ON c.id=tl.card_id LEFT JOIN list l ON l.id=c.list_id
    WHERE t.is_completed = false AND NOT c.is_closed AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
    LIMIT 10`, []);

// ----------------------------------------------------------------- lists
S('lists: open cards per list', {
  source: 'lists',
  select: [{ col: 'list_name' }, { agg: 'sum', col: 'open_cards', as: 'open_cards' }],
  filters: [],
  group_by: ['list_name'],
  order_by: [{ col: 'list_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'open cards per list',
}, `SELECT coalesce(l.name,'(no list)') AS list_name, count(c.id) FILTER (WHERE NOT c.is_closed)::int AS open_cards
    FROM list l JOIN board b ON b.id=l.board_id LEFT JOIN card c ON c.list_id=l.id
    WHERE l.type='active' GROUP BY l.name ORDER BY list_name ASC LIMIT 50`, ['sum(t."open_cards")']);

S('lists: like doing', {
  source: 'lists',
  select: [{ col: 'list_name' }, { col: 'open_cards' }],
  filters: [{ col: 'list_name', op: 'like', val: 'doing' }],
  order_by: [{ col: 'list_name', dir: 'asc' }],
  limit: 20,
  interpretation: 'Doing list counts',
}, `SELECT coalesce(l.name,'(no list)') AS list_name, count(c.id) FILTER (WHERE NOT c.is_closed)::int AS open_cards
    FROM list l JOIN board b ON b.id=l.board_id LEFT JOIN card c ON c.list_id=l.id
    WHERE l.type='active' AND l.name ILIKE '%doing%' GROUP BY l.name ORDER BY list_name ASC LIMIT 20`, ['ILIKE']);

// ----------------------------------------------------------------- users
// NOTE (2026-12-09, owner decision): insights_eval/test accounts (@local.invalid) are excluded
// from analytics user views (owner rule). Gold SQL below excludes them too. Old gold (counted
// raw user_account including insights-eval@local.invalid) kept as comments.
S('users: count all', {
  source: 'users',
  select: [{ agg: 'count', col: 'user_id', as: 'people' }],
  filters: [],
  limit: 10,
  interpretation: 'total people',
}, // OLD gold: `SELECT count(*)::int AS people FROM user_account LIMIT 10`  (returned 7 incl. insights-eval@local.invalid)
`SELECT count(*)::int AS people FROM user_account WHERE COALESCE(email,'') NOT LIKE '%@local.invalid' LIMIT 10`, ['count(t."user_id")']);

S('users: not deactivated', {
  source: 'users',
  select: [{ agg: 'count', col: 'user_id', as: 'people' }],
  filters: [{ col: 'is_deactivated', op: '=', val: false }],
  limit: 10,
  interpretation: 'active people',
}, // OLD gold: `SELECT count(*)::int AS people FROM user_account WHERE NOT is_deactivated LIMIT 10` (returned 6)
`SELECT count(*)::int AS people FROM user_account WHERE NOT is_deactivated AND COALESCE(email,'') NOT LIKE '%@local.invalid' LIMIT 10`, ['is_deactivated = $']);

S('users: role admin', {
  source: 'users',
  select: [{ col: 'display_name' }],
  filters: [{ col: 'role', op: '=', val: 'admin' }],
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'admins',
}, // OLD gold: `SELECT name AS display_name FROM user_account WHERE role='admin' ORDER BY display_name ASC LIMIT 50` (returned 4 incl. Insights Eval)
`SELECT name AS display_name FROM user_account WHERE role='admin' AND COALESCE(email,'') NOT LIKE '%@local.invalid' ORDER BY display_name ASC LIMIT 50`, ['role = $']);

S('users: open cards per person', {
  source: 'users',
  select: [{ col: 'display_name' }, { agg: 'max', col: 'open_cards', as: 'open_cards' }],
  filters: [{ col: 'is_deactivated', op: '=', val: false }],
  group_by: ['display_name'],
  order_by: [{ col: 'display_name', dir: 'asc' }],
  limit: 50,
  interpretation: 'open cards per active person',
}, // OLD gold included Insights Eval (0 open cards) because it only filtered NOT is_deactivated.
`SELECT u.name AS display_name, count(DISTINCT CASE WHEN
      NOT c.is_closed AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
      THEN cm.card_id END)::int AS open_cards
    FROM user_account u LEFT JOIN card_membership cm ON cm.user_id=u.id
    LEFT JOIN card c ON c.id=cm.card_id LEFT JOIN list l ON l.id=c.list_id
    WHERE NOT u.is_deactivated AND COALESCE(u.email,'') NOT LIKE '%@local.invalid'
    GROUP BY u.name ORDER BY display_name ASC LIMIT 50`, ['max(t."open_cards")']);

S('users: exclude insights_eval test account', {
  source: 'users',
  select: [{ agg: 'count', col: 'user_id', as: 'people' }],
  filters: [],
  limit: 10,
  interpretation: 'total real people excludes test account',
}, // Proves exclusion: raw user_account has 7 rows total but only 6 non-@local.invalid (Insights Eval excluded).
`SELECT count(*)::int AS people FROM user_account WHERE COALESCE(email,'') NOT LIKE '%@local.invalid' LIMIT 10`, ['count(t."user_id")']);

// ------------------------------------------------------------ validation
S('cards: min due date', {
  source: 'cards',
  select: [{ agg: 'min', col: 'due_date', as: 'soonest' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: 'not_null' }],
  limit: 10,
  interpretation: 'soonest due date',
}, `SELECT min(c.due_date) AS soonest FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date IS NOT NULL LIMIT 10`, ['min(t."due_date")']);

S('cards: max due date', {
  source: 'cards',
  select: [{ agg: 'max', col: 'due_date', as: 'latest' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: 'not_null' }],
  limit: 10,
  interpretation: 'latest due date',
}, `SELECT max(c.due_date) AS latest FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date IS NOT NULL LIMIT 10`, ['max(t."due_date")']);

S('cards: due <= date', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'due_date', op: '<=', val: '2026-12-31' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'due on or before 31 Dec',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE ${OPEN} AND c.due_date <= '2026-12-31' ORDER BY card_name ASC LIMIT 200`, ['<= $']);

S('cards: age_days < 7', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'age_days' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'age_days', op: '<', val: 7 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards younger than 7 days',
}, `SELECT c.name AS card_name, GREATEST(0, floor(EXTRACT(epoch FROM now()-coalesce(tc.created_at,c.created_at))/86400))::int AS age_days
    FROM card c LEFT JOIN list l ON l.id=c.list_id LEFT JOIN analytics.trello_card tc ON tc.planka_card_id=c.id WHERE ${OPEN}
    AND GREATEST(0, floor(EXTRACT(epoch FROM now()-coalesce(tc.created_at,c.created_at))/86400)) < 7
    ORDER BY card_name ASC LIMIT 200`, ['age_days < $']);

S('cards: age_days != 0', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'age_days', op: '!=', val: 0 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards not created today',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id LEFT JOIN analytics.trello_card tc ON tc.planka_card_id=c.id WHERE ${OPEN}
    AND GREATEST(0, floor(EXTRACT(epoch FROM now()-coalesce(tc.created_at,c.created_at))/86400)) <> 0
    ORDER BY card_name ASC LIMIT 200`, ['!= $']);

S('cards: age_days >= 30', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'age_days', op: '>=', val: 30 }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 200,
  interpretation: 'cards older than a month',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id LEFT JOIN analytics.trello_card tc ON tc.planka_card_id=c.id WHERE ${OPEN}
    AND GREATEST(0, floor(EXTRACT(epoch FROM now()-coalesce(tc.created_at,c.created_at))/86400)) >= 30
    ORDER BY card_name ASC LIMIT 200`, ['>= $']);

S('cards: in is_open=false excluded? (closed list)', {
  source: 'cards',
  select: [{ col: 'card_name' }],
  filters: [{ col: 'is_closed', op: '=', val: true }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 20,
  interpretation: 'closed cards',
}, `SELECT c.name AS card_name FROM card c LEFT JOIN list l ON l.id=c.list_id
    WHERE c.is_closed = true AND coalesce(l.type,'') <> 'trash' AND lower(coalesce(l.name,'')) NOT LIKE '%archiv%'
    ORDER BY card_name ASC LIMIT 20`, ['is_closed = $']);

S('cards: label like bug', {
  source: 'cards',
  select: [{ col: 'card_name' }, { col: 'label_names' }],
  filters: [{ col: 'is_open', op: '=', val: true }, { col: 'label_names', op: 'like', val: 'bug' }],
  order_by: [{ col: 'card_name', dir: 'asc' }],
  limit: 100,
  interpretation: 'open cards labelled bug',
}, `SELECT c.name AS card_name,
      (SELECT string_agg(DISTINCT lb.name, ', ') FROM card_label cl JOIN label lb ON lb.id=cl.label_id
        WHERE cl.card_id=c.id AND lb.name IS NOT NULL AND btrim(lb.name)<>'') AS label_names
    FROM card c LEFT JOIN list l ON l.id=c.list_id WHERE ${OPEN}
    AND (SELECT string_agg(DISTINCT lb.name, ', ') FROM card_label cl JOIN label lb ON lb.id=cl.label_id
        WHERE cl.card_id=c.id AND lb.name IS NOT NULL AND btrim(lb.name)<>'') ILIKE '%bug%'
    ORDER BY card_name ASC LIMIT 100`, ['label_names', 'ILIKE']);

// ------------------------------------------------------------- runner
function normalize(v) {
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)) {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return ms;
  }
  if (typeof v === 'object' && v !== null) {
    if (Array.isArray(v)) return v.map(normalize);
    const out = {};
    for (const k of Object.keys(v)) out[k] = normalize(v[k]);
    return out;
  }
  return v;
}

function normalizeRows(rows) {
  return rows.map((r) => normalize(r));
}

function stable(rows) {
  return JSON.stringify(normalizeRows(rows));
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const db = cfg.database || {};
  const client = new Client(db);
  await client.connect();

  // Gold answers are computed independently from the base tables. planka_ro
  // cannot read base tables by design, so run gold SQL through psql as the
  // postgres superuser and compare JSON-normalised rows.
  function goldQuery(sql) {
    const wrapped = `SELECT coalesce(json_agg(row_to_json(x)), '[]'::json) FROM (${sql}) x`;
    const out = execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', db.database || 'planka', '-tA', '-c', wrapped], {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(out.trim() || '[]');
  }

  let pass = 0;
  const failures = [];
  for (const c of CASES) {
    let spec;
    try {
      spec = validateSpec(c.spec);
    } catch (e) {
      failures.push({ name: c.name, stage: 'validate', error: e.message });
      console.log(`FAIL(validate)\t${c.name}\t${e.message}`);
      continue;
    }
    let compiled;
    try {
      compiled = compileSpec(spec, { floorIso: FLOOR });
    } catch (e) {
      failures.push({ name: c.name, stage: 'compile', error: e.message });
      console.log(`FAIL(compile)\t${c.name}\t${e.message}`);
      continue;
    }
    const lower = compiled.sql.toLowerCase().replace(/"/g, '');
    const missing = (c.includes || []).filter((frag) => !lower.includes(String(frag).toLowerCase().replace(/"/g, '')));
    if (missing.length) {
      failures.push({ name: c.name, stage: 'shape', missing, sql: compiled.sql });
      console.log(`FAIL(shape)\t${c.name}\tmissing ${missing.join(', ')}`);
      continue;
    }

    try {
      const got = await client.query(compiled.sql, compiled.params);
      const goldRows = goldQuery(c.goldSql);
      if (stable(got.rows) !== stable(goldRows)) {
        failures.push({ name: c.name, stage: 'result', got: got.rows.slice(0, 10), gold: goldRows.slice(0, 10), sql: compiled.sql, goldSql: c.goldSql });
        console.log(`FAIL(result)\t${c.name}\tgot=${got.rows.length} gold=${goldRows.length}`);
        continue;
      }
      pass += 1;
      console.log(`PASS\t${c.name}`);
    } catch (e) {
      failures.push({ name: c.name, stage: 'run', error: e.message, sql: compiled.sql, params: compiled.params });
      console.log(`FAIL(run)\t${c.name}\t${e.message}`);
    }
  }

  await client.end();
  console.log(`\nSUMMARY ${pass}/${CASES.length} PASS`);
  if (failures.length) {
    console.log('FAILURE_DETAIL');
    console.log(JSON.stringify(failures.slice(0, 20), null, 2));
  }
  return failures.length ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error('fatal:', e.message);
  process.exit(2);
});

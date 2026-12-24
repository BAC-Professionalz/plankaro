'use strict';

const { byId } = require('./catalog');
const { runQuery } = require('./db');
const { resolveUser, resolveBoard } = require('./resolve');
const { getFloor, floorIso, floorLabel } = require('./floor');
const { quarterRange } = require('./period');
const { naiveUtcToIst, timestamptzToIst } = require('./sqltime');
const { queryCompletion } = require('./completion_v2');
// Completion behavior is config-driven via config.completionSource/config.completionRules (see docs/business_rules.md).

const PERFORMANCE_IDS = new Set(['R1', 'R2', 'R3']);
const V2_COMPLETION_IDS = new Set(['B1','B2','B3','B5','B11','R1','R2','R3']);
function useV2Completion(queryId, options) {
  const src = (options && options.completionSource) || (options && options.config && options.config.completionSource) || 'v1';
  return src === 'v2' && V2_COMPLETION_IDS.has(queryId);
}

const COMPLETION_IDS = new Set(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10']);
const ASSIGNED_COMPLETION_IDS = new Set(['B2', 'B3', 'B5']);
const MOVER_COMPLETION_IDS = new Set(['B1', 'B4', 'B6', 'B7', 'B8', 'B9']);
const BOTH_COMPLETION_IDS = new Set(['B10']);
const CUTOFF_DEFAULT = '2026-12-01T00:00:00+05:30';
const DATA_ANOMALY_NOTE = 'Data anomaly: 2026-12-03 trello-source event (move, Aaydee, "Code signature for FAyme and hans") occurs after cutoff; cutoff timestamp is primary for era, source is label only.';
const DEFINITION_ASSIGNED =
  'Completed tasks (credited to assigned members). Completed = moved into Done or Daily-completed-tasks. ' +
  'Each assigned member gets full credit (1 task) for a shared card; cards are not split. ' +
  'After cutoff: live assigned credit (current assignees, best effort). ' +
  'Each card counted once per person per period. The 94 bulk Daily-completed-tasks -> Archived moves are excluded.';
const DEFINITION_TRELLO_ERA =
  'Trello-era credit (best effort, members as at export). Completed = moved into Done or Daily-completed-tasks. ' +
  'Before cutoff: credit Trello members mapped to Planka users (full credit to each); fallback to mover when no mapped Trello member. ' +
  'Each card counted once per person per period. The 94 bulk Daily-completed-tasks -> Archived moves are excluded.';
const DEFINITION_MOVER =
  'Completed = moved into Done or Daily-completed-tasks. Credit: moved to Done by (mover). ' +
  'Headline metric is distinct cards; completion events shown separately where applicable. ' +
  'The 94 bulk Daily-completed-tasks -> Archived moves are excluded.';
const DEFINITION_BOTH =
  'Completed = moved into Done or Daily-completed-tasks. Shows both mover and current assignees (best effort). ' +
  'The 94 bulk Daily-completed-tasks -> Archived moves are excluded.';

function getCutoff(options) {
  const c = options && options.cutoffTrelloToPlanka ? String(options.cutoffTrelloToPlanka) : CUTOFF_DEFAULT;
  const d = new Date(c);
  return Number.isNaN(d.getTime()) ? new Date(CUTOFF_DEFAULT) : d;
}
function fmtIst(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false }).format(d).replace(',', '') + ' IST';
}
function metricMeta(queryId) {
  const map = {
    B2: { metric:'Completed project tasks per person (distinct cards)', counts:'distinct_cards_per_person_per_period', credit:'currently assigned members (full credit each, no split); assigned at query time', definition:'Completed = card moved to Done/Daily-completed-tasks by human action (project completion events). Automated daily-task moves excluded from this metric.' },
    B11:{ metric:'Completed project tasks (distinct card count)', counts:'distinct_cards', credit:'n/a (count only)', definition:'Distinct cards moved to Done/Daily-completed-tasks in period. Automated daily-task moves excluded from this metric.' },
    A5: { metric:'Overdue cards', counts:'cards', credit:'n/a', definition:'Open, due date past, not due-completed, not in Done/Daily-completed-tasks/Archive/internal archive. On Hold is included. Current-state (no reporting floor).' },
    A11:{ metric:'Total active cards vs archived', counts:'cards', credit:'n/a', definition:'Active = not archived and not in trash/internal archive list type; archived = archive list or internal archive list.' },
    A12:{ metric:'Cards on hold', counts:'cards', credit:'n/a', definition:'Open cards in On Hold list(s).' },
    A13:{ metric:'Cards currently in Doing', counts:'rows (person-card), summary also shows unique cards', credit:'n/a', definition:'Open cards in Doing list; unassigned shown separately.' },
    C1: { metric:'Comment count per person', counts:'comments', credit:'n/a', definition:'Comment events; pre-cutoff uses imported footer author/date when present.' },
    D6: { metric:'Daily tasks auto-moved (separate metric)', counts:'cards/list moves', credit:'not completion credit; separate operational metric', definition:'Cards in Daily-completed-tasks with list_changed_at near 20:00 IST window (heuristic). Direct DB script moves have no Planka user/action. Not mixed into project completion.' },
    D7: { metric:'Cards created in period (distinct cards)', counts:'distinct_cards', credit:'n/a (creation metric)', definition:'Cards whose created_at falls in the IST period. Shows creator and currently assigned members. Trash lists excluded.' },
    R1: { metric:'Monthly completed cards per person (distinct cards)', counts:'distinct_cards_per_person_per_month', credit:'currently assigned members (full credit each, no split); assigned at query time', definition:'Distinct cards moved to Done/Daily-completed-tasks by human action in the IST calendar month. Nightly auto-moves, trash and archive excluded. Total row is distinct cards overall, not the sum of people (shared cards count once per person).' },
    R2: { metric:'Quarterly completed cards per person with monthly breakdown', counts:'distinct_cards_per_person_per_month', credit:'currently assigned members (full credit each, no split); assigned at query time', definition:'Distinct completed cards per person per IST month and for the whole quarter. Nightly auto-moves, trash and archive excluded. Quarter total is distinct cards in the quarter, not the sum of monthly values.' },
    R3: { metric:'Top by completed cards (assigned credit)', counts:'distinct_cards_per_person_per_period', credit:'currently assigned members (full credit each, no split); assigned at query time', definition:'Top 3 people by distinct completed cards in the period, extended to include ties at 3rd place. Label is a completed-card ranking, not an overall performance verdict. Nightly auto-moves, trash and archive excluded.' },
  };
  return map[queryId] || { metric: queryId, counts:'rows', credit:'n/a', definition:'See intent SQL.' };
}
function eraForRange(from, to, cutoff) {
  const f = from ? new Date(from) : null;
  const t = to ? new Date(to) : null;
  if (t && t.getTime() <= cutoff.getTime()) return 'pre';
  if (f && f.getTime() >= cutoff.getTime()) return 'post';
  if (!f && !t) return 'span'; // all-time spans cutoff
  if (f && t) return 'span';
  if (!f && t && t.getTime() > cutoff.getTime()) return 'span';
  if (f && !t && f.getTime() < cutoff.getTime()) return 'span';
  return 'span';
}

// Pre-cutoff (Trello-era) completion credit: mapped Trello members get full credit;
// if no mapped Trello member, unmapped Trello members credited separately;
// if no Trello members at all, fallback to mover.
const TRELLO_CREDIT_CTE = `
  , trello_cur AS (
      SELECT a.ext_card_id, a.ext_member_id
      FROM (SELECT ext_card_id, ext_member_id, max(occurred_at) la FROM analytics.trello_action WHERE action_type='addMemberToCard' GROUP BY 1,2) a
      LEFT JOIN (SELECT ext_card_id, ext_member_id, max(occurred_at) lr FROM analytics.trello_action WHERE action_type='removeMemberFromCard' GROUP BY 1,2) r
        ON r.ext_card_id=a.ext_card_id AND r.ext_member_id=a.ext_member_id
      WHERE r.lr IS NULL OR a.la > r.lr
  )
  , tmap AS (
      SELECT tc.ext_card_id, tm.planka_user_id, u.display_name, tm.full_name AS trello_name, tm.username AS trello_username
      FROM trello_cur tc
      JOIN analytics.trello_member tm ON tm.ext_id=tc.ext_member_id
      LEFT JOIN analytics.v_users u ON u.id=tm.planka_user_id
  )
  , credit AS (
      SELECT DISTINCT
        COALESCE(e.card_id::text, e.card_ext_id) AS ck,
        COALESCE(u_m.display_name, CASE WHEN tm.trello_name IS NOT NULL THEN 'Unmapped: '||tm.trello_name ELSE e.display_name END) AS credited_to,
        CASE
          WHEN tm.planka_user_id IS NOT NULL THEN 'mapped_trello_member'
          WHEN tm.ext_card_id IS NOT NULL THEN 'unmapped_trello_member'
          ELSE 'mover_fallback'
        END AS credit_type
      FROM analytics.v_completion_events e
      LEFT JOIN tmap tm ON tm.ext_card_id = e.card_ext_id
      LEFT JOIN analytics.v_users u_m ON u_m.id = tm.planka_user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR tm.planka_user_id = $4 OR (tm.planka_user_id IS NULL AND e.user_id = $4))
  )`;

function trelloEraSql(queryId) {
  // Returns SQL for pre-cutoff era. Uses $1-$6 standard params.
  if (queryId === 'B2') {
    return `WITH base AS (SELECT 1) ${TRELLO_CREDIT_CTE}
      SELECT credited_to AS assigned_to,
             count(DISTINCT ck) AS tasks_completed,
             CASE WHEN bool_or(credit_type='unmapped_trello_member') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'unmapped_trello_member'
                  WHEN bool_or(credit_type='mover_fallback') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'mover_fallback'
                  ELSE 'mapped_trello_member' END AS credit_type
      FROM credit
      GROUP BY credited_to
      ORDER BY (CASE WHEN bool_or(credit_type='mapped_trello_member') THEN 0 WHEN bool_or(credit_type='mover_fallback') THEN 1 ELSE 2 END), tasks_completed DESC, assigned_to`;
  }
  if (queryId === 'B3') {
    return `WITH base AS (SELECT 1) ${TRELLO_CREDIT_CTE}
      SELECT credited_to AS assigned_to,
             count(DISTINCT ck) AS tasks_completed,
             CASE WHEN bool_or(credit_type='unmapped_trello_member') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'unmapped_trello_member'
                  WHEN bool_or(credit_type='mover_fallback') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'mover_fallback'
                  ELSE 'mapped_trello_member' END AS credit_type
      FROM credit
      GROUP BY credited_to
      ORDER BY (CASE WHEN bool_or(credit_type='mapped_trello_member') THEN 0 WHEN bool_or(credit_type='mover_fallback') THEN 1 ELSE 2 END), tasks_completed DESC, assigned_to
      LIMIT 1`;
  }
  if (queryId === 'B5') {
    return `WITH trello_cur AS (
      SELECT a.ext_card_id, a.ext_member_id
      FROM (SELECT ext_card_id, ext_member_id, max(occurred_at) la FROM analytics.trello_action WHERE action_type='addMemberToCard' GROUP BY 1,2) a
      LEFT JOIN (SELECT ext_card_id, ext_member_id, max(occurred_at) lr FROM analytics.trello_action WHERE action_type='removeMemberFromCard' GROUP BY 1,2) r
        ON r.ext_card_id=a.ext_card_id AND r.ext_member_id=a.ext_member_id
      WHERE r.lr IS NULL OR a.la > r.lr
    ), tmap AS (
      SELECT tc.ext_card_id, tm.planka_user_id, u.display_name, tm.full_name AS trello_name
      FROM trello_cur tc
      JOIN analytics.trello_member tm ON tm.ext_id=tc.ext_member_id
      LEFT JOIN analytics.v_users u ON u.id=tm.planka_user_id
    ), credit AS (
      SELECT DISTINCT
        date_trunc('month', e.occurred_at)::date AS month,
        COALESCE(e.card_id::text, e.card_ext_id) AS ck,
        COALESCE(u_m.display_name, CASE WHEN tm.trello_name IS NOT NULL THEN 'Unmapped: '||tm.trello_name ELSE e.display_name END) AS credited_to,
        CASE WHEN tm.planka_user_id IS NOT NULL THEN 'mapped_trello_member' WHEN tm.ext_card_id IS NOT NULL THEN 'unmapped_trello_member' ELSE 'mover_fallback' END AS credit_type
      FROM analytics.v_completion_events e
      LEFT JOIN tmap tm ON tm.ext_card_id = e.card_ext_id
      LEFT JOIN analytics.v_users u_m ON u_m.id = tm.planka_user_id
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)
        AND ($4::bigint IS NULL OR tm.planka_user_id = $4 OR (tm.planka_user_id IS NULL AND e.user_id = $4))
    )
    SELECT month, credited_to AS assigned_to, count(DISTINCT ck) AS tasks_completed,
           CASE WHEN bool_or(credit_type='unmapped_trello_member') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'unmapped_trello_member'
                WHEN bool_or(credit_type='mover_fallback') AND NOT bool_or(credit_type='mapped_trello_member') THEN 'mover_fallback'
                ELSE 'mapped_trello_member' END AS credit_type
    FROM credit
    GROUP BY month, credited_to
    ORDER BY month DESC, tasks_completed DESC, assigned_to`;
  }
  return null;
}

function label(column) {
  return String(column)
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function fmt(value) {
  if (value === null || value === undefined) return '—';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(value);
  return String(value);
}

function summarise(query, columns, rows, extras = {}) {
  if (!rows.length) {
    if (ASSIGNED_COMPLETION_IDS.has(query.id)) {
      const none = extras.noAssigneeCards ? ` ${extras.noAssigneeCards} completed card(s) had no assignee.` : '';
      return `No assigned-completion records.${none}`;
    }
    if (query.id === 'B1') return 'No completed cards found in that period.';
    if (query.id === 'A6') {
      const n = Number.isFinite(Number(extras.stuckDays)) ? Number(extras.stuckDays) : 7;
      return `No cards stuck ${n}+ days (open cards in active work lists: To Do, Doing, On Hold tasks, tasks daily; excludes Done/Daily-completed-tasks/Archive/trash).`;
    }
    return 'No matching records.';
  }

  if (query.id === 'G3') {
    const total = rows.length;
    const active = rows.filter((r) => String(r.status).toLowerCase() === 'active').length;
    const deactivated = total - active;
    return `There are ${total} users in Planka (${active} active, ${deactivated} deactivated).`;
  }
  if (query.id === 'A5') {
    const ex = extras.a5Excluded || [];
    const exTotal = ex.reduce((a, r) => a + (Number(r.n) || 0), 0);
    const exByList = ex.map((r) => `${r.list_name} (${r.n})`).join(', ');
    const activeCount = rows.length;
    const base = `${activeCount} active overdue card(s) by definition (open, due date past, not due-completed; excludes Done/Daily-completed-tasks/Archive/internal archive). On Hold is included.`;
    const note = exTotal ? ` ${exTotal} overdue card(s) excluded by definition: ${exByList}.` : ' No overdue cards excluded by definition.';
    return base + note;
  }
  if (query.id === 'A6') {
    const n = Number.isFinite(Number(extras.stuckDays)) ? Number(extras.stuckDays) : 7;
    const nCards = rows.length;
    const head = nCards === 1 ? `1 card stuck ${n}+ days` : `${nCards} cards stuck ${n}+ days`;
    return `${head} (open cards in active work lists: To Do, Doing, On Hold tasks, tasks daily; excludes Done/Daily-completed-tasks/Archive/trash). Most stuck first.`;
  }
  if (query.id === 'A11' && rows[0]) {
    const r = rows[0];
    return `There are ${fmt(r.cards_not_archived)} cards not archived and ${fmt(r.archived_cards)} archived (${fmt(r.archived_in_archive_list)} in Archive list, ${fmt(r.archived_internal_system)} in internal system archive).`;
  }
  if (query.id === 'G4' && rows[0]) {
    const n = Number(rows[0].board_count ?? rows[0].count ?? rows.length);
    return `There ${n === 1 ? 'is' : 'are'} ${n} board${n === 1 ? '' : 's'} in Planka.`;
  }
  if (query.id === 'G5' && rows[0]) {
    const n = Number(rows[0].project_count ?? rows[0].count ?? rows.length);
    return `There ${n === 1 ? 'is' : 'are'} ${n} project${n === 1 ? '' : 's'} in Planka.`;
  }
  if (query.id === 'A12') {
    const cards = rows.length;
    const assignments = rows.reduce((n, r) => {
      const names = String(r.assignee || '').trim();
      if (!names || names === '(Unassigned)') return n;
      return n + names.split(',').filter((s) => s.trim()).length;
    }, 0);
    const head = cards === 1 ? 'There is 1 card on hold.' : `There are ${cards} cards on hold.`;
    const unassignedCards = rows.filter((r) => String(r.assignee || '').trim() === '(Unassigned)').length;
    const personRows = assignments + unassignedCards;
    const note = personRows > cards
      ? ` Members are listed per card (${personRows} person-rows collapsed to ${cards} card rows).`
      : ' Members are listed per card.';
    return head + note;
  }
  if (query.id === 'A13') {
    const uniqueCards = new Set(rows.map((r) => `${r.board_name}|${r.list_name}|${r.card_name}`)).size;
    const unassigned = rows.filter((r) => r.display_name === '(Unassigned)').length;
    return `${uniqueCards} distinct Doing card(s) across ${rows.length} person-row(s) (${unassigned} unassigned row(s)).`;
  }
  if (query.id === 'A4') {
    return `${rows.length} unassigned open card(s) (active/non-trash lists only; cards in Planka internal archive lists are excluded).`;
  }
  if (query.id === 'D4') {
    const uniqueCards = new Set(rows.map((r) => `${r.board_name}|${r.list_name}|${r.card_name}`)).size;
    return `${uniqueCards} distinct assigned card(s) across ${rows.length} person-row(s).`;
  }
  if (query.id === 'B1') {
    const uniqueCards = new Set(rows.map((r) => `${r.board_name}|${r.card_name}|${r.completed_on}`)).size;
    return `${uniqueCards} completed card(s) (${rows.length} completion event(s)).`;
  }
  if (query.id === 'B11') {
    const r = rows[0] || {};
    const distinct = Number(r.distinct_cards_completed || 0);
    const events = Number(r.completion_events || 0);
    return `${distinct} distinct card(s) completed (${events} completion event(s)).`;
  }
  if (query.id === 'D6') {
    const likely = rows.filter(r => r.move_type === 'likely_auto_move_script').length;
    const other = rows.length - likely;
    return `${rows.length} card(s) in Daily-completed-tasks in this view (${likely} likely auto-moved by nightly script ~20:00 IST, ${other} manual/other). This is a separate metric — not project completion credit.`;
  }
  if (query.id === 'D7') {
    return `${rows.length} card(s) created in the selected period.`;
  }
  if (query.id === 'C1') {
    const total = rows.reduce((a,r)=>a+Number(r.comments||0),0);
    return `${rows.length} person(s), ${total} comment(s) in period.`;
  }
  if (ASSIGNED_COMPLETION_IDS.has(query.id)) {
    const top = rows[0];
    const who = top.assigned_to || top.display_name || '—';
    const n = top.tasks_completed ?? top.cards_completed ?? '—';
    const totalUnique = extras.uniqueCompletedCards != null ? ` Unique completed cards in period: ${extras.uniqueCompletedCards}.` : '';
    const noAsg = extras.noAssigneeCards ? ` ${extras.noAssigneeCards} completed card(s) had no assignee.` : '';
    return `Completed tasks (credited to assigned members). ${rows.length} person(s). Top: ${who} — ${n} task(s).${totalUnique}${noAsg}`;
  }

  if (rows.length === 1 && columns.length <= 3) {
    return columns.map((c) => `${label(c)}: ${fmt(rows[0][c])}`).join(' · ');
  }

  const top = rows[0];
  const bits = columns.slice(0, 4).map((c) => `${label(c)} ${fmt(top[c])}`);
  const noun = rows.length === 1 ? 'row' : 'rows';
  return `${rows.length} ${noun}. Top result — ${bits.join(' · ')}.`;
}

function sourceFor(from, to, coverage) {
  const plankaStart = coverage.plankaStart ? new Date(coverage.plankaStart) : null;
  const exportEnd = coverage.end ? new Date(coverage.end) : null;

  const f = from ? new Date(from) : null;
  const t = to ? new Date(to) : new Date();

  if (plankaStart && t <= plankaStart) return 'trello_export (historical)';
  if (plankaStart && f && f >= plankaStart) return 'planka_live (authoritative)';
  if (exportEnd && t <= exportEnd) return 'trello_export (historical)';
  return 'mixed (trello_export + planka_live)';
}

function istDateParts(iso) {
  const d = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get('year'), month: get('month'), day: get('day') };
}
function monthKey(iso) {
  const p = istDateParts(iso);
  return `${p.year}-${String(p.month).padStart(2, '0')}`;
}
function monthLabel(key) {
  const [y, m] = String(key).split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC', month: 'short', year: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, 1, 12, 0, 0)));
}
function quarterParts(iso) {
  const p = istDateParts(iso);
  return { year: p.year, quarter: Math.floor((p.month - 1) / 3) + 1 };
}
function quarterLabel(iso) {
  const q = quarterParts(iso);
  return `Q${q.quarter} ${q.year}`;
}

/** Top-N by distinct completed cards, extended to include ties at Nth place. */
function selectTopWithTies(rows, n = 3) {
  const sorted = [...rows].sort((a, b) => (
    Number(b.distinct_cards_completed) - Number(a.distinct_cards_completed)
    || String(a.assigned_to).localeCompare(String(b.assigned_to))
  ));
  const out = [];
  for (const r of sorted) {
    if (out.length < n) out.push(r);
    else if (Number(r.distinct_cards_completed) === Number(out[n - 1].distinct_cards_completed)) out.push(r);
    else break;
  }
  let prev = null;
  let rank = 0;
  return out.map((r, i) => {
    const c = Number(r.distinct_cards_completed);
    if (c !== prev) { rank = i + 1; prev = c; }
    return { ...r, rank };
  });
}

async function runArchiveCount(pool, query, intent, options = {}) {
  const started = Date.now();
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const q = async (sql, values) => (await pool.query(sql, values)).rows;
  // Counts from SQL at runtime (never hardcoded).
  const rows = await q(`
    SELECT
      count(DISTINCT vc.card_id) FILTER (
        WHERE lower(trim(coalesce(vc.list_name,''))) IN ('archive','archived')
          AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND lower(coalesce(vl.list_type,'')) <> 'trash')
      )::int AS in_archive_list,
      count(DISTINCT vc.card_id) FILTER (
        WHERE (lower(trim(coalesce(vc.list_name,''))) NOT IN ('archive','archived') OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id))
          AND (NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id)
               OR lower(coalesce((SELECT vl2.list_type FROM analytics.v_lists vl2 WHERE vl2.list_id = vc.list_id LIMIT 1),'')) = 'trash')
          AND (lower(trim(coalesce(vc.list_name,''))) IN ('archive','archived')
               OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id))
      )::int AS internal_archive,
      count(DISTINCT vc.card_id) FILTER (
        WHERE (
          (lower(trim(coalesce(vc.list_name,''))) IN ('archive','archived')
            AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND lower(coalesce(vl.list_type,'')) <> 'trash'))
          OR
          (NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id))
        )
      )::int AS total_archived
    FROM analytics.v_cards vc
  `);
  const r = rows[0] || {};
  const inArchiveList = Number(r.in_archive_list || 0);
  // internal archive = cards with no active list in v_lists (internal/system archived), excluding those in visible Archive list
  const internalRows = await q(`
    SELECT count(DISTINCT vc.card_id)::int AS n
      FROM analytics.v_cards vc
     WHERE NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id)
  `);
  const internalArchive = Number((internalRows[0]||{}).n || 0);
  const total = inArchiveList + internalArchive;
  const summary = `${total} archived cards: ${inArchiveList} in the Archive list and ${internalArchive} in the internal archive.`;
  return {
    ok: true, mode: options.mode || 'report',
    intent: { id: 'A7', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
    params: {},
    answer: {
      summary,
      columns: ['archived_total','in_archive_list','internal_archive'],
      rows: [{ archived_total: total, in_archive_list: inArchiveList, internal_archive: internalArchive }],
      rowCount: 1,
    },
    meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, latencyMs: Date.now()-started },
  };
}

async function runListLookup(pool, query, intent, options = {}) {
  const started = Date.now();
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const text = String(intent.list || intent.text || '').trim();
  const q = async (sql, values) => (await pool.query(sql, values)).rows;

  // Real list names at run time (exclude trash; include user-facing Archive list).
  const allLists = await q(`
    SELECT list_id, list_name, list_type
      FROM analytics.v_lists
     WHERE lower(coalesce(list_type,'')) <> 'trash'
     ORDER BY list_name`);
  const norm = (v) => String(v||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const listByNorm = new Map();
  for (const l of allLists) listByNorm.set(norm(l.list_name), l);

  // short forms / aliases
  const alias = {
    'on hold': 'on hold tasks',
    'onhold': 'on hold tasks',
    'hold': 'on hold tasks',
    'todo': 'to do',
    'to-do': 'to do',
    'daily completed': 'daily-completed-tasks',
    'daily completed tasks': 'daily-completed-tasks',
    'daily-completed tasks': 'daily-completed-tasks',
    'tasks daily list': 'tasks daily',
    'task daily': 'tasks daily',
    'archive': 'archive',
    'archived': 'archive',
    'archived cards': 'archive',
    'archived card': 'archive',
  };

  const resolveList = (raw) => {
    let t = String(raw||'').trim();
    t = t.replace(/\s+(?:list|column)\s*$/i,'').trim();
    t = t.replace(/^(?:the\s+)?/i,'').trim();
    const n = norm(t);
    if (!n) return null;
    if (listByNorm.has(n)) return listByNorm.get(n);
    const a = alias[n] || alias[n.replace(/\s+/g,' ')] || null;
    if (a && listByNorm.has(norm(a))) return listByNorm.get(norm(a));
    // try alias on raw without stripping 'list' twice
    const n2 = norm(String(raw||'').trim());
    const a2 = alias[n2];
    if (a2 && listByNorm.has(norm(a2))) return listByNorm.get(norm(a2));
    // prefix/contains match (unique)
    const candidates = allLists.filter(l => {
      const ln = norm(l.list_name);
      return ln === n || ln.includes(n) || n.includes(ln);
    });
    if (candidates.length === 1) return candidates[0];
    // token overlap best match
    const toks = n.split(' ').filter(Boolean);
    let best = null; let bestScore = 0; let bestCount = 0;
    for (const l of allLists) {
      const ln = norm(l.list_name);
      const lt = new Set(ln.split(' ').filter(Boolean));
      let score = 0;
      for (const t of toks) if (lt.has(t)) score++;
      if (score > bestScore) { bestScore = score; best = l; bestCount = 1; }
      else if (score === bestScore && score > 0) { bestCount++; }
    }
    if (best && bestScore > 0 && bestCount === 1) return best;
    return null;
  };

  const matchedList = resolveList(text);
  const available = allLists.map(l => l.list_name);

  if (!text) {
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'L1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { list: null },
      answer: { summary: `Which list do you mean? Available lists: ${available.join(', ')}.`, columns: ['list_name'], rows: available.map(n=>({list_name:n})), rowCount: available.length },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, answerKind:'clarification', answerLabel:'Clarification needed', latencyMs: Date.now()-started },
    };
  }

  if (!matchedList) {
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'L1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { list: text },
      answer: {
        summary: `I couldn't find a list named "${text}". Available lists: ${available.join(', ')}.`,
        columns: ['list_name'],
        rows: available.map(n=>({list_name:n})),
        rowCount: available.length,
      },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, answerKind:'clarification', answerLabel:'Clarification needed', latencyMs: Date.now()-started },
    };
  }

  const listName = matchedList.list_name;
  const isArchiveList = norm(listName) === 'archive' || norm(listName) === 'archived';
  // Archive = user-facing archived cards (list named Archive). Exclude trash.
  // For non-archive lists, exclude closed cards in trash/internal-archive contexts as before.
  const whereSql = isArchiveList
    ? `WHERE EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
       AND lower(trim(vc.list_name)) = lower(trim($1))`
    : `WHERE NOT vc.is_closed
       AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
       AND lower(trim(vc.list_name)) = lower(trim($1))`;
  const countRows = await q(`
    SELECT count(DISTINCT vc.card_id)::int AS n
      FROM analytics.v_cards vc
     ${whereSql}`, [listName]);
  const total = (countRows[0] && Number(countRows[0].n)) || 0;

  const limit = isArchiveList ? 50 : 500;
  const rows = await q(`
    SELECT vc.card_id,
           vc.card_name AS title,
           COALESCE(NULLIF(string_agg(DISTINCT vu.display_name, ', ' ORDER BY vu.display_name), ''), 'Unassigned') AS members,
           to_char(${naiveUtcToIst('vc.due_date')}, 'YYYY-MM-DD') AS due_date,
           to_char(${naiveUtcToIst('vc.list_changed_at')}, 'YYYY-MM-DD HH24:MI') AS last_moved_ist
      FROM analytics.v_cards vc
      LEFT JOIN analytics.v_card_members vcm ON vcm.card_id = vc.card_id
      LEFT JOIN analytics.v_users vu ON vu.id = vcm.user_id
     ${whereSql}
     GROUP BY vc.card_id, vc.card_name, vc.due_date, vc.list_changed_at
     ORDER BY vc.list_changed_at DESC NULLS LAST, vc.card_name ASC
     LIMIT ${limit}`, [listName]);

  const shown = rows.length;
  const capped = shown < total;
  let summary = capped
    ? `${total} cards in ${listName} (showing ${shown} of ${total}).`
    : `${total} cards in ${listName}.`;
  if (isArchiveList) {
    const internalRows = await q(`SELECT count(DISTINCT vc.card_id)::int AS n FROM analytics.v_cards vc WHERE NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id)`);
    const internalArchive = Number((internalRows[0]||{}).n || 0);
    if (internalArchive > 0) {
      summary += ` ${internalArchive} more cards are in the internal archive (not listed).`;
    }
  }

  return {
    ok: true, mode: options.mode || 'report',
    intent: { id: 'L1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
    params: { list: listName },
    answer: {
      summary,
      columns: ['card_id','title','members','due_date','last_moved_ist'],
      rows: rows.map(r => ({ card_id: String(r.card_id), title: r.title, members: r.members || 'Unassigned', due_date: r.due_date || '', last_moved_ist: r.last_moved_ist || '' })),
      rowCount: rows.length,
    },
    meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, latencyMs: Date.now()-started, totalCount: total, capped },
  };
}

async function runListCommentLookup(pool, query, intent, options = {}) {
  const started = Date.now();
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const text = (intent.text || intent.list || '').trim();
  const q = async (sql, values) => (await pool.query(sql, values)).rows;

  const norm = (v) => String(v||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const allLists = await q(`
    SELECT DISTINCT l.list_name
      FROM analytics.v_lists l
     WHERE lower(coalesce(l.list_type,'')) <> 'trash'
     ORDER BY l.list_name
  `);
  const listByNorm = new Map();
  for (const l of allLists) listByNorm.set(norm(l.list_name), l);

  const alias = {
    'on hold': 'on hold tasks',
    'onhold': 'on hold tasks',
    'hold': 'on hold tasks',
    'todo': 'to do',
    'to-do': 'to do',
    'daily completed': 'daily-completed-tasks',
    'daily completed tasks': 'daily-completed-tasks',
    'daily-completed tasks': 'daily-completed-tasks',
    'tasks daily list': 'tasks daily',
    'task daily': 'tasks daily',
    'archive': 'archive',
    'archived': 'archive',
    'archived cards': 'archive',
    'archived card': 'archive',
  };

  const resolveList = (raw) => {
    let t = String(raw||'').trim();
    t = t.replace(/\s+(?:list|column)\s*$/i,'').trim();
    t = t.replace(/^(?:the\s+)?/i,'').trim();
    const n = norm(t);
    if (!n) return null;
    if (listByNorm.has(n)) return listByNorm.get(n);
    const a = alias[n] || alias[n.replace(/\s+/g,' ')] || null;
    if (a && listByNorm.has(norm(a))) return listByNorm.get(norm(a));
    const n2 = norm(String(raw||'').trim());
    const a2 = alias[n2];
    if (a2 && listByNorm.has(norm(a2))) return listByNorm.get(norm(a2));
    const candidates = allLists.filter(l => {
      const ln = norm(l.list_name);
      return ln === n || ln.includes(n) || n.includes(ln);
    });
    if (candidates.length === 1) return candidates[0];
    const toks = n.split(' ').filter(Boolean);
    let best = null; let bestScore = 0; let bestCount = 0;
    for (const l of allLists) {
      const ln = norm(l.list_name);
      const lt = new Set(ln.split(' ').filter(Boolean));
      let score = 0;
      for (const tok of toks) if (lt.has(tok)) score++;
      if (score > bestScore) { bestScore = score; best = l; bestCount = 1; }
      else if (score === bestScore && score > 0) { bestCount++; }
    }
    if (best && bestScore > 0 && bestCount === 1) return best;
    return null;
  };

  const matchedList = resolveList(text);
  const available = allLists.map(l => l.list_name);

  if (!text) {
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'LC1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { list: null },
      answer: { summary: `Which list do you mean? Available lists: ${available.join(', ')}.`, columns: ['list_name'], rows: available.map(n=>({list_name:n})), rowCount: available.length },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, floorExempt: true, answerKind:'clarification', answerLabel:'Clarification needed', latencyMs: Date.now()-started },
    };
  }

  if (!matchedList) {
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'LC1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { list: text },
      answer: {
        summary: `I couldn't find a list named "${text}". Available lists: ${available.join(', ')}.`,
        columns: ['list_name'],
        rows: available.map(n=>({list_name:n})),
        rowCount: available.length,
      },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, floorExempt: true, answerKind:'clarification', answerLabel:'Clarification needed', latencyMs: Date.now()-started },
    };
  }

  const listName = matchedList.list_name;
  const isArchiveList = norm(listName) === 'archive' || norm(listName) === 'archived';
  // Same list matching as L1, including Archive. Comments are not limited by reporting floor.
  const cardWhereSql = isArchiveList
    ? `WHERE EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
       AND lower(trim(vc.list_name)) = lower(trim($1))`
    : `WHERE NOT vc.is_closed
       AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
       AND lower(trim(vc.list_name)) = lower(trim($1))`;

  const allRows = await q(`
    SELECT c.card_id::text AS card_id,
           c.card_name AS card_title,
           COALESCE(NULLIF(trim(c.display_name),''), NULLIF(trim(c.username),''), 'Unknown') AS author,
           to_char(${timestamptzToIst('c.occurred_at')}, 'YYYY-MM-DD HH24:MI') AS time_ist,
           c.comment_text
      FROM analytics.v_comments_effective c
      JOIN analytics.v_cards vc ON vc.card_id = c.card_id
     ${cardWhereSql}
     ORDER BY c.occurred_at DESC NULLS LAST, c.card_id DESC
  `, [listName]);

  const total = allRows.length;
  const cardCount = new Set(allRows.map(r => String(r.card_id))).size;
  const limit = 50;
  const shownRows = allRows.slice(0, limit);
  const shown = shownRows.length;

  let summary;
  if (total === 0) {
    summary = `No comments on cards in ${listName}.`;
  } else {
    summary = `${total} comments on ${cardCount} cards in ${listName}.`;
    if (shown < total) summary += ` (showing ${shown} of ${total})`;
  }

  return {
    ok: true, mode: options.mode || 'report',
    intent: { id: 'LC1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
    params: { list: listName },
    answer: {
      summary,
      columns: ['card_id','card_title','author','time_ist','comment_text'],
      rows: shownRows.map(r => ({ card_id: String(r.card_id), card_title: r.card_title || '', author: r.author || '', time_ist: r.time_ist || '', comment_text: r.comment_text || '' })),
      rowCount: shownRows.length,
    },
    meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, floorExempt: true, latencyMs: Date.now()-started, totalCount: total, capped: shown < total },
  };
}

async function runTicketLookup(pool, query, intent, options = {}) {
  const started = Date.now();
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const board = await resolveBoard(pool, intent.board);
  const text = (intent.text || '').trim();
  // runQuery() fixes $1..$6 to (timestamptz,timestamptz,bigint,bigint,int,text);
  // this lookup uses different param types, so query directly (read-only SELECTs).
  const q = async (sql, values) => (await pool.query(sql, values)).rows;
  if (!text) {
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'T1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { text: null },
      answer: { summary: 'Tell me which card to look up, e.g. "ticket lookup pbx server updation".', columns: ['suggestion'], rows: [{ suggestion: 'ticket lookup "pbx server updation"' }, { suggestion: 'card details "Gemini CI-CD upgarde"' }], rowCount: 2 },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, answerKind:'clarification', answerLabel:'Clarification needed' },
    };
  }

  const norm = (v) => String(v||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const isId = /^\d{5,}$/.test(text);
  const normText = norm(text);
  const normSql = (expr) => `trim(regexp_replace(lower(${expr}), '[^a-z0-9]+', ' ', 'g'))`;
  const fullText = (intent && intent.textFull && norm(intent.textFull) !== normText) ? String(intent.textFull).trim() : null;
  let cardRows = [];
  if (isId) {
    cardRows = await q(`
      SELECT vc.card_id, vc.board_name, vc.card_name, vc.list_name,
             to_char(${naiveUtcToIst('vc.due_date')},'YYYY-MM-DD') AS due_ist,
             CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status,
             to_char(${naiveUtcToIst('vc.created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
             to_char(${naiveUtcToIst('vc.list_changed_at')},'YYYY-MM-DD HH24:MI') AS last_moved_ist
        FROM analytics.v_cards vc
       WHERE vc.card_id = $1
       LIMIT 5`, [text]);
  }
  // FIRST: exact normalized-title match on full text before trailing label word removal.
  // If exactly one card matches, use it. Only if none matches, fall back to cleaned-text behavior.
  if (!cardRows.length && fullText) {
    const fullRows = await q(`
      SELECT vc.card_id, vc.board_name, vc.card_name, vc.list_name,
             to_char(${naiveUtcToIst('vc.due_date')},'YYYY-MM-DD') AS due_ist,
             CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status,
             to_char(${naiveUtcToIst('vc.created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
             to_char(${naiveUtcToIst('vc.list_changed_at')},'YYYY-MM-DD HH24:MI') AS last_moved_ist
        FROM analytics.v_cards vc
       WHERE ($1::bigint IS NULL OR vc.board_id=$1)
         AND ${normSql('vc.card_name')} = ${normSql('$2')}
       ORDER BY length(vc.card_name) ASC, vc.list_changed_at DESC NULLS LAST
       LIMIT 20`, [board ? board.id : null, fullText]);
    const fullExact = fullRows.filter(r => norm(r.card_name) === norm(fullText));
    if (fullExact.length === 1) {
      cardRows = fullExact;
    }
  }
  if (!cardRows.length) {
    cardRows = await q(`
      SELECT vc.card_id, vc.board_name, vc.card_name, vc.list_name,
             to_char(${naiveUtcToIst('vc.due_date')},'YYYY-MM-DD') AS due_ist,
             CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status,
             to_char(${naiveUtcToIst('vc.created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
             to_char(${naiveUtcToIst('vc.list_changed_at')},'YYYY-MM-DD HH24:MI') AS last_moved_ist
        FROM analytics.v_cards vc
       WHERE ($1::bigint IS NULL OR vc.board_id=$1)
         AND (${normSql('vc.card_name')} = ${normSql('$2')}
              OR ${normSql('vc.card_name')} LIKE '%' || ${normSql('$2')} || '%'
              OR vc.card_name ILIKE $3)
       ORDER BY (${normSql('vc.card_name')} = ${normSql('$2')}) DESC,
                (${normSql('vc.card_name')} LIKE ${normSql('$2')} || '%') DESC,
                length(vc.card_name) ASC,
                vc.list_changed_at DESC NULLS LAST
       LIMIT 20`, [board ? board.id : null, text, `%${text}%`]);
  }
  // If no exact/partial match, retry by dropping trailing filler words only (not real title words).
  if (!cardRows.length) {
    const filler = new Set(['please','pls','plz','thanks','thank','you','now','here','for','me','the','a','an','on','of','about']);
    const labelWords = new Set(['card','ticket','task','item','issue']);
    const words = text.split(/\s+/).filter(Boolean);
    // only drop if trailing words are filler/pleasantry; drop label words (task protected from leaving <2 words)
    let cut = words.length;
    while (cut > 2 && filler.has(words[cut-1].toLowerCase())) cut--;
    while (cut >= 2 && labelWords.has(words[cut-1].toLowerCase())) {
      const label = words[cut-1].toLowerCase();
      const remaining = cut - 1;
      const canStrip = (label === 'task') ? (remaining >= 2) : (remaining >= 1);
      if (!canStrip) break;
      cut--;
    }
    if (cut < words.length) {
      const shorter = words.slice(0, cut).join(' ');
      const rowsTry = await q(`
        SELECT vc.card_id, vc.board_name, vc.card_name, vc.list_name,
               to_char(${naiveUtcToIst('vc.due_date')},'YYYY-MM-DD') AS due_ist,
               CASE WHEN vc.is_closed THEN 'closed' ELSE 'open' END AS status,
               to_char(${naiveUtcToIst('vc.created_at')},'YYYY-MM-DD HH24:MI') AS created_ist,
               to_char(${naiveUtcToIst('vc.list_changed_at')},'YYYY-MM-DD HH24:MI') AS last_moved_ist
          FROM analytics.v_cards vc
         WHERE ($1::bigint IS NULL OR vc.board_id=$1)
           AND (${normSql('vc.card_name')} = ${normSql('$2')}
                OR ${normSql('vc.card_name')} LIKE '%' || ${normSql('$2')} || '%'
                OR vc.card_name ILIKE $3)
         ORDER BY (${normSql('vc.card_name')} = ${normSql('$2')}) DESC,
                  length(vc.card_name) ASC,
                  vc.list_changed_at DESC NULLS LAST
         LIMIT 20`, [board ? board.id : null, shorter, `%${shorter}%`]);
      if (rowsTry.length === 1) { cardRows = rowsTry; }
      else {
        const exact = rowsTry.filter(r => norm(r.card_name) === norm(shorter));
        if (exact.length === 1) cardRows = exact;
        else if (rowsTry.length > 1) cardRows = rowsTry;
      }
    }
  }
  if (!cardRows.length) {
    // Closest-title suggestions (normalised similarity) for not-found.
    const toks = normText.split(' ').filter(t => t.length >= 2);
    let suggestions = [];
    if (toks.length) {
      const like = `%${toks.slice(0,3).join('%')}%`;
      suggestions = await q(`
        SELECT vc.card_id, vc.card_name, vc.list_name
          FROM analytics.v_cards vc
         WHERE ($1::bigint IS NULL OR vc.board_id=$1)
           AND (${normSql('vc.card_name')} LIKE $2 OR vc.card_name ILIKE $2)
         ORDER BY length(vc.card_name) ASC
         LIMIT 5`, [board ? board.id : null, like]);
    }
    if (!suggestions.length) {
      // fallback: token-by-token OR
      const first = toks[0] || text;
      suggestions = await q(`
        SELECT vc.card_id, vc.card_name, vc.list_name
          FROM analytics.v_cards vc
         WHERE ($1::bigint IS NULL OR vc.board_id=$1)
           AND vc.card_name ILIKE $2
         ORDER BY length(vc.card_name) ASC
         LIMIT 5`, [board ? board.id : null, `%${first}%`]).catch(()=>[]);
    }
    return {
      ok: true, mode: options.mode || 'report',
      intent: { id: 'T1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
      params: { text, board: board ? board.name : null },
      answer: {
        summary: `I couldn't find a card with that name. Please give the card name (or card id).`,
        columns: ['card_id','card_name','list_name'],
        rows: suggestions.map(r => ({ card_id: String(r.card_id), card_name: r.card_name, list_name: r.list_name })),
        rowCount: suggestions.length,
      },
      meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, answerKind:'clarification', answerLabel:'Clarification needed' },
    };
  }
  let card = cardRows[0];
  if (cardRows.length > 1) {
    const exactMatches = cardRows.filter(r => norm(r.card_name) === normText);
    if (exactMatches.length === 1) {
      // Exact normalised title match wins (unique).
      card = exactMatches[0];
    } else {
      // Ambiguous: multiple exact-name cards, or several partial matches with no unique exact match.
      // Deduplicate by card_id for display but keep true count logic.
      const seen = new Set();
      const uniq = [];
      for (const r of cardRows) { const k=String(r.card_id); if (seen.has(k)) continue; seen.add(k); uniq.push(r); }
      return {
        ok: true, mode: options.mode || 'report',
        intent: { id: 'T1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
        params: { text, board: board ? board.name : null },
        answer: {
          summary: `I found ${uniq.length} cards matching "${text}". Which one do you mean? Reply with the card name or card id.`,
          columns: ['card_id','card_name','list_name','status','last_moved_ist'],
          rows: uniq.slice(0,10).map(r => ({ card_id: String(r.card_id), card_name: r.card_name, list_name: r.list_name, status: r.status, last_moved_ist: r.last_moved_ist })),
          rowCount: uniq.length,
        },
        meta: { reportMode: true, certified: true, floor: floorIsoValue, floorLabel: floorText, floorExempt: true, answerKind:'clarification', answerLabel:'Clarification needed' },
      };
    }
  }
  const cardId = card.card_id;

  let members = await q(`
    SELECT u.display_name AS name, 'current' AS source
      FROM analytics.v_card_members m
      JOIN analytics.v_users u ON u.id=m.user_id
     WHERE m.card_id = $1
     ORDER BY u.display_name`, [cardId]);
  let memberSource = 'current';
  if (!members.length) {
    members = await q(`
      SELECT DISTINCT COALESCE(tm.planka_name, tm.trello_name) AS name, 'trello-era (imported)' AS source
        FROM analytics.v_trello_card_members tm
        JOIN analytics.trello_card tc ON tc.ext_id = tm.ext_card_id
       WHERE tc.planka_card_id = $1
       ORDER BY 1`, [cardId]);
    memberSource = members.length ? 'trello-era (imported)' : 'none';
  }

  const commentsRows = await q(`
    SELECT to_char(${timestamptzToIst('c.occurred_at')},'YYYY-MM-DD HH24:MI') AS when_ist,
           COALESCE(c.display_name,'(unknown)') AS who,
           c.comment_text AS detail,
           CASE
             WHEN c.source = 'trello_comment' THEN 'Imported (Trello)'
             ELSE 'Planka'
           END AS marker
      FROM analytics.v_comments_effective c
     WHERE c.card_id = $1
     ORDER BY c.occurred_at DESC
     LIMIT 100`, [cardId]);

  const movesRows = await q(`
    SELECT to_char(${timestamptzToIst('e.occurred_at')},'YYYY-MM-DD HH24:MI') AS when_ist,
           COALESCE(e.display_name,'(unknown)') AS who,
           CONCAT(COALESCE(e.from_list,'?'), ' → ', COALESCE(e.to_list,'?')) AS detail,
           CASE WHEN e.occurred_at < $2::timestamptz THEN 'pre-floor (history)' ELSE 'post-floor' END AS marker,
           e.event_type
      FROM analytics.v_events e
     WHERE e.card_id = $1
       AND e.event_type IN ('move','create')
     ORDER BY e.occurred_at DESC
     LIMIT 100`, [cardId, floorIsoValue]);

  const rows = [];
  rows.push({ section:'BASICS', when_ist: card.created_ist || '', who:'', name: card.card_name, created_ist: card.created_ist || '', last_moved_ist: card.last_moved_ist || '', due_ist: card.due_ist || '', detail:`[${card.status}] ${card.board_name} / ${card.list_name} / ${card.card_name} (created ${card.created_ist || '—'} IST, last moved ${card.last_moved_ist || '—'} IST, due ${card.due_ist || '—'})`, marker:'current state' });
  if (members.length) {
    for (const m of members) rows.push({ section:'MEMBER', when_ist:'', who:m.name, detail:`Member (${m.source})`, marker: m.source });
  } else {
    rows.push({ section:'MEMBER', when_ist:'', who:'(none)', detail:'No current member and no Trello-era member mapping', marker:'none' });
  }
  for (const c of commentsRows) rows.push({ section:'COMMENT', when_ist:c.when_ist, who:c.who, detail:c.detail, marker:c.marker });
  for (const mv of movesRows) rows.push({ section:'MOVE', when_ist:mv.when_ist, who:mv.who, detail:`${mv.event_type}: ${mv.detail}`, marker:mv.marker });

  const preFloorMoves = movesRows.filter(r=>r.marker==='pre-floor (history)').length;
  const importedMembers = members.filter(m=>String(m.source).includes('trello')).length;
  const commentNote = commentsRows.length === 0 ? 'No comments on this card.' : `${commentsRows.length} comment(s).`;
  const memberNames = members.length ? members.map(m=>m.name).join(', ') : 'Unassigned';
  const summary = `Assigned: ${memberNames}. List: ${card.list_name}. `
    + `Ticket lookup: "${card.card_name}" (${card.status}, ${card.list_name}). `
    + `${members.length} member(s)${importedMembers?` (${importedMembers} Trello-era imported)`:''}; `
    + `${commentNote} ${movesRows.length} movement event(s) (${preFloorMoves} pre-floor). `
    + `History is shown for context (lookup exempt from reporting floor).`;

  return {
    ok: true,
    mode: options.mode || 'report',
    intent: { id: 'T1', group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null },
    params: { text, board: board ? board.name : null, card_id: String(cardId) },
    answer: {
      summary,
      columns: ['section','when_ist','who','detail','marker'],
      rows,
      rowCount: rows.length,
      notice: `Lookup is exempt from the reporting floor; pre-floor rows are marked. Trello-era members shown only when no current members exist.`,
    },
    meta: {
      mode: options.mode || 'report', reportMode: (options.mode||'report') !== 'explore', certified: true,
      metricName: 'Ticket lookup (read-only)', intentId: 'T1',
      sourceEra: 'current state + full history (floor-exempt lookup)',
      creditRule: 'N/A (lookup)', definition: 'Card basics, current members or Trello-era imported members (when no current members), comments with imported marker, movement history with pre-floor marker.',
      counts: 'events/comments as stored',
      rowCount: rows.length, floor: floorIsoValue, floorLabel: floorText, floorExempt: true,
      durationMs: Date.now() - started,
    },
  };
}

async function runPerformanceReport(pool, query, intent, options = {}) {
  const started = Date.now();
  const cutoff = getCutoff(options);
  const floor = getFloor({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const coverage = options.coverage || {};
  const mode = options.mode || 'report';
  const board = await resolveBoard(pool, intent.board);
  const user = await resolveUser(pool, intent.user);

  const from = intent.from && new Date(intent.from) >= floor ? intent.from : floorIsoValue;
  const to = intent.to || null;
  const values = [from, to, board ? board.id : null, user ? user.id : null, 7, ''];

  const mm = metricMeta(query.id);
  const periodUtc = { from, to };
  const periodIst = { from: fmtIst(from), to: fmtIst(to) };
  const reportType = query.id === 'R1' ? 'monthly' : (query.id === 'R3' ? 'top3' : 'quarterly');
  let period = options.reportPeriod;
  if (!period) {
    if (query.id === 'R1') period = 'month';
    else if (query.id === 'R2') period = 'quarter';
    else if (to && new Date(to) - new Date(from) <= 32 * 86400000) period = 'month';
    else period = 'quarter';
  }
  const reportPeriodLabel = period === 'month' ? monthLabel(monthKey(from)) : quarterLabel(from);

  const qp = quarterParts(from);
  const qRange = quarterRange(qp.year, qp.quarter);
  const partial = period === 'quarter' && new Date(qRange.from) < floor;
  const partialLabel = partial ? `partial: reporting starts ${floorText}` : null;

  const completionWhere = `
      WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
        AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
        AND ($3::bigint IS NULL OR e.board_id = $3)`;

  let rows = [];
  let columns = [];
  let summary = '';
  let totalCards = 0;
  let unassignedCards = 0;
  const footnoteParts = [];
  if (options.cutoffNotice) footnoteParts.push(options.cutoffNotice);

  if (query.id === 'R1') {
    const res = await runQuery(pool, query.sql, values);
    const users = res.rows.map((r) => ({
      assigned_to: r.assigned_to,
      distinct_cards_completed: Number(r.distinct_cards_completed) || 0,
      completion_events: Number(r.completion_events) || 0,
    }));
    const totals = await runQuery(pool, `
      SELECT count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS total_cards,
             count(*) AS total_events,
             count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) FILTER (
               WHERE NOT EXISTS (SELECT 1 FROM analytics.v_card_members m WHERE m.card_id = e.card_id)
             ) AS unassigned_cards
        FROM analytics.v_completion_events e
        ${completionWhere}`, values);
    const t = totals.rows[0] || {};
    totalCards = Number(t.total_cards) || 0;
    unassignedCards = Number(t.unassigned_cards) || 0;
    columns = ['assigned_to', 'distinct_cards_completed', 'completion_events'];
    rows = users.slice();
    if (totalCards > 0) {
      rows.push({ assigned_to: 'TOTAL', distinct_cards_completed: totalCards, completion_events: Number(t.total_events) || 0 });
    }
    if (!totalCards) {
      summary = `No completed cards in ${reportPeriodLabel}. Reporting starts ${floorText}.`;
    } else if (!users.length) {
      summary = `${reportPeriodLabel}: ${totalCards} completed card(s), but none had an assignee (no per-person credit).`;
    } else {
      summary = `${reportPeriodLabel}: ${users.length} user(s). Top: ${users[0].assigned_to} — ${users[0].distinct_cards_completed}. Total distinct completed cards: ${totalCards}.`
        + (unassignedCards ? ` ${unassignedCards} completed card(s) had no assignee.` : '');
    }
    footnoteParts.push('Shared cards count once for each assigned member; the TOTAL row is distinct cards overall (not the sum of people).');
  }

  if (query.id === 'R2') {
    const res = await runQuery(pool, query.sql, values);
    const monthRows = res.rows.map((r) => ({
      assigned_to: r.assigned_to, month: r.month, n: Number(r.distinct_cards_completed) || 0,
    }));
    const totalsRes = await runQuery(pool, byId.get('R1').sql, values);
    const userQuarter = new Map(totalsRes.rows.map((r) => [r.assigned_to, Number(r.distinct_cards_completed) || 0]));

    const floorMonthKey = monthKey(floorIsoValue);
    const monthKeys = [0, 1, 2]
      .map((i) => `${qp.year}-${String((qp.quarter - 1) * 3 + 1 + i).padStart(2, '0')}`)
      .filter((k) => k >= floorMonthKey);
    const labels = monthKeys.map(monthLabel);

    const byUser = new Map();
    for (const r of monthRows) {
      if (!byUser.has(r.assigned_to)) byUser.set(r.assigned_to, {});
      const cells = byUser.get(r.assigned_to);
      cells[r.month] = (cells[r.month] || 0) + r.n;
    }
    for (const [name] of userQuarter) if (!byUser.has(name)) byUser.set(name, {});

    columns = ['assigned_to', ...labels, 'quarter_total'];
    const users = [...byUser.entries()].map(([name, cells]) => {
      const row = { assigned_to: name, quarter_total: userQuarter.get(name) || 0 };
      monthKeys.forEach((k, i) => { row[labels[i]] = cells[k] || 0; });
      return row;
    }).sort((a, b) => b.quarter_total - a.quarter_total || String(a.assigned_to).localeCompare(String(b.assigned_to)));

    const overallMonths = await runQuery(pool, `
      SELECT to_char(date_trunc('month', ${timestamptzToIst('e.occurred_at')}), 'YYYY-MM') AS month,
             count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS n
        FROM analytics.v_completion_events e
        ${completionWhere}
       GROUP BY 1`, values);
    const overallMap = new Map(overallMonths.rows.map((r) => [r.month, Number(r.n) || 0]));
    const overallQuarter = await runQuery(pool, `
      SELECT count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS n
        FROM analytics.v_completion_events e
        ${completionWhere}`, values);
    totalCards = Number((overallQuarter.rows[0] || {}).n) || 0;

    rows = users.slice();
    if (totalCards > 0) {
      const totalRow = { assigned_to: 'TOTAL', quarter_total: totalCards };
      monthKeys.forEach((k, i) => { totalRow[labels[i]] = overallMap.get(k) || 0; });
      rows.push(totalRow);
    }
    if (!totalCards) {
      summary = `No completed cards in ${reportPeriodLabel}.${partial ? ` ${reportPeriodLabel} is ${partialLabel}.` : ''}`;
    } else if (!users.length) {
      summary = `${reportPeriodLabel}${partial ? ` (${partialLabel})` : ''}: ${totalCards} completed card(s), but none had an assignee.`;
    } else {
      summary = `${reportPeriodLabel}${partial ? ` (${partialLabel})` : ''}: ${users.length} user(s). Top: ${users[0].assigned_to} — ${users[0].quarter_total}. Quarter total distinct cards: ${totalCards}.`;
    }
    footnoteParts.push('Quarter total is distinct cards in the quarter (not the sum of monthly values); shared cards count once for each assigned member.');
    if (partialLabel) footnoteParts.push(`${reportPeriodLabel} is ${partialLabel}.`);
  }

  if (query.id === 'R3') {
    const res = await runQuery(pool, query.sql, values);
    const all = res.rows.map((r) => ({
      assigned_to: r.assigned_to,
      distinct_cards_completed: Number(r.distinct_cards_completed) || 0,
      completion_events: Number(r.completion_events) || 0,
    }));
    const top = selectTopWithTies(all, 3);
    columns = ['rank', 'assigned_to', 'distinct_cards_completed'];
    rows = top.map((r) => ({ rank: r.rank, assigned_to: r.assigned_to, distinct_cards_completed: r.distinct_cards_completed }));

    const overall = await runQuery(pool, `
      SELECT count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS n
        FROM analytics.v_completion_events e
        ${completionWhere}`, values);
    totalCards = Number((overall.rows[0] || {}).n) || 0;

    if (!totalCards) {
      summary = `No completed cards in ${reportPeriodLabel}; nothing to rank yet.${partial ? ` ${reportPeriodLabel} is ${partialLabel}.` : ''}`;
    } else if (!top.length) {
      summary = `No assigned credit in ${reportPeriodLabel} (completed cards had no assignee).`;
    } else {
      const listed = top.map((r) => `${r.rank}) ${r.assigned_to} ${r.distinct_cards_completed}`).join(', ');
      summary = `Top by completed cards (assigned credit) — ${reportPeriodLabel}${partial ? ` (${partialLabel})` : ''}: ${listed}.`
        + (top.length > 3 ? ` Includes ties at 3rd place (${top.length} people shown).` : '');
    }
    footnoteParts.push('This is a completed-card ranking by assigned credit, not an overall performance verdict. Ties at 3rd place are included.');
    if (partialLabel) footnoteParts.push(`${reportPeriodLabel} is ${partialLabel}.`);
  }

  const reportMeta = {
    mode,
    reportMode: mode === 'report',
    certified: mode === 'report' ? true : undefined,
    metricName: mm.metric,
    intentId: query.id,
    reportType,
    periodLabel: reportPeriodLabel,
    periodUtc,
    periodIst,
    sourceEra: `Planka live (post-cutoff, from ${floorText})`,
    creditRule: mm.credit,
    definition: mm.definition,
    counts: mm.counts,
    rowCount: rows.length,
    totalDistinctCards: totalCards,
    unassignedCards,
    partial: !!partial,
    partialLabel,
    zeroResults: totalCards === 0,
    floor: floorIsoValue,
    floorLabel: floorText,
  };

  return {
    ok: true,
    mode,
    intent: {
      id: query.id,
      group: query.group,
      title: query.title,
      resolvedBy: intent.resolvedBy || 'keyword',
      confidence: intent.confidence ?? null,
      fallbackReason: intent.fallbackReason || null,
    },
    params: {
      from,
      to,
      board: board ? board.name : null,
      user: user ? user.name : null,
      n: null,
      text: null,
    },
    answer: {
      summary,
      columns,
      rows,
      rowCount: rows.length,
      truncated: false,
      ...(footnoteParts.length ? { footnote: footnoteParts.join(' ') } : {}),
      ...(options.cutoffNotice ? { notice: options.cutoffNotice } : {}),
    },
    meta: {
      ...reportMeta,
      source: sourceFor(from, to, coverage),
      coverage: {
        historyStart: coverage.start || null,
        historyEnd: coverage.end || null,
        liveFrom: coverage.plankaStart || null,
      },
      cutoff: cutoff.toISOString(),
      latencyMs: Date.now() - started,
      generatedAt: new Date().toISOString(),
      ...(options.cutoffNotice ? { notice: options.cutoffNotice } : {}),
    },
  };
}

async function executeIntent(pool, intent, options = {}) {
  const query = byId.get(intent.intent);
  if (!query) {
    return { ok: false, error: 'unknown_intent', intent };
  }

  // v2 completion switch (config-driven; v1 restores old behavior)
  if (useV2Completion(query.id, options)) {
    return queryCompletion(pool, query, intent, options);
  }

  if (PERFORMANCE_IDS.has(query.id)) {
    return runPerformanceReport(pool, query, intent, options);
  }
  if (query.id === 'T1') {
    return runTicketLookup(pool, query, intent, options);
  }
  if (query.id === 'LC1') {
    return runListCommentLookup(pool, query, intent, options);
  }
  if (query.id === 'L1') {
    return runListLookup(pool, query, intent, options);
  }
  if (query.id === 'A7') {
    return runArchiveCount(pool, query, intent, options);
  }

  const started = Date.now();
  const cutoff = getCutoff(options);
  const coverage = options.coverage || {};

  // Hard floor: activity is only ever queried from the cutoff onward. The
  // server normally clamps first; this is defence in depth so a pre-cutoff
  // range can never reach the Trello-era bucket logic.
  if (options.hardFloor && (!intent.from || new Date(intent.from).getTime() < cutoff.getTime())) {
    intent = { ...intent, from: cutoff.toISOString() };
  }

  const user = await resolveUser(pool, intent.user);
  const board = await resolveBoard(pool, intent.board);

  const values = [
    intent.from || null,
    intent.to || null,
    board ? board.id : null,
    user ? user.id : null,
    Number.isFinite(intent.n) ? intent.n : 7,
    intent.text || '',
  ];

  const maxRows = options.maxRows || 500;
  const era = ASSIGNED_COMPLETION_IDS.has(query.id)
    ? (options.hardFloor ? 'post' : eraForRange(intent.from, intent.to, cutoff))
    : null;
  const cutoffSpanned = era === 'span';
  const warning = cutoffSpanned ? `This period spans the Trello→Planka cutoff (${cutoff.toISOString()}). Pre-cutoff uses Trello-era rules; post-cutoff uses live Planka rules.` : null;

  async function runAssignedBucket(bucketFrom, bucketTo, bucketEra) {
    const v = [bucketFrom || null, bucketTo || null, board ? board.id : null, user ? user.id : null, Number.isFinite(intent.n) ? intent.n : 7, intent.text || ''];
    const sql = bucketEra === 'pre' ? trelloEraSql(query.id) : query.sql;
    const res = await runQuery(pool, sql, v);
    // supplemental stats
    let bucketExtras = { era: bucketEra };
    if (bucketEra === 'pre') {
      const supp = await runQuery(pool, `
        WITH trello_cur AS (
          SELECT a.ext_card_id, a.ext_member_id
          FROM (SELECT ext_card_id, ext_member_id, max(occurred_at) la FROM analytics.trello_action WHERE action_type='addMemberToCard' GROUP BY 1,2) a
          LEFT JOIN (SELECT ext_card_id, ext_member_id, max(occurred_at) lr FROM analytics.trello_action WHERE action_type='removeMemberFromCard' GROUP BY 1,2) r
            ON r.ext_card_id=a.ext_card_id AND r.ext_member_id=a.ext_member_id
          WHERE r.lr IS NULL OR a.la > r.lr
        ), tmap AS (
          SELECT tc.ext_card_id, tm.planka_user_id, tm.full_name
          FROM trello_cur tc JOIN analytics.trello_member tm ON tm.ext_id=tc.ext_member_id
        )
        SELECT
          count(DISTINCT COALESCE(e.card_id::text,e.card_ext_id)) AS unique_completed_cards,
          count(DISTINCT COALESCE(e.card_id::text,e.card_ext_id)) FILTER (
            WHERE NOT EXISTS (SELECT 1 FROM tmap tm WHERE tm.ext_card_id=e.card_ext_id)
              AND e.display_name IS NULL
          ) AS no_assignee_cards,
          count(DISTINCT COALESCE(e.card_id::text,e.card_ext_id)) FILTER (
            WHERE EXISTS (SELECT 1 FROM tmap tm WHERE tm.ext_card_id=e.card_ext_id AND tm.planka_user_id IS NULL)
              AND NOT EXISTS (SELECT 1 FROM tmap tm WHERE tm.ext_card_id=e.card_ext_id AND tm.planka_user_id IS NOT NULL)
          ) AS unmapped_member_cards
        FROM analytics.v_completion_events e
        WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
          AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
          AND ($3::bigint IS NULL OR e.board_id = $3)`, [bucketFrom || null, bucketTo || null, board ? board.id : null, null, 7, '']);
      const srow = supp.rows[0] || {};
      bucketExtras.uniqueCompletedCards = Number(srow.unique_completed_cards || 0);
      bucketExtras.noAssigneeCards = Number(srow.no_assignee_cards || 0);
      bucketExtras.unmappedMemberCards = Number(srow.unmapped_member_cards || 0);
    } else {
      const supp = await runQuery(pool, `
        SELECT
          count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) AS unique_completed_cards,
          count(DISTINCT COALESCE(e.card_id::text, e.card_ext_id)) FILTER (
            WHERE NOT EXISTS (SELECT 1 FROM analytics.v_card_members m WHERE m.card_id = e.card_id)
          ) AS no_assignee_cards
        FROM analytics.v_completion_events e
        WHERE ($1::timestamptz IS NULL OR e.occurred_at >= $1)
          AND ($2::timestamptz IS NULL OR e.occurred_at <  $2)
          AND ($3::bigint IS NULL OR e.board_id = $3)`, [bucketFrom || null, bucketTo || null, board ? board.id : null, null, 7, '']);
      const srow = supp.rows[0] || {};
      bucketExtras.uniqueCompletedCards = Number(srow.unique_completed_cards || 0);
      bucketExtras.noAssigneeCards = Number(srow.no_assignee_cards || 0);
    }
    return { ...res, extras: bucketExtras };
  }

  let columns, rows, extras = {}, buckets = null, definition = null, footnoteParts = [];

  if (ASSIGNED_COMPLETION_IDS.has(query.id)) {
    if (cutoffSpanned) {
      const preTo = cutoff.toISOString();
      const postFrom = cutoff.toISOString();
      const preFrom = intent.from || null;
      const postTo = intent.to || null;
      const pre = await runAssignedBucket(preFrom, (intent.to && new Date(intent.to) < cutoff) ? intent.to : preTo, 'pre');
      const post = await runAssignedBucket((intent.from && new Date(intent.from) > cutoff) ? intent.from : postFrom, postTo, 'post');
      buckets = {
        preCutoff: { era: 'pre', label: 'Trello-era credit (best effort, members as at export)', from: preFrom, to: preTo, ...pre, rowCount: pre.rows.length },
        postCutoff: { era: 'post', label: 'Live assigned credit (current assignees, best effort)', from: postFrom, to: postTo, ...post, rowCount: post.rows.length },
      };
      // combined rows for compatibility: tag with bucket
      const preRows = pre.rows.map(r => ({ ...r, bucket: 'pre_cutoff' }));
      const postRows = post.rows.map(r => ({ ...r, bucket: 'post_cutoff' }));
      rows = [...preRows, ...postRows];
      columns = rows.length ? Object.keys(rows[0]) : (pre.columns.length ? [...pre.columns,'bucket'] : [...post.columns,'bucket']);
      extras = { era: 'span', pre: pre.extras, post: post.extras };
      definition = 'Spanning cutoff: pre-cutoff uses Trello-era credit (best effort, members as at export); post-cutoff uses live assigned credit (current assignees, best effort).';
      footnoteParts.push(warning);
      footnoteParts.push(`Pre-cutoff unique completed cards: ${pre.extras.uniqueCompletedCards}; no-assignee: ${pre.extras.noAssigneeCards}.`);
      footnoteParts.push(`Post-cutoff unique completed cards: ${post.extras.uniqueCompletedCards}; no-assignee: ${post.extras.noAssigneeCards}.`);
      footnoteParts.push('Shared cards count for each assignee. Unmapped Trello members and no-assignee cards are shown separately.');
    } else if (era === 'pre') {
      const pre = await runAssignedBucket(intent.from || null, intent.to || null, 'pre');
      columns = pre.columns; rows = pre.rows; extras = pre.extras;
      definition = DEFINITION_TRELLO_ERA;
      footnoteParts.push(`Unique completed cards in period: ${extras.uniqueCompletedCards}. Shared cards count for each assignee.`);
      if (extras.unmappedMemberCards) footnoteParts.push(`${extras.unmappedMemberCards} completed card(s) had only unmapped Trello member(s) (credited separately).`);
      if (extras.noAssigneeCards) footnoteParts.push(`${extras.noAssigneeCards} completed card(s) had no assignee.`);
      footnoteParts.push('Trello-era credit (best effort, members as at export). Unmapped Trello members credited separately; mover fallback when no Trello members.');
    } else {
      const post = await runAssignedBucket(intent.from || null, intent.to || null, 'post');
      columns = post.columns; rows = post.rows; extras = post.extras;
      definition = DEFINITION_ASSIGNED;
      footnoteParts.push(`Unique completed cards in period: ${extras.uniqueCompletedCards}. Shared cards count for each assignee.`);
      if (extras.noAssigneeCards) footnoteParts.push(`${extras.noAssigneeCards} completed card(s) had no assignee.`);
      footnoteParts.push('Credit uses current card assignees (best effort).');
    }
  } else {
    const res = await runQuery(pool, query.sql, values);
    columns = res.columns; rows = res.rows;
    if (MOVER_COMPLETION_IDS.has(query.id)) definition = DEFINITION_MOVER;
    else if (BOTH_COMPLETION_IDS.has(query.id)) definition = DEFINITION_BOTH;
    if (query.id === 'A5') {
      // Excluded-by-definition overdue cards (real rule): past due, not closed, not due-completed,
      // but in Done/Daily-completed-tasks/Archive/internal archive. On Hold is NOT excluded.
      const exCards = await runQuery(pool, `
        SELECT vc.card_name, coalesce(vc.list_name,'(no list)') AS list_name, vc.due_date::date AS due,
               COALESCE(string_agg(DISTINCT u.display_name, ', ' ORDER BY u.display_name), '(Unassigned)') AS assignee
          FROM analytics.v_cards vc
          LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
          LEFT JOIN analytics.v_users u ON u.id = m.user_id
         WHERE NOT vc.is_closed
           AND vc.due_date IS NOT NULL
           AND vc.due_date < now()
           AND COALESCE(vc.is_due_completed,false) = false
           AND (
             lower(trim(coalesce(vc.list_name,''))) IN ('done','daily-completed-tasks','archive','archived')
             OR EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type = 'archive')
             OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id)
           )
           AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type = 'trash')
         GROUP BY vc.card_name, vc.list_name, vc.due_date
         ORDER BY vc.due_date, vc.card_name`, [null,null,null,null,null,null]);
      extras.a5ExcludedCards = exCards.rows || [];
      const byList = new Map();
      for (const r of (extras.a5ExcludedCards || [])) byList.set(r.list_name, (byList.get(r.list_name) || 0) + 1);
      extras.a5Excluded = [...byList.entries()].map(([list_name,n]) => ({list_name, n})).sort((a,b)=>a.list_name.localeCompare(b.list_name));
      const exTotal = (extras.a5ExcludedCards || []).length;
      const exByList = (extras.a5Excluded || []).map((r)=>`${r.list_name} (${r.n})`).join(', ');
      const lines = (extras.a5ExcludedCards || []).map((r)=>`${r.card_name} [${r.list_name}, due ${String(r.due).slice(0,10)}${r.assignee?`, ${r.assignee}`:''}]`);
      extras.a5Note = exTotal
        ? `${exTotal} overdue card(s) excluded by definition: ${exByList}. Excluded cards: ${lines.join('; ')}.`
        : 'No overdue cards excluded by definition.';
    }
  }

  const truncated = rows.length > maxRows;
  const visible = truncated ? rows.slice(0, maxRows) : rows;

  if (query.id === 'A6') {
    extras.stuckDays = Number.isFinite(intent.n) ? intent.n : 7;
  }

  // build summary
  let summary;
  if (ASSIGNED_COMPLETION_IDS.has(query.id) && cutoffSpanned) {
    const preN = buckets.preCutoff.rowCount; const postN = buckets.postCutoff.rowCount;
    summary = `Spanning cutoff ${cutoff.toISOString()}. Pre-cutoff (Trello-era): ${preN} row(s), unique cards ${buckets.preCutoff.extras.uniqueCompletedCards}. Post-cutoff (live assigned): ${postN} row(s), unique cards ${buckets.postCutoff.extras.uniqueCompletedCards}.`;
  } else if (ASSIGNED_COMPLETION_IDS.has(query.id) && era === 'pre') {
    const top = rows[0];
    const who = top ? (top.assigned_to || top.display_name || '—') : '—';
    const n = top ? (top.tasks_completed ?? top.cards_completed ?? '—') : '—';
    summary = rows.length ? `Trello-era credit (best effort, members as at export). ${rows.length} person(s). Top: ${who} — ${n} task(s). Unique completed cards: ${extras.uniqueCompletedCards}. ${extras.noAssigneeCards ? extras.noAssigneeCards + ' completed card(s) had no assignee.' : ''}`.trim() : `No Trello-era completion records. ${extras.noAssigneeCards ? extras.noAssigneeCards + ' completed card(s) had no assignee.' : ''}`.trim();
  } else {
    summary = summarise(query, columns, visible, extras);
  }

  if (query.id === 'A5' && extras.a5Note) {
    footnoteParts.push(extras.a5Note);
  }
  const dataAnomalies = [];
  if (intent.to && new Date(intent.to) > new Date('2026-12-03T00:00:00Z') || !intent.to) {
    dataAnomalies.push(DATA_ANOMALY_NOTE);
  }
  const mode = options.mode || 'report';
  const mm = metricMeta(query.id);
  const periodUtc = { from: intent.from || null, to: intent.to || null };
  const periodIst = { from: fmtIst(intent.from), to: fmtIst(intent.to) };
  const notice = options.cutoffNotice || null;
  const reportMeta = {
    mode,
    reportMode: mode === 'report',
    certified: mode === 'report' ? true : undefined,
    metricName: mm.metric,
    intentId: query.id,
    periodUtc,
    periodIst,
    sourceEra: (!intent.from && !intent.to) ? 'Planka live (current state / no period filter)' : ((intent.from && new Date(intent.from).getTime() >= cutoff.getTime()) ? 'Planka live (post-cutoff, from 2026-12-01 IST)' : (cutoffSpanned ? 'spans cutoff (blocked in report mode)' : 'pre-cutoff / not report-certified era')),
    creditRule: mm.credit,
    definition: mm.definition,
    counts: mm.counts,
    rowCount: rows.length,
  };

  return {
    ok: true,
    mode,
    intent: {
      id: query.id,
      group: query.group,
      title: query.title,
      resolvedBy: intent.resolvedBy || 'keyword',
      confidence: intent.confidence ?? null,
      fallbackReason: intent.fallbackReason || null,
    },
    params: {
      from: intent.from || null,
      to: intent.to || null,
      board: board ? board.name : null,
      user: user ? user.name : null,
      n: Number.isFinite(intent.n) ? intent.n : null,
      text: intent.text || null,
    },
    answer: {
      summary,
      columns,
      rows: visible,
      rowCount: rows.length,
      truncated,
      ...(footnoteParts.length ? { footnote: footnoteParts.join(' ') } : {}),
      ...(buckets ? { buckets } : {}),
      ...(warning ? { warning } : {}),
      ...(notice ? { notice } : {}),
    },
    meta: {
      ...reportMeta,
      source: sourceFor(intent.from, intent.to, coverage),
      coverage: {
        historyStart: coverage.start || null,
        historyEnd: coverage.end || null,
        liveFrom: coverage.plankaStart || null,
      },
      definition: definition || mm.definition,
      cutoff: cutoff.toISOString(),
      cutoffSpanned: !!cutoffSpanned,
      era: era || undefined,
      latencyMs: Date.now() - started,
      generatedAt: new Date().toISOString(),
      ...(ASSIGNED_COMPLETION_IDS.has(query.id) ? { uniqueCompletedCards: extras.uniqueCompletedCards, noAssigneeCards: extras.noAssigneeCards } : {}),
      ...(dataAnomalies.length ? { dataAnomalies } : {}),
      ...(notice ? { notice } : {}),
    },
  };
}

function listQuestions() {
  const { catalog } = require('./catalog');
  return catalog.map((q) => ({
    id: q.id,
    group: q.group,
    title: q.title,
    example: q.example,
  }));
}

module.exports = { executeIntent, listQuestions, summarise, selectTopWithTies, monthKey, monthLabel, quarterLabel };

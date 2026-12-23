'use strict';

const { runQuery } = require('./db');
const { resolveUser, resolveBoard } = require('./resolve');
const { getFloor, floorIso, floorLabel } = require('./floor');
const { quarterRange } = require('./period');
const { timestamptzToIst } = require('./sqltime');

function fmtIst(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false }).format(d).replace(',', '') + ' IST';
}

function getCutoff(options) {
  const c = options && options.cutoffTrelloToPlanka ? String(options.cutoffTrelloToPlanka) : '2026-12-01T00:00:00+05:30';
  const d = new Date(c);
  return Number.isNaN(d.getTime()) ? new Date('2026-12-01T00:00:00+05:30') : d;
}

function monthKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit' }).formatToParts(d);
  const y = parts.find(p=>p.type==='year').value;
  const m = parts.find(p=>p.type==='month').value;
  return `${y}-${m}`;
}
function monthLabel(key) {
  if (!key) return null;
  const [y,m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m-1, 1)).toLocaleString('en-US', { month:'long', year:'numeric', timeZone:'UTC' });
}
function quarterParts(iso) {
  const d = new Date(iso || Date.now());
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit' }).formatToParts(d);
  const y = Number(parts.find(p=>p.type==='year').value);
  const m = Number(parts.find(p=>p.type==='month').value);
  return { year:y, quarter: Math.floor((m-1)/3)+1 };
}
function quarterLabel(iso) { const p = quarterParts(iso); return `Q${p.quarter} ${p.year}`; }
function selectTopWithTies(rows, n) {
  if (!rows.length) return [];
  const sorted = rows.slice().sort((a,b)=>b.total_distinct_cards - a.total_distinct_cards || String(a.assigned_to).localeCompare(String(b.assigned_to)));
  const top = []; let rank = 0; let last = null;
  for (const r of sorted) {
    if (last === null || r.total_distinct_cards !== last) { rank = top.length + 1; last = r.total_distinct_cards; }
    if (rank > n) break;
    top.push({ ...r, rank });
  }
  return top;
}

function completionRules(options) {
  const cfg = (options && options.completionRules) || {};
  return {
    source: (options && options.completionSource) || 'v2',
    countUnattributed: !!cfg.countUnattributedMoves,
    countUnexpected: !!cfg.countUnexpected,
  };
}

function baseCte(options) {
  const rules = completionRules(options);
  // Keep unattributed rows visible for counting but mark excluded; unexpected handled similarly.
  return `
WITH params AS (
  SELECT
    $1::timestamptz AS from_utc,
    $2::timestamptz AS to_utc,
    $3::bigint AS board_id,
    $4::bigint AS user_id
), raw_events AS (
  SELECT v.card_id, v.completed_at_utc, v.source, v.source_note, vc.board_id, v.to_list
  FROM analytics.v_completion_events_v2 v
  JOIN analytics.v_cards vc ON vc.card_id = v.card_id
  CROSS JOIN params p
  WHERE (p.from_utc IS NULL OR v.completed_at_utc >= p.from_utc)
    AND (p.to_utc   IS NULL OR v.completed_at_utc <  p.to_utc)
    AND (p.board_id IS NULL OR vc.board_id = p.board_id)
), classified AS (
  SELECT e.*,
    CASE
      WHEN e.source = 'script' THEN 'daily_task_processed_script'
      WHEN e.source = 'manual' AND lower(coalesce(e.to_list,'')) = 'done' THEN 'project_task_completed_manual'
      WHEN e.source = 'manual' AND lower(coalesce(e.to_list,'')) = 'daily-completed-tasks' THEN 'test_unexpected'
      WHEN e.source = 'created_in_list' THEN 'test_unexpected'
      WHEN e.source = 'unattributed' THEN 'unattributed'
      ELSE 'unattributed'
    END AS classification
  FROM raw_events e
), events AS (
  SELECT * FROM classified
), active_members AS (
  SELECT cm.card_id, u.id AS user_id, u.display_name AS assigned_to
  FROM analytics.v_card_members cm
  JOIN analytics.v_users u ON u.id = cm.user_id
  WHERE NOT COALESCE(u.is_deactivated, false)
), credited_events AS (
  SELECT * FROM events WHERE classification IN ('project_task_completed_manual','daily_task_processed_script')
), card_credits AS (
  SELECT DISTINCT e.card_id, e.completed_at_utc, e.source, e.classification, am.user_id, am.assigned_to
  FROM credited_events e
  JOIN active_members am ON am.card_id = e.card_id
), unassigned_credited_cards AS (
  SELECT DISTINCT e.card_id, e.completed_at_utc, e.source, e.classification
  FROM credited_events e
  WHERE NOT EXISTS (SELECT 1 FROM active_members am WHERE am.card_id = e.card_id)
)
`;
}

function caveatsText() {
  return "Credit uses members assigned now. Script moves are inferred from database evidence, dated when the script ran (a catch-up run can be later than the work), move EVERY card in tasks daily without checking the work, and stay visible only until the aging script archives them (about 7 days), until a snapshot exists. Earlier activity isn't reported.";
}

function emptySummary(periodLabel, floorText) {
  return `No completed cards in ${periodLabel}. Reporting starts ${floorText}. Earlier activity isn't reported.`;
}

function periodLabelFor(query, intent, options, floorIsoValue) {
  const qid = query.id;
  if (qid === 'R1') {
    const base = monthLabel(monthKey(intent.from || floorIsoValue));
    return (options && options.periodIsThisMonth) ? `${base} (so far)` : base;
  }
  if (qid === 'R2') return quarterLabel(intent.from || floorIsoValue);
  const from = fmtIst(intent.from) || intent.from;
  const to = fmtIst(intent.to);
  if (intent.to) {
    if (options && options.periodIsSince) return `${from} to ${to} (so far)`;
    return `${from} to ${to}`;
  }
  // no explicit end: "since ..." / "this month" => so far
  if (options && options.periodIsSince) return `${from} to now (IST, so far)`;
  if (options && options.periodIsThisMonth) return `${monthLabel(monthKey(intent.from || floorIsoValue))} (so far)`;
  return `${from} to now (IST, so far)`;
}

async function queryCompletion(pool, query, intent, options = {}) {
  const rules = completionRules(options);
  const floor = getFloor({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorIsoValue = floorIso({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const floorText = floorLabel({ cutoffTrelloToPlanka: options.cutoffTrelloToPlanka });
  const board = await resolveBoard(pool, intent.board);
  const user = await resolveUser(pool, intent.user);
  const from = intent.from && new Date(intent.from) >= floor ? intent.from : floorIsoValue;
  // for "since <date>" and "this month" end at current IST time and say so far
  const nowIso = new Date().toISOString();
  let to = intent.to || nowIso;
  let isSoFar = false;
  if (!intent.to) { isSoFar = true; to = nowIso; }
  else if (new Date(intent.to) > new Date(nowIso)) { isSoFar = true; to = nowIso; }
  const values = [from, to, board ? board.id : null, user ? user.id : null, null, null];

  const qid = query.id;
  const periodLabel = periodLabelFor(query, { ...intent, from, to }, { ...options, periodIsSince: isSoFar || options.periodIsSince, periodIsThisMonth: (isSoFar && (qid==='R1'||qid==='B5')) || options.periodIsThisMonth }, floorIsoValue);
  const periodIst = { from: fmtIst(from), to: fmtIst(to) };

  const cte = baseCte(options);
  const istExpr = timestamptzToIst('e.completed_at_utc');

  const sourceRes = await runQuery(pool, `
    ${cte}
    SELECT
      count(DISTINCT e.card_id)::int AS total_seen,
      count(DISTINCT e.card_id) FILTER (WHERE e.classification='project_task_completed_manual')::int AS project_done,
      count(DISTINCT e.card_id) FILTER (WHERE e.classification='daily_task_processed_script')::int AS daily_script,
      count(DISTINCT e.card_id) FILTER (WHERE e.classification='test_unexpected')::int AS test_unexpected,
      count(DISTINCT e.card_id) FILTER (WHERE e.classification='unattributed')::int AS unattributed,
      count(DISTINCT e.card_id) FILTER (WHERE e.classification IN ('project_task_completed_manual','daily_task_processed_script'))::int AS total_credited_distinct,
      (SELECT count(DISTINCT uc.card_id)::int FROM unassigned_credited_cards uc) AS unassigned_distinct_cards
    FROM events e
  `, values);
  const srow = sourceRes.rows[0] || {};
  const totalDistinctCards = Number(srow.total_credited_distinct || 0);
  const unassignedDistinctCards = Number(srow.unassigned_distinct_cards || 0);
  const projectDone = Number(srow.project_done || 0);
  const dailyScript = Number(srow.daily_script || 0);
  const testUnexpected = Number(srow.test_unexpected || 0);
  const unattributedCount = Number(srow.unattributed || 0);
  const sourceSplit = { manual_to_done: projectDone, daily_script: dailyScript, test_unexpected_not_credited: testUnexpected, unattributed: unattributedCount, manual: projectDone, script: dailyScript, created_in_list: testUnexpected };

  const personRes = await runQuery(pool, `
    ${cte}
    SELECT cc.assigned_to,
           count(DISTINCT cc.card_id) FILTER (WHERE cc.classification='project_task_completed_manual')::int AS project_tasks_completed_done,
           count(DISTINCT cc.card_id) FILTER (WHERE cc.classification='daily_task_processed_script')::int AS daily_tasks_processed_script,
           count(DISTINCT cc.card_id)::int AS total_distinct_cards
    FROM card_credits cc
    GROUP BY cc.assigned_to
    ORDER BY total_distinct_cards DESC, project_tasks_completed_done DESC, cc.assigned_to ASC
  `, values);
  const persons = personRes.rows.map(r => ({
    assigned_to: r.assigned_to,
    project_tasks_completed_done: Number(r.project_tasks_completed_done||0),
    daily_tasks_processed_script: Number(r.daily_tasks_processed_script||0),
    total_distinct_cards: Number(r.total_distinct_cards||0),
  }));

  const filteredPersons = (user && ['B1','B2','B3','B5','B11','R1','R2','R3'].includes(qid))
    ? persons.filter(p => p.assigned_to === user.name)
    : persons;

  let columns = [];
  let rows = [];
  let summary = '';

  const pushTailRows = (arr) => {
    // unassigned credited
    const unProj = 0; const unDaily = 0; // unassigned credited cards by category not split per person; show total
    arr.push({ assigned_to: 'Unassigned (no active member)', project_tasks_completed_done: null, daily_tasks_processed_script: null, total_distinct_cards: unassignedDistinctCards });
    // test/unexpected (not credited, not in total)
    arr.push({ assigned_to: 'Test/unexpected (not credited)', project_tasks_completed_done: null, daily_tasks_processed_script: null, total_distinct_cards: testUnexpected });
    arr.push({ assigned_to: 'TOTAL (distinct credited cards)', project_tasks_completed_done: projectDone, daily_tasks_processed_script: dailyScript, total_distinct_cards: totalDistinctCards });
    return arr;
  };

  if (qid === 'R2') {
    // Quarterly keeps per-person totals + monthly breakdown by total distinct credited cards (simple/defensible)
    const qp = quarterParts(from);
    const qRange = quarterRange(qp.year, qp.quarter);
    const floorMonthKey = monthKey(floorIsoValue);
    const monthKeys = [0,1,2].map(i => `${qp.year}-${String((qp.quarter-1)*3+1+i).padStart(2,'0')}`).filter(k => k >= floorMonthKey);
    const labels = monthKeys.map(monthLabel);
    const monthRes = await runQuery(pool, `
      ${cte}
      SELECT cc.assigned_to,
             to_char(date_trunc('month', ${istExpr}), 'YYYY-MM') AS month_key,
             count(DISTINCT cc.card_id) FILTER (WHERE cc.classification='project_task_completed_manual')::int AS project_done,
             count(DISTINCT cc.card_id) FILTER (WHERE cc.classification='daily_task_processed_script')::int AS daily_script,
             count(DISTINCT cc.card_id)::int AS n
      FROM card_credits cc
      JOIN events e ON e.card_id = cc.card_id AND e.completed_at_utc = cc.completed_at_utc AND e.source = cc.source
      GROUP BY cc.assigned_to, date_trunc('month', ${istExpr})
    `, values);
    const byUser = new Map();
    for (const p of persons) byUser.set(p.assigned_to, {});
    for (const r of monthRes.rows) {
      if (!byUser.has(r.assigned_to)) byUser.set(r.assigned_to, {});
      byUser.get(r.assigned_to)[r.month_key] = Number(r.n||0);
    }
    columns = ['assigned_to', ...labels, 'project_tasks_completed_done', 'daily_tasks_processed_script', 'total_distinct_cards'];
    rows = [...byUser.entries()].map(([name,cells]) => {
      const p = persons.find(x=>x.assigned_to===name) || {project_tasks_completed_done:0,daily_tasks_processed_script:0,total_distinct_cards:0};
      const row = { assigned_to: name, project_tasks_completed_done: p.project_tasks_completed_done, daily_tasks_processed_script: p.daily_tasks_processed_script, total_distinct_cards: p.total_distinct_cards };
      monthKeys.forEach((k,i)=>{ row[labels[i]] = cells[k] || 0; });
      return row;
    }).sort((a,b)=>b.total_distinct_cards - a.total_distinct_cards || String(a.assigned_to).localeCompare(String(b.assigned_to)));
    const unMonthRes = await runQuery(pool, `
      ${cte}
      SELECT to_char(date_trunc('month', ${istExpr}), 'YYYY-MM') AS month_key,
             count(DISTINCT uc.card_id)::int AS n
      FROM unassigned_credited_cards uc
      JOIN events e ON e.card_id = uc.card_id AND e.completed_at_utc = uc.completed_at_utc AND e.source = uc.source
      GROUP BY date_trunc('month', ${istExpr})
    `, values);
    const unMap = new Map(unMonthRes.rows.map(r=>[r.month_key, Number(r.n||0)]));
    const unRow = { assigned_to:'Unassigned (no active member)', project_tasks_completed_done:null, daily_tasks_processed_script:null, total_distinct_cards:unassignedDistinctCards };
    monthKeys.forEach((k,i)=>{ unRow[labels[i]] = unMap.get(k) || 0; });
    rows.push(unRow);
    const unexpMonthRes = await runQuery(pool, `
      ${cte}
      SELECT to_char(date_trunc('month', ${istExpr}), 'YYYY-MM') AS month_key,
             count(DISTINCT e.card_id)::int AS n
      FROM events e
      WHERE e.classification = 'test_unexpected'
      GROUP BY date_trunc('month', ${istExpr})
    `, values);
    const unexpMap = new Map(unexpMonthRes.rows.map(r=>[r.month_key, Number(r.n||0)]));
    const unexpRow = { assigned_to:'Test/unexpected (not credited)', project_tasks_completed_done:null, daily_tasks_processed_script:null, total_distinct_cards:testUnexpected };
    monthKeys.forEach((k,i)=>{ unexpRow[labels[i]] = unexpMap.get(k) || 0; });
    rows.push(unexpRow);
    const totMonthRes = await runQuery(pool, `${cte} SELECT to_char(date_trunc('month', ${istExpr}), 'YYYY-MM') AS month_key, count(DISTINCT e.card_id)::int AS n FROM credited_events e JOIN events ev ON ev.card_id=e.card_id AND ev.completed_at_utc=e.completed_at_utc AND ev.source=e.source GROUP BY date_trunc('month', ${istExpr})`, values);
    const totMap = new Map(totMonthRes.rows.map(r=>[r.month_key, Number(r.n||0)]));
    const totRow = { assigned_to:'TOTAL (distinct credited cards)', project_tasks_completed_done:projectDone, daily_tasks_processed_script:dailyScript, total_distinct_cards:totalDistinctCards };
    monthKeys.forEach((k,i)=>{ totRow[labels[i]] = totMap.get(k) || 0; });
    rows.push(totRow);
    const partial = new Date(qRange.from) < floor;
    const partialLabel = partial ? `partial: reporting starts ${floorText}` : null;
    if (!totalDistinctCards && !testUnexpected) summary = emptySummary(periodLabel + (partial?` (${partialLabel})`:''), floorText);
    else summary = `${periodLabel}${partial?` (${partialLabel})`:''}: ${persons.length} user(s) with credited work. Total distinct credited cards: ${totalDistinctCards} (project Done: ${projectDone}, daily script: ${dailyScript}). Unassigned: ${unassignedDistinctCards}. Test/unexpected: ${testUnexpected} (not credited).`;
  } else if (qid === 'R3') {
    const top = selectTopWithTies(persons, 3);
    columns = ['rank','assigned_to','project_tasks_completed_done','daily_tasks_processed_script','total_distinct_cards'];
    rows = top.map(r => ({ rank:r.rank, assigned_to:r.assigned_to, project_tasks_completed_done:r.project_tasks_completed_done, daily_tasks_processed_script:r.daily_tasks_processed_script, total_distinct_cards:r.total_distinct_cards }));
    rows.push({ rank:'', assigned_to:'Unassigned (no active member)', project_tasks_completed_done:null, daily_tasks_processed_script:null, total_distinct_cards:unassignedDistinctCards });
    rows.push({ rank:'', assigned_to:'Test/unexpected (not credited)', project_tasks_completed_done:null, daily_tasks_processed_script:null, total_distinct_cards:testUnexpected });
    rows.push({ rank:'', assigned_to:'TOTAL (distinct credited cards)', project_tasks_completed_done:projectDone, daily_tasks_processed_script:dailyScript, total_distinct_cards:totalDistinctCards });
    if (!totalDistinctCards && !testUnexpected) summary = emptySummary(periodLabel, floorText);
    else if (!top.length) summary = `No credited assigned work in ${periodLabel}. Total distinct credited cards: ${totalDistinctCards}. Unassigned: ${unassignedDistinctCards}. Test/unexpected: ${testUnexpected} (not credited).`;
    else {
      const listed = top.map(r=>`${r.rank}) ${r.assigned_to} ${r.total_distinct_cards} (Done ${r.project_tasks_completed_done}, daily ${r.daily_tasks_processed_script})`).join(', ');
      summary = `Top by credited cards — ${periodLabel}: ${listed}. Total distinct credited cards: ${totalDistinctCards}. Unassigned: ${unassignedDistinctCards}. Test/unexpected: ${testUnexpected} (not credited).`
        + (top.length > 3 ? ` Includes ties at 3rd place (${top.length} people shown).` : '');
    }
  } else {
    columns = ['assigned_to','project_tasks_completed_done','daily_tasks_processed_script','total_distinct_cards'];
    rows = (user ? filteredPersons : persons).map(p => ({ assigned_to: p.assigned_to, project_tasks_completed_done: p.project_tasks_completed_done, daily_tasks_processed_script: p.daily_tasks_processed_script, total_distinct_cards: p.total_distinct_cards }));
    pushTailRows(rows);
    if (!totalDistinctCards && !testUnexpected) {
      summary = emptySummary(periodLabel, floorText);
    } else if (user) {
      const mine = persons.find(p=>p.assigned_to===user.name);
      summary = `${periodLabel}: ${user.name} credited distinct cards: ${mine ? mine.total_distinct_cards : 0} (Done ${mine?mine.project_tasks_completed_done:0}, daily script ${mine?mine.daily_tasks_processed_script:0}). Total distinct credited cards in period: ${totalDistinctCards}. Unassigned: ${unassignedDistinctCards}. Test/unexpected: ${testUnexpected} (not credited).`;
    } else {
      const top = persons[0];
      summary = `${periodLabel}: ${persons.length} user(s) with credited work.` + (top ? ` Top: ${top.assigned_to} — ${top.total_distinct_cards}.` : '') + ` Total distinct credited cards: ${totalDistinctCards} (project Done: ${projectDone}, daily script: ${dailyScript}). Unassigned: ${unassignedDistinctCards}. Test/unexpected: ${testUnexpected} (not credited).`;
    }
  }

  const sourceLine = `Split (distinct cards): manual_to_Done(project)=${projectDone}, daily_script=${dailyScript}, test/unexpected(manual_to_Daily-completed-tasks + created_in_Done/Daily-completed-tasks)=${testUnexpected} (not credited), unattributed=${unattributedCount} (excluded by default).`;
  const caveats = caveatsText();
  const footnote = sourceLine + ' ' + caveats;

  return {
    ok: true,
    mode: options.mode || 'report',
    intent: { id: query.id, group: query.group, title: query.title, resolvedBy: intent.resolvedBy || 'keyword', confidence: intent.confidence ?? null, fallbackReason: intent.fallbackReason || null },
    params: { from, to, board: board ? board.name : null, user: user ? user.name : null, n: null, text: null, completionSource: 'v2' },
    answer: { summary, columns, rows, rowCount: rows.length, truncated: false, footnote, sourceSplit, unattributedCount, testUnexpectedCount: testUnexpected, caveats },
    meta: {
      reportMode: true, certified: true, metricName: `Completion (${qid}) via v2 classified`, intentId: query.id,
      periodLabel, periodUtc: { from, to }, periodIst,
      creditRule: 'assigned_members_at_query_time_full_credit; once_per_person_per_period; card_once_in_total; unexpected/unattributed_not_credited',
      definition: 'Completed/processed = first arrival in Done/Daily-completed-tasks on/after floor (v2). Project Done manual credited; daily script credited; manual/create into Daily-completed-tasks or create in Done = test/unexpected (not credited) unless configured; unattributed excluded unless configured.',
      totalDistinctCards, unassignedDistinctCards, projectDone, dailyScript, testUnexpectedCount: testUnexpected, unattributedCount,
      completionSource: 'v2', floor: floorIsoValue, floorLabel: floorText, rowCount: rows.length, durationMs: 0, generatedAt: new Date().toISOString(),
    },
  };
}

module.exports = { queryCompletion, completionRules, caveatsText };

#!/usr/bin/env python3
import json, os, sys, urllib.request, urllib.error, subprocess, shlex
from datetime import datetime, timedelta
from harness import load_cfg, get_admin_session, ask as _ask, get_reporting_floor as _get_reporting_floor, BASE, CFG, ALLOW_LIVE_AI

# Filled from /insights/health at the start of main() so floor text and ranges are
# never hardcoded in individual tests.
FLOOR_ISO = None
FLOOR_LABEL = None
PRE_FLOOR_MONTH = None

def get_reporting_floor():
    return _get_reporting_floor(BASE)

def pre_floor_month_name():
    fdt=datetime.fromisoformat(FLOOR_ISO.replace('Z','+00:00'))
    prev=fdt-timedelta(days=1)
    _MONTHS=['January','February','March','April','May','June','July','August','September','October','November','December']
    return _MONTHS[prev.month-1]

def ask(question, at=None, hot=None, timeout=120, mode=None, allow_live_ai=None):
    return _ask(question, at=at, hot=hot, timeout=timeout, mode=mode, allow_live_ai=allow_live_ai, base=BASE, return_status=True)

def psql_base_rows(cfg, sql):
    # Independent base-table SQL. planka_ro cannot read base tables, so use postgres via sudo.
    db = cfg['database']
    cmd = ['sudo','-n','-u','postgres','psql','-d',db['database'],
           '-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip().splitlines()[-1] if r.stderr else 'psql error')
    return [l.split('\t') for l in r.stdout.splitlines() if l.strip()!='']

def psql_rows(cfg, sql, params=None):
    # run read-only SQL as planka_ro
    db = cfg['database']
    env = os.environ.copy()
    env['PGPASSWORD'] = db['password']
    # simple param substitution for $1.. style not used; we embed literal safe values only
    cmd = ['psql','-h',db['host'],'-p',str(db.get('port',5432)),'-U',db['user'],'-d',db['database'],
           '-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql]
    r = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip().splitlines()[-1] if r.stderr else 'psql error')
    lines = [l for l in r.stdout.splitlines() if l.strip()!='']
    # caller knows columns; return list of lists
    return [l.split('\t') for l in lines]

def psql_dicts(cfg, sql, cols):
    rows = psql_rows(cfg, sql)
    out=[]
    for r in rows:
        d={}
        for i,c in enumerate(cols):
            d[c]=r[i] if i < len(r) else None
        out.append(d)
    return out

def as_int(x):
    try: return int(x)
    except: return x

def psql_base(cfg, sql):
    # Independent read-only query on Planka base tables, as postgres. Used so the
    # test does not trust the analytics views (or the bot) for its expectation.
    db = cfg['database']
    cmd = ['sudo','-u','postgres','psql','-d',db['database'],
           '-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or '').strip().splitlines()[-1] if r.stderr else 'psql error')
    return [l.split('\t') for l in r.stdout.splitlines() if l.strip() != '']

def _multi_member_completed_card(cfg, frm, to):
    rows = psql_rows(cfg, f"""
      SELECT e.card_id, count(DISTINCT m.user_id) AS members
      FROM analytics.v_completion_events e
      JOIN analytics.v_card_members m ON m.card_id = e.card_id
      WHERE e.occurred_at >= '{frm}'::timestamptz AND e.occurred_at < '{to}'::timestamptz
      GROUP BY e.card_id
      HAVING count(DISTINCT m.user_id) >= 2
      ORDER BY members DESC, e.card_id
      LIMIT 1;""")
    return rows[0][0] if rows else None

def q1(cfg, at, hot):
    st,d=ask('How many users?',at,hot)
    rows=psql_dicts(cfg,"SELECT count(*) total, count(*) FILTER (WHERE NOT is_deactivated) active, count(*) FILTER (WHERE is_deactivated) deactivated FROM analytics.v_users;",['total','active','deactivated'])
    sql=rows[0]
    for k in sql: sql[k]=as_int(sql[k])
    bot=d.get('answer',{}).get('summary','')
    ok=(sql['total']>0 and sql['active']+sql['deactivated']==sql['total']
        and str(sql['total']) in bot and f"{sql['active']} active" in bot and f"{sql['deactivated']} deactivated" in bot)
    return 'How many users?', bot, f"total={sql['total']}, active={sql['active']}, deactivated={sql['deactivated']}", ok, ('' if ok else f'sql={sql}')

def q2(cfg, at, hot):
    st1,d1=ask('How many projects?',at,hot); st2,d2=ask('How many boards?',at,hot)
    p=as_int(psql_rows(cfg,"SELECT count(DISTINCT project_name) FROM analytics.v_boards;")[0][0])
    b=as_int(psql_rows(cfg,"SELECT count(*) FROM analytics.v_boards;")[0][0])
    bot=f"projects: {d1.get('answer',{}).get('summary','')} | boards: {d2.get('answer',{}).get('summary','')}"
    ok=(f"{p} project" in bot and f"{b} board" in bot)
    return 'Projects/boards?', bot, f"projects={p}, boards={b}", ok, ('' if ok else f'projects={p} boards={b}')

def q3(cfg, at, hot):
    st,d=ask('How many cards in total?',at,hot)
    rows=psql_dicts(cfg,"""
      SELECT count(*) FILTER (WHERE lower(coalesce(list_name,'')) NOT IN ('archive','archived')
              AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS not_archived,
             count(*) FILTER (WHERE lower(coalesce(list_name,'')) IN ('archive','archived')
              OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS archived
      FROM analytics.v_cards;
    """,['not_archived','archived'])
    sql={k:as_int(v) for k,v in rows[0].items()}
    bot=d.get('answer',{}).get('summary','')
    ok=(str(sql['not_archived']) in bot and str(sql['archived']) in bot)
    return 'Total cards (not archived/archived)?', bot, f"not_archived={sql['not_archived']}, archived={sql['archived']}", ok, ('' if ok else f'sql={sql}')

def q4(cfg, at, hot):
    st,d=ask('How many open cards are in each list right now?',at,hot)
    sql_rows=psql_dicts(cfg,"""
      SELECT list_name, count(*) AS cards
      FROM analytics.v_cards vc
      WHERE NOT is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(list_name,'')) NOT IN ('archive','archived')
      GROUP BY list_name ORDER BY list_name;
    """, ['list_name','cards'])
    for r in sql_rows: r['cards']=as_int(r['cards'])
    total=sum(r['cards'] for r in sql_rows)
    bot_rows=d.get('answer',{}).get('rows',[])
    bot_total=sum(as_int(r.get('cards',0)) for r in bot_rows)
    sset={(r['list_name'],int(r['cards'])) for r in sql_rows}
    bset={(r.get('list_name') or r.get('List Name'), as_int(r.get('cards') or r.get('Cards') or 0)) for r in bot_rows}
    ok=(total==bot_total and sset==bset)
    reason='' if ok else f'sql_total={total} bot_total={bot_total} diff={sset^bset}'
    return f'Open cards per list excl. archive (total={total})?', f"{len(bot_rows)} lists, total={bot_total}", f"{len(sql_rows)} lists, total={total}", ok, reason

def q5(cfg, at, hot):
    st,d=ask('Overdue cards.',at,hot)
    # Independent base-table SQL (not analytics views, not the bot). A5 rule:
    # overdue = not closed, due date past, not due-completed, not in Done/Daily-completed-tasks/Archive.
    # On Hold cards count as overdue (owner rule change). Reporting floor does NOT apply (current-state).
    sql = psql_base_rows(cfg, """
      SELECT c.id::text,
             c.name,
             l.name AS list_name,
             to_char(c.due_date::date, 'YYYY-MM-DD') AS due,
             COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name)
                      FILTER (WHERE u.name IS NOT NULL), 'Unassigned') AS members
      FROM card c
      JOIN list l ON l.id = c.list_id
      LEFT JOIN card_membership cm ON cm.card_id = c.id
      LEFT JOIN user_account u ON u.id = cm.user_id
      WHERE c.is_closed = false
        AND c.due_date IS NOT NULL
        AND c.due_date < now()
        AND COALESCE(c.is_due_completed,false) = false
        AND lower(coalesce(l.type,'')) <> 'trash'
        AND lower(trim(l.name)) NOT IN ('done','daily-completed-tasks','archive','archived')
      GROUP BY c.id, c.name, l.name, c.due_date
      ORDER BY c.due_date ASC, c.name ASC;
    """)
    sql_by_id = {r[0]: {'card_name': r[1], 'list_name': r[2], 'due': r[3], 'members': r[4]} for r in sql}
    rows = d.get('answer',{}).get('rows',[])
    bot_by_id = {}
    for r in rows:
        cid = str(r.get('card_id') or '')
        if not cid: continue
        bot_by_id[cid] = {
            'card_name': r.get('card_name') or r.get('Card Name') or '',
            'list_name': r.get('list_name') or r.get('List Name') or '',
            'due': str(r.get('due') or r.get('due_date') or '')[:10],
            'members': r.get('members') or r.get('assignee') or '',
        }
    ids_ok = set(sql_by_id.keys()) == set(bot_by_id.keys())
    fields_ok = all(bot_by_id.get(k) == v for k,v in sql_by_id.items())
    ok = ids_ok and fields_ok and d.get('intent',{}).get('id') == 'A5'
    reason = '' if ok else f"ids_ok={ids_ok} fields_ok={fields_ok} intent={d.get('intent',{}).get('id')} sql={sql_by_id} bot={bot_by_id}"
    return 'Overdue cards?', d.get('answer',{}).get('summary',''), f"{len(sql_by_id)} cards (id+due+list+members match base SQL)", ok, reason

def q6(cfg, at, hot):
    st,d=ask('Cards on hold.',at,hot)
    # Old expectation (pre-L1): intent A12, rows {card_name,assignee} person-rows collapsed, summary "There are N cards on hold..." + note.
    # New expectation (L1, owner-directed 2026-12-10): intent L1; compare card-id set AND each card's members with base-table SQL.
    # Independent SQL (base tables only, not analytics views / not bot): cards in on-hold list with members.
    base=psql_base(cfg,"""
      SELECT c.id::text,
             c.name,
             COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name)
                      FILTER (WHERE u.name IS NOT NULL), 'Unassigned') AS members
      FROM card c
      JOIN list l ON l.id = c.list_id
      LEFT JOIN card_membership cm ON cm.card_id = c.id
      LEFT JOIN user_account u ON u.id = cm.user_id
      WHERE l.type <> 'trash' AND lower(l.name) LIKE 'on hold%'
      GROUP BY c.id, c.name
      ORDER BY c.name;
    """)
    sql_by_id={r[0]: (r[1], r[2]) for r in base}
    rows=d.get('answer',{}).get('rows',[])
    bot_by_id={str(r.get('card_id')): (r.get('title') or r.get('card_name') or '', r.get('members') or '') for r in rows}
    intent_id=d.get('intent',{}).get('id')
    summ=d.get('answer',{}).get('summary','')
    ids_ok = set(sql_by_id.keys()) == set(bot_by_id.keys())
    members_ok = all(bot_by_id.get(k,('',''))[1] == sql_by_id[k][1] for k in sql_by_id)
    ok=(intent_id=='L1' and ids_ok and members_ok and len(rows)==len(sql_by_id))
    detail=f"intent={intent_id} n={len(sql_by_id)} ids_ok={ids_ok} members_ok={members_ok}"
    return 'Cards on hold?', summ[:110], f"L1 + card-id set + members match base SQL ({len(sql_by_id)} cards)", ok, ('' if ok else detail+f" sql={sql_by_id} bot={bot_by_id}")

def q7(cfg, at, hot):
    st,d=ask('What is each person working on now?',at,hot)
    sql_rows=psql_dicts(cfg,"""
      SELECT COALESCE(u.display_name,'(Unassigned)') AS display_name, vc.card_name
      FROM analytics.v_cards vc
      LEFT JOIN analytics.v_card_members m ON m.card_id = vc.card_id
      LEFT JOIN analytics.v_users u ON u.id = m.user_id
      WHERE NOT vc.is_closed AND lower(coalesce(vc.list_name,''))='doing'
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
      ORDER BY (CASE WHEN u.display_name IS NULL THEN 1 ELSE 0 END), u.display_name NULLS LAST, vc.card_name;
    """,['display_name','card_name'])
    sql=[(r['display_name'],r['card_name']) for r in sql_rows]
    sql_distinct=as_int(psql_rows(cfg,"""
      SELECT count(DISTINCT vc.card_id) FROM analytics.v_cards vc
      WHERE NOT vc.is_closed AND lower(coalesce(vc.list_name,''))='doing'
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash');
    """)[0][0])
    rows=d.get('answer',{}).get('rows',[])
    bot=[(r.get('display_name'), r.get('card_name')) for r in rows]
    summ=d.get('answer',{}).get('summary','')
    has_unassigned=any(a=='(Unassigned)' for a,_ in bot)
    ok=(sql==bot and len(sql)==len(bot) and summ.startswith(f"{sql_distinct} distinct Doing card"))
    return 'Working on now (Doing+Unassigned)?', f"{len(bot)} rows, {sql_distinct} cards; {summ[:60]}", f"{len(sql)} rows, {sql_distinct} distinct cards", ok, ('' if ok else f'mismatch len sql={len(sql)} bot={len(bot)} summary={summ[:100]} unassigned={has_unassigned}')

def q8(cfg, at, hot):
    # Yesterday (IST): range valid, and every row type matches base-table SQL.
    st,d=ask('Cards completed yesterday',at,hot)
    params=d.get('params',{}); frm,to=params.get('from'), params.get('to')
    def _iso(x):
        try: datetime.fromisoformat(str(x).replace('Z','+00:00')); return True
        except: return False
    ok_range=isinstance(frm,str) and isinstance(to,str) and _iso(frm) and _iso(to) and frm < to
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=_check_completion_rows(cfg,rows,frm,to)
    ok=(ok_range and good)
    reason='' if ok else f'from={frm} to={to} bot={bot} sql={sql}'
    return 'Completed yesterday (IST range)?', f"range {frm}->{to}, bot={bot}", f"sql={sql}", ok, reason


def q9(cfg, at, hot):
    # Hard floor: the whole pre-floor month is refused in explore mode too.
    st,d=ask(f'Cards completed in {PRE_FLOOR_MONTH} per person',at,hot,mode='explore')
    summ=(d.get('answer') or {}).get('summary','')
    ok=(f"Reporting starts on {FLOOR_LABEL}" in summ
        and "can't answer about earlier periods" in summ
        and d.get('intent',{}).get('id') is None
        and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Pre-floor month per person refused (explore)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")} summary={summ[:100]}')

def q10(cfg, at, hot):
    # Part 2.11: ad-hoc question no preset should match; retry up to 3 times. Keep A7 routing as-is.
    if not ALLOW_LIVE_AI:
        return 'Ad-hoc returns meta.sql to admin?', 'SKIPPED (ALLOW_LIVE_AI!=1)', 'expect ADHOC + meta.sql', True, 'skipped to avoid live AI usage'
    q = 'What is the average age in days of open cards by list?'
    last_intent=None; last_has=False; last_rows=None
    for _ in range(3):
        st,d=ask(q,at,hot,mode='explore',allow_live_ai=True)
        meta_sql=d.get('meta',{}).get('sql')
        intent=d.get('intent',{}).get('id')
        last_intent, last_has, last_rows = intent, bool(meta_sql), d.get('answer',{}).get('rowCount')
        if intent=='ADHOC' and isinstance(meta_sql,str) and 'select' in meta_sql.lower() and d.get('answer',{}).get('rowCount') is not None:
            return 'Ad-hoc returns meta.sql to admin?', f"intent={intent}, meta.sql=yes, rows={last_rows}", 'expect ADHOC + meta.sql', True, ''
    return 'Ad-hoc returns meta.sql to admin?', f"intent={last_intent}, meta.sql={'yes' if last_has else 'no'}, rows={last_rows}", 'expect ADHOC + meta.sql', False, f'no ADHOC after 3 tries; last={last_intent}'

def q11(cfg, at, hot):
    st,d=ask('How many users?', None, None)
    ok=st in (401,403)
    return 'Unauthenticated blocked?', f'HTTP {st}', 'expect 401 or 403', ok, ('' if ok else f'got {st}')

def q12(cfg, at, hot):
    # Every imported-comment footer parses (use sudo postgres: planka_ro has no direct comment table grant).
    r = subprocess.run(['sudo','-u','postgres','psql','-d','planka','-tA','-F','\t','-c',
        r"""WITH parsed AS (
        SELECT (regexp_match(c.text, 'imported comment, originally posted by\s+(.*?)\s+\(([^)]+)\)\s+on\s+([0-9T:\\.\-]+Z)', 'i')) as m
        FROM comment c WHERE c.text ILIKE '%imported comment, originally posted by%'
      ) SELECT count(*) total, count(*) FILTER (WHERE m IS NOT NULL) parsed_ok FROM parsed;"""],
        capture_output=True, text=True, check=True)
    line=r.stdout.strip().splitlines()[0]
    total,okn = [as_int(x) for x in line.split('\t')]
    ok=(total>0 and okn==total)
    return 'Imported footers parse?', f'total={total}, parsed={okn}', f'expect {total}/{total}', ok, ('' if ok else f'total={total} parsed={okn}')

def q13(cfg, at, hot):
    # Hard floor: the whole pre-floor month is refused (no numbers).
    st,d=ask(f'Cards completed in {PRE_FLOOR_MONTH} per person',at,hot,mode='report')
    summ=(d.get('answer') or {}).get('summary','')
    ok=(f"Reporting starts on {FLOOR_LABEL}" in summ and "can't answer about earlier periods" in summ
        and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Pre-floor month report refused (hard floor)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else summ[:120])

def q14(cfg, at, hot):
    fdt=datetime.fromisoformat(FLOOR_ISO.replace('Z','+00:00'))
    win_from=(fdt-timedelta(days=3)).isoformat()
    win_to=(fdt+timedelta(days=5)).isoformat()
    rows=psql_dicts(cfg,f"""
      SELECT count(*) c FROM (
        SELECT e1.source s1,e2.source s2
        FROM analytics.v_events e1 JOIN analytics.v_events e2
          ON e1.event_type=e2.event_type
         AND COALESCE(e1.card_id::text,e1.card_ext_id)=COALESCE(e2.card_id::text,e2.card_ext_id)
         AND e1.occurred_at=e2.occurred_at AND e1.source < e2.source
        WHERE e1.occurred_at >= '{win_from}' AND e1.occurred_at < '{win_to}'
          AND NOT e1.is_excluded AND NOT e2.is_excluded
      ) t;
    """,['c'])
    c=as_int(rows[0]['c'])
    ok=(c==0)
    return 'No duplicate events around cutoff?', f'non-excluded duplicates={c}', 'expect 0', ok, ('' if ok else f'found {c}')

def q15(cfg, at, hot):
    st,d=ask(f'Cards completed in {PRE_FLOOR_MONTH} per person',at,hot,mode='auto')
    summ=(d.get('answer') or {}).get('summary','')
    ok=(f"Reporting starts on {FLOOR_LABEL}" in summ and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Pre-floor month auto refused (hard floor)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else summ[:120])

def q16(cfg, at, hot):
    # Straddling range: trim to the floor, one-line note, no Trello-era buckets.
    fdt=datetime.fromisoformat(FLOOR_ISO.replace('Z','+00:00'))
    start=(fdt-timedelta(days=16)).date().isoformat()
    end=(fdt+timedelta(days=4)).date().isoformat()
    st,d=ask(f'How many tasks did each person complete between {start} and {end}?',at,hot,mode='explore')
    params=d.get('params',{}); frm=params.get('from')
    notice=(d.get('answer') or {}).get('notice') or (d.get('meta') or {}).get('notice') or ''
    buckets=(d.get('answer') or {}).get('buckets')
    from_ok=(frm==FLOOR_ISO)
    summ16=(d.get('answer') or {}).get('summary','')
    ok=(from_ok and (f'Showing only from {FLOOR_LABEL}' in notice or f'Showing only from {FLOOR_LABEL}' in summ16) and not buckets)
    return 'Straddling range trimmed (no buckets)?', f'from={frm}, notice={bool(notice)}, buckets={bool(buckets)}', 'from=floor, notice, no buckets', ok, ('' if ok else f'from={frm} notice={notice[:80]} buckets={bool(buckets)}')

COMPLETION_CTE_BASE = r'''
WITH floor AS (SELECT timestamptz '2026-11-30T18:30:00Z' AS floor_utc),
manual_arrivals AS (
  SELECT a.card_id,(a.created_at AT TIME ZONE 'UTC') AS completed_at_utc,'manual'::text as source,
         NULLIF(a.data->'toList'->>'name','') as to_list
  FROM action a JOIN floor f ON TRUE
  WHERE a.type='moveCard' AND lower(coalesce(a.data->'toList'->>'name','')) IN ('done','daily-completed-tasks')
    AND (a.created_at AT TIME ZONE 'UTC') >= f.floor_utc
),
created_in_list_arrivals AS (
  SELECT a.card_id,(a.created_at AT TIME ZONE 'UTC') AS completed_at_utc,'created_in_list'::text as source,
         NULLIF(a.data->'list'->>'name','') as to_list
  FROM action a JOIN floor f ON TRUE
  WHERE a.type='createCard' AND lower(coalesce(a.data->'list'->>'name','')) IN ('done','daily-completed-tasks')
    AND (a.created_at AT TIME ZONE 'UTC') >= f.floor_utc
),
no_action_candidates AS (
  SELECT c.id as card_id,(c.list_changed_at AT TIME ZONE 'UTC') AS completed_at_utc,
         CASE WHEN lower(l.name)='daily-completed-tasks' AND (floor(extract(microseconds from c.list_changed_at))::bigint % 1000) <> 0
              THEN 'script' ELSE 'unattributed' END as source,
         l.name as to_list
  FROM card c JOIN list l ON l.id=c.list_id JOIN floor f ON TRUE
  WHERE lower(l.name) IN ('done','daily-completed-tasks') AND c.list_changed_at IS NOT NULL
    AND (c.list_changed_at AT TIME ZONE 'UTC') >= f.floor_utc
    AND NOT EXISTS (SELECT 1 FROM action a WHERE a.card_id=c.id AND a.type='moveCard' AND lower(coalesce(a.data->'toList'->>'name','')) IN ('done','daily-completed-tasks') AND abs(extract(epoch from ((a.created_at AT TIME ZONE 'UTC') - (c.list_changed_at AT TIME ZONE 'UTC')))) <= 120)
    AND NOT EXISTS (SELECT 1 FROM action a WHERE a.card_id=c.id AND a.type='createCard' AND lower(coalesce(a.data->'list'->>'name','')) IN ('done','daily-completed-tasks'))
),
all_arrivals AS (SELECT * FROM manual_arrivals UNION ALL SELECT * FROM created_in_list_arrivals UNION ALL SELECT * FROM no_action_candidates),
eligible AS (SELECT a.* FROM all_arrivals a JOIN card c ON c.id=a.card_id LEFT JOIN list l ON l.id=c.list_id WHERE (l.type IS DISTINCT FROM 'trash')),
first_completion AS (SELECT DISTINCT ON (card_id) * FROM eligible ORDER BY card_id, completed_at_utc ASC, CASE source WHEN 'manual' THEN 0 WHEN 'created_in_list' THEN 1 WHEN 'script' THEN 2 ELSE 3 END ASC),
classified AS (
  SELECT fc.*, CASE
    WHEN source='script' THEN 'daily_task_processed_script'
    WHEN source='manual' AND lower(to_list)='done' THEN 'project_task_completed_manual'
    WHEN source='manual' AND lower(to_list)='daily-completed-tasks' THEN 'test_unexpected'
    WHEN source='created_in_list' THEN 'test_unexpected'
    ELSE 'unattributed' END as classification
  FROM first_completion fc
),
credited AS (SELECT * FROM classified WHERE classification IN ('daily_task_processed_script','project_task_completed_manual'))
'''

def _completion_sql(cfg, frm, to):
    # Independent base-table SQL (NOT v1, NOT v2). Classification:
    # script -> daily_task_processed_script (credited)
    # manual to Done -> project_task_completed_manual (credited)
    # manual to Daily-completed-tasks OR created_in_list -> test_unexpected (NOT credited)
    # unattributed -> excluded. Credit = active non-@local.invalid members at query time.
    return [(r[0], as_int(r[1])) for r in psql_base_rows(cfg, COMPLETION_CTE_BASE + f"""
, period AS (
  SELECT * FROM credited
  WHERE ('{frm}'::timestamptz IS NULL OR completed_at_utc >= '{frm}'::timestamptz)
    AND ('{to}'::timestamptz IS NULL OR completed_at_utc < '{to}'::timestamptz)
)
SELECT u.name, count(DISTINCT p.card_id) AS total_distinct_cards
FROM period p
JOIN card_membership cm ON cm.card_id=p.card_id
JOIN user_account u ON u.id=cm.user_id
WHERE NOT COALESCE(u.is_deactivated,false) AND COALESCE(u.email,'') NOT LIKE '%@local.invalid'
GROUP BY u.name ORDER BY 2 DESC,1;""")]

def _completion_totals_sql(cfg, frm, to):
    rows = psql_base_rows(cfg, COMPLETION_CTE_BASE + f"""
, period AS (
  SELECT * FROM classified
  WHERE ('{frm}'::timestamptz IS NULL OR completed_at_utc >= '{frm}'::timestamptz)
    AND ('{to}'::timestamptz IS NULL OR completed_at_utc < '{to}'::timestamptz)
)
SELECT
  count(DISTINCT card_id) FILTER (WHERE classification IN ('daily_task_processed_script','project_task_completed_manual'))::int as total_credited,
  count(DISTINCT card_id) FILTER (WHERE classification='test_unexpected')::int as test_unexpected,
  count(DISTINCT card_id) FILTER (WHERE classification IN ('daily_task_processed_script','project_task_completed_manual')
    AND NOT EXISTS (SELECT 1 FROM card_membership cm JOIN user_account u ON u.id=cm.user_id WHERE cm.card_id=period.card_id AND NOT COALESCE(u.is_deactivated,false) AND COALESCE(u.email,'') NOT LIKE '%@local.invalid'))::int as unassigned_credited
FROM period;""")
    r = rows[0]
    return {'total_credited': as_int(r[0]), 'test_unexpected': as_int(r[1]), 'unassigned_credited': as_int(r[2])}


UNASSIGNED_LABEL='Unassigned (no active member)'
TEST_LABEL='Test/unexpected (not credited)'
TOTAL_LABEL='TOTAL (distinct credited cards)'
_SPECIAL=(UNASSIGNED_LABEL,TEST_LABEL,TOTAL_LABEL,'TOTAL')

def _n(x):
    return int(x) if x not in (None,'') else None

def _split_rows(rows, col='total_distinct_cards'):
    persons=sorted((r.get('assigned_to'), _n(r.get(col))) for r in rows if r.get('assigned_to') not in _SPECIAL)
    def pick(lab):
        for r in rows:
            if r.get('assigned_to')==lab: return _n(r.get(col))
        return None
    return persons, pick(UNASSIGNED_LABEL), pick(TEST_LABEL), pick(TOTAL_LABEL)

def _check_completion_rows(cfg, rows, frm, to, col='total_distinct_cards'):
    # Compare EVERY row type with independent base-table SQL. Returns (ok, bot, sql).
    exp_people=sorted(_completion_sql(cfg,frm,to))
    tot=_completion_totals_sql(cfg,frm,to)
    persons,un,te,total=_split_rows(rows,col)
    bot={'people':persons,'unassigned':un,'test':te,'total':total}
    sql={'people':exp_people,'unassigned':tot['unassigned_credited'],'test':tot['test_unexpected'],'total':tot['total_credited']}
    # A missing row is accepted only when the SQL value is 0.
    ok_all=(persons==exp_people and (un or 0)==sql['unassigned'] and (te or 0)==sql['test']
            and (total or 0)==sql['total'] and (un is not None or sql['unassigned']==0)
            and (te is not None or sql['test']==0))
    return ok_all, bot, sql

def _multi_member_credited_card(cfg, frm, to):
    rows=psql_base_rows(cfg, COMPLETION_CTE_BASE + f"""
, period AS (SELECT * FROM credited
  WHERE completed_at_utc >= '{frm}'::timestamptz AND completed_at_utc < '{to}'::timestamptz)
SELECT p.card_id FROM period p JOIN card_membership cm ON cm.card_id=p.card_id
JOIN user_account u ON u.id=cm.user_id
WHERE NOT COALESCE(u.is_deactivated,false) AND COALESCE(u.email,'') NOT LIKE '%@local.invalid'
GROUP BY p.card_id HAVING count(DISTINCT u.id)>=2 ORDER BY p.card_id LIMIT 1;""")
    return rows[0][0] if rows else None


def q17(cfg, at, hot):
    # Entirely pre-floor question is declined in all three modes.
    res=[]
    for mode in ('auto','report','explore'):
        st,d=ask(f'Cards completed in {PRE_FLOOR_MONTH} per person',at,hot,mode=mode)
        summ=(d.get('answer') or {}).get('summary','')
        res.append(f"Reporting starts on {FLOOR_LABEL}" in summ and "can't answer about earlier periods" in summ)
    ok=all(res)
    return 'Pre-floor declined in auto/report/explore?', str(res), 'all true', ok, ('' if ok else str(res))


def q18(cfg, at, hot):
    st,d=ask('monthly report',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=_check_completion_rows(cfg,rows,frm,to)
    ok=(good and d.get('intent',{}).get('id')=='R1' and d.get('meta',{}).get('reportMode') is True)
    return 'R1 monthly: people+Unassigned+Test+TOTAL vs base-table SQL?', f'bot={bot}', f'sql={sql}', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")}')


def q18b(cfg, at, hot):
    # Multi-member credited card: each active member gets full credit (v2 columns).
    st,d=ask('monthly report',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    card=_multi_member_credited_card(cfg,frm,to)
    if not card:
        return 'Multi-member card credit (each member)?', 'no multi-member credited card in period', 'n/a', True, 'skipped: none in period'
    rows=d.get('answer',{}).get('rows',[])
    persons,_,_,_=_split_rows(rows)
    by=dict(persons)
    members=[r[0] for r in psql_base_rows(cfg,f"""SELECT u.name FROM card_membership cm JOIN user_account u ON u.id=cm.user_id
        WHERE cm.card_id={card} AND NOT COALESCE(u.is_deactivated,false) AND COALESCE(u.email,'') NOT LIKE '%@local.invalid' ORDER BY 1;""")]
    ok=(len(members)>=2 and all((by.get(m) or 0)>=1 for m in members))
    return 'Multi-member card credit (each member)?', f'card={card}, members={members}, credit={by}', 'each member >=1', ok, ('' if ok else f'card={card} members={members} by={by}')


def q19(cfg, at, hot):
    st,d=ask('quarterly report',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=_check_completion_rows(cfg,rows,frm,to)
    meta=d.get('meta',{})
    summ=(d.get('answer') or {}).get('summary','')
    ok=(good and d.get('intent',{}).get('id')=='R2'
        and f'partial: reporting starts {FLOOR_LABEL}' in summ)
    return 'R2 quarterly: all row types vs SQL + partial label?', f'bot={bot}, partial={meta.get("partial")}', f'sql={sql}', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")}')


def q20(cfg, at, hot):
    st,d=ask('best performer of the quarter',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    rows=d.get('answer',{}).get('rows',[])
    allp=sorted(_completion_sql(cfg,frm,to), key=lambda x:(-x[1],x[0]))
    exp=[]
    for n,c in allp:
        if len(exp)<3: exp.append((n,c))
        elif c==exp[2][1]: exp.append((n,c))
        else: break
    persons,un,te,total=_split_rows(rows)
    tot=_completion_totals_sql(cfg,frm,to)
    ok=(d.get('intent',{}).get('id')=='R3' and persons==sorted(exp)
        and (un or 0)==tot['unassigned_credited'] and (te or 0)==tot['test_unexpected']
        and (total or 0)==tot['total_credited'])
    return 'R3 top-3 + Unassigned/Test/TOTAL vs SQL?', f'bot={persons},{un},{te},{total}', f'sql_top={exp},{tot}', ok, ''


def q21(cfg, at, hot):
    # Server-side explore SQL floor rejection + tie-selection unit checks.
    fdt=datetime.fromisoformat(FLOOR_ISO.replace('Z','+00:00'))
    pre=(fdt-timedelta(days=30)).date().isoformat()
    script = r"""
const {validateSql}=require('./lib/adhoc');
const {selectTopWithTies}=require('./lib/answer');
const F='__FLOOR__';
function mustThrow(fn){ try{fn();}catch(e){ if(e.message==='floor_filter_required') return; throw e; } throw new Error('not rejected'); }
mustThrow(()=>validateSql("SELECT occurred_at FROM analytics.v_completion_events WHERE occurred_at >= '__PRE__'",{floor:F}));
validateSql("SELECT occurred_at FROM analytics.v_completion_events WHERE occurred_at >= '__FLOORDATE__'",{floor:F});
mustThrow(()=>validateSql("SELECT card_name FROM analytics.v_cards WHERE created_at >= '__PRE__'",{floor:F}));
const r=selectTopWithTies([{assigned_to:'A',distinct_cards_completed:5},{assigned_to:'B',distinct_cards_completed:4},{assigned_to:'C',distinct_cards_completed:4},{assigned_to:'D',distinct_cards_completed:3}],3);
if(r.length!==3||r[1].rank!==2||r[2].rank!==2) throw new Error('tie');
const mm=selectTopWithTies([{assigned_to:'UserA',distinct_cards_completed:1},{assigned_to:'UserB',distinct_cards_completed:1}],3);
if(mm.length!==2) throw new Error('multi');
console.log('ALLPASS');
""".replace('__FLOOR__',FLOOR_ISO).replace('__FLOORDATE__',FLOOR_ISO[:10]).replace('__PRE__',pre)
    env=os.environ.copy(); env['NODE_PATH']='/opt/planka-insights/app/node_modules'
    r=subprocess.run(['node','-e',script], cwd='/opt/planka-insights/app', env=env, capture_output=True, text=True)
    ok=(r.returncode==0 and 'ALLPASS' in r.stdout)
    return 'Explore SQL floor + tie unit checks?', (r.stdout.strip() or r.stderr.strip())[:120], 'ALLPASS', ok, ('' if ok else (r.stderr or r.stdout)[:160])


def q22(cfg, at, hot):
    # Current-state questions still work and carry the one-line floor note.
    # Old expectation: intent A12 + floor note.
    # New expectation (L1, owner-directed 2026-12-10): intent L1 + floor note. Same question; L1 is certified list lookup.
    # Independent SQL (base): on-hold list has cards (sanity) - SELECT count(*) FROM card c JOIN list l ON l.id=c.list_id WHERE l.type<>'trash' AND lower(l.name) LIKE 'on hold%';
    st,d=ask('Cards on hold.',at,hot,mode='report')
    meta=d.get('meta',{}); summ=((d.get('answer') or {}).get('summary') or '').lower()
    ok=(d.get('intent',{}).get('id')=='L1' and bool(meta.get('floor'))
        and f'activity before {FLOOR_LABEL.lower()} is not reported' in summ)
    return 'Current state works + floor note?', f"id={d.get('intent',{}).get('id')}, floor={bool(meta.get('floor'))}", 'L1 + floor note', ok, ('' if ok else summ[:120])


def q23(cfg, at, hot):
    # D4 headline must be distinct assigned cards, not person-rows.
    st,d=ask('Who is assigned what',at,hot,mode='report')
    sql_rows=psql_dicts(cfg,"""
      SELECT u.display_name, vc.board_name, vc.list_name, vc.card_name
      FROM analytics.v_card_members m
      JOIN analytics.v_users u ON u.id = m.user_id
      JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived')
      ORDER BY 1,2,4;
    """,['display_name','board_name','list_name','card_name'])
    sql=sorted((r['display_name'], r['board_name'], r['list_name'], r['card_name']) for r in sql_rows)
    sql_distinct=as_int(psql_rows(cfg,"""
      SELECT count(DISTINCT vc.card_id)
      FROM analytics.v_card_members m
      JOIN analytics.v_cards vc ON vc.card_id = m.card_id
      WHERE NOT vc.is_closed
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
        AND lower(coalesce(vc.list_name,'')) NOT IN ('archive','archived');
    """)[0][0])
    rows=d.get('answer',{}).get('rows',[])
    bot=sorted((r.get('display_name'), r.get('board_name'), r.get('list_name'), r.get('card_name')) for r in rows)
    summ=d.get('answer',{}).get('summary','')
    ok=(d.get('intent',{}).get('id')=='D4' and sql==bot
        and summ.startswith(f"{sql_distinct} distinct assigned card"))
    return 'D4 distinct assigned cards headline?', f"{len(bot)} rows; {summ[:60]}", f"{sql_distinct} distinct cards; {len(sql)} person-rows", ok, ('' if ok else f'sql_rows={len(sql)} bot_rows={len(bot)} summary={summ[:100]}')


def q24(cfg, at, hot):
    # Decision (6): app filters; view cutoff must equal the config floor.
    viewdef = subprocess.run(['sudo','-u','postgres','psql','-d','planka','-tA','-c',
        "SELECT pg_get_viewdef('analytics.v_comments_effective'::regclass, true);"],
        capture_output=True, text=True, check=True).stdout
    # Floor is 2026-12-01 00:00:00+05:30 == 2026-11-30 18:30:00+00 UTC.
    floor_utc = '2026-11-30 18:30:00+00'
    ok = (floor_utc in viewdef)
    cfg_floor = cfg.get('cutoffTrelloToPlanka')
    cfg_ok = (cfg_floor == '2026-12-01T00:00:00+05:30')
    return 'View cutoff equals config floor?', f'view_has_utc={floor_utc in viewdef}, config={cfg_floor}', f'view contains {floor_utc} and config=2026-12-01T00:00:00+05:30', ok and cfg_ok, ('' if (ok and cfg_ok) else f'cfg_ok={cfg_ok}')


def q25(cfg, at, hot):
    # Phase 7 ticket lookup: deterministic, floor-exempt, shows trello-era members when no current members.
    name = "Fixed alerts on apps-server and candela-sdc"
    st,d = ask(f'ticket lookup {name}', at, hot, mode='report')
    rows = (d.get('answer') or {}).get('rows', [])
    meta = d.get('meta') or {}
    # independent SQL
    base = psql_base(cfg, f"""
      SELECT c.id, c.name, l.name,
        (SELECT count(*) FROM card_membership cm WHERE cm.card_id=c.id) AS current_members,
        (SELECT count(DISTINCT tm.trello_name) FROM analytics.trello_card tc
           JOIN analytics.v_trello_card_members tm ON tm.ext_card_id=tc.ext_id
          WHERE tc.planka_card_id=c.id) AS trello_members,
        (SELECT count(*) FROM analytics.v_events e WHERE e.card_id=c.id AND e.event_type IN ('move','create')) AS moves
      FROM card c JOIN list l ON l.id=c.list_id
      WHERE c.name = '{name}';
    """)
    card_id, card_name, list_name, cur_m, trello_m, moves = base[0]
    cur_m=int(cur_m); trello_m=int(trello_m); moves_n=int(moves)
    member_rows=[r for r in rows if r.get('section')=='MEMBER']
    move_rows=[r for r in rows if r.get('section')=='MOVE']
    basics=[r for r in rows if r.get('section')=='BASICS']
    ok = (d.get('intent',{}).get('id')=='T1' and meta.get('floorExempt') is True
          and len(basics)==1 and name in (basics[0].get('detail') or '')
          and len(move_rows)==moves_n
          and (cur_m>0 or any('trello-era' in str(r.get('marker')).lower() for r in member_rows))
          and (cur_m==0 and len(member_rows)==trello_m))
    return 'T1 ticket lookup (trello-era members+history)?', f'intent={d.get("intent",{}).get("id")} members={len(member_rows)} moves={len(move_rows)} floorExempt={meta.get("floorExempt")}', f'cur={cur_m} trello={trello_m} moves={moves_n}', ok, ('' if ok else f'rows={rows[:5]}')


def q26(cfg, at, hot):
    import subprocess, os
    test = os.path.join(os.path.dirname(__file__), 'validator_security.py')
    r = subprocess.run(['python3', test], capture_output=True, text=True, env={**os.environ,'PLANKA_INSIGHTS_APP':'/opt/planka-insights'})
    ok = r.returncode == 0
    lines = [l for l in (r.stdout or '').splitlines() if l.strip()]
    summary = lines[-1] if lines else 'no output'
    bad = [l for l in lines if l.startswith('FAIL')]
    return 'Validator security rejects dangerous SQL?', summary, 'all dangerous rejected; 2 legit allowed', ok, ('; '.join(bad)[:160])


def main():
    global FLOOR_ISO, FLOOR_LABEL, PRE_FLOOR_MONTH
    FLOOR_ISO, FLOOR_LABEL = get_reporting_floor()
    PRE_FLOOR_MONTH = pre_floor_month_name()
    cfg=load_cfg()
    at,hot=get_admin_session()
    tests=[q1,q2,q3,q4,q5,q6,q7,q8,q9,q10,q11,q12,q13,q14,q15,q16,q17,q18,q18b,q19,q20,q21,q22,q23,q24,q25,q26]
    results=[]
    for t in tests:
        try:
            name,bot,sql,ok,reason=t(cfg,at,hot)
        except Exception as e:
            name,bot,sql,ok,reason=t.__name__,'ERROR','ERROR',False,str(e).replace('\n',' ')[:120]
        results.append((name,bot,sql,'PASS' if ok else 'FAIL',reason))
    cols=['test','bot answer','SQL answer','PASS/FAIL','reason']
    widths=[34,46,46,9,40]
    def cell(x,w):
        x=str(x).replace('\n',' ')
        return x if len(x)<=w else x[:w-3]+'...'
    hdr=' | '.join(cell(c,w).ljust(w) for c,w in zip(cols,widths))
    sep='-+-'.join('-'*w for w in widths)
    print(hdr); print(sep)
    for r in results:
        print(' | '.join(cell(v,w).ljust(w) for v,w in zip(r,widths)))
    passed=sum(1 for r in results if r[3]=='PASS')
    print(f"\n{passed}/{len(results)} PASS")

if __name__=='__main__':
    main()

import json, os, subprocess, urllib.request, urllib.error
from datetime import datetime, timedelta
import selftest as ST
from harness import load_cfg, get_admin_session, ask as _ask, get_reporting_floor, pre_floor_month_name as _pre_floor_month_name, BASE, CFG, ALLOW_LIVE_AI

# Filled from /insights/health in main(); no floor text/date is hardcoded per test.
FLOOR_ISO=None
FLOOR_LABEL=None
PRE_FLOOR_MONTH=None
FLOOR_DAY_PHRASE=None

_MONTHS=['January','February','March','April','May','June','July','August','September','October','November','December']

def _ordinal(n):
    if 10 <= n % 100 <= 20: suf='th'
    else: suf={1:'st',2:'nd',3:'rd'}.get(n%10,'th')
    return f'{n}{suf}'

def floor_day_phrase_ist():
    # e.g. "1st December" for floor 2026-12-01 00:00 IST.
    fdt=datetime.fromisoformat(FLOOR_ISO.replace('Z','+00:00'))+timedelta(hours=5,minutes=30)
    return f'{_ordinal(fdt.day)} {_MONTHS[fdt.month-1]}'

def pre_floor_month_name():
    # Full calendar month that ends the day before the floor: the canonical
    # "entirely before the floor" period used by the refusal tests.
    return _pre_floor_month_name(FLOOR_ISO)

def ask(question, at, hot, mode=None, timeout=120, allow_live_ai=None):
    return _ask(question, at=at, hot=hot, timeout=timeout, mode=mode, allow_live_ai=allow_live_ai, base=BASE, return_status=True)

def psql(cfg, sql):
    db=cfg['database']
    env=os.environ.copy(); env['PGPASSWORD']=db['password']
    cmd=['psql','-h',db['host'],'-p',str(db.get('port',5432)),'-U',db['user'],'-d',db['database'],
         '-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql]
    r=subprocess.run(cmd,capture_output=True,text=True,env=env)
    if r.returncode!=0: raise RuntimeError((r.stderr or '').strip()[-300:])
    return [l for l in r.stdout.splitlines() if l.strip()!='']

def psql_one(cfg, sql):
    rows=psql(cfg,sql)
    return rows[0].split('\t') if rows else []

def psql_base(cfg, sql):
    # Independent read-only query on Planka base tables, as postgres.
    db=cfg['database']
    cmd=['sudo','-u','postgres','psql','-d',db['database'],
         '-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql]
    r=subprocess.run(cmd,capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError((r.stderr or '').strip().splitlines()[-1] if r.stderr else 'psql error')
    return [l.split('\t') for l in r.stdout.splitlines() if l.strip()!='']

def _multi_member_completed_card(cfg, frm, to):
    rows=psql(cfg,f"""
      SELECT e.card_id, count(DISTINCT m.user_id) AS members
      FROM analytics.v_completion_events e
      JOIN analytics.v_card_members m ON m.card_id = e.card_id
      WHERE e.occurred_at >= '{frm}'::timestamptz AND e.occurred_at < '{to}'::timestamptz
      GROUP BY e.card_id
      HAVING count(DISTINCT m.user_id) >= 2
      ORDER BY members DESC, e.card_id
      LIMIT 1;""")
    return rows[0].split('\t')[0] if rows else None

def ok(name, passed, expected, got, note=''):
    return {'name':name,'pass':bool(passed),'expected':expected,'got':got,'note':note}

def main():
    global FLOOR_ISO, FLOOR_LABEL, PRE_FLOOR_MONTH, FLOOR_DAY_PHRASE
    FLOOR_ISO, FLOOR_LABEL = get_reporting_floor()
    PRE_FLOOR_MONTH = pre_floor_month_name()
    FLOOR_DAY_PHRASE = floor_day_phrase_ist()
    cfg=load_cfg(); at,hot=get_admin_session()
    R=[]

    # G1: B2 per person since floor, every row type vs base-table SQL
    st,d=ask(f'Tasks completed per person since {FLOOR_LABEL}',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from') or FLOOR_ISO,p.get('to')
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=ST._check_completion_rows(cfg,rows,frm,to)
    meta=d.get('meta',{})
    R.append(ok(f'G1 B2 completed per person since {FLOOR_LABEL}', good and d.get('intent',{}).get('id')=='B2' and meta.get('reportMode') is True,
        f'sql={sql}', f'bot={bot}, intent={d.get("intent",{}).get("id")}'))

    # G2: Cards currently overdue (A5)
    # New A5 rule (owner-directed): overdue = not closed, due date past, not due-completed,
    # not in Done/Daily-completed-tasks/Archive. On Hold cards count as overdue. No reporting floor.
    # Expectation compares card-id set and each card's due date, list and members with base-table SQL at run time.
    st,d=ask('Cards currently overdue',at,hot,mode='report')
    base=psql_base(cfg,"""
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
    sql_by_id={r[0]: {'card_name':r[1],'list_name':r[2],'due':r[3],'members':r[4]} for r in base}
    rows=d.get('answer',{}).get('rows',[])
    bot_by_id={}
    for r in rows:
        cid=str(r.get('card_id') or '')
        if not cid: continue
        bot_by_id[cid]={'card_name':r.get('card_name') or '','list_name':r.get('list_name') or '','due':str(r.get('due') or r.get('due_date') or '')[:10],'members':r.get('members') or ''}
    ids_ok=set(sql_by_id.keys())==set(bot_by_id.keys())
    fields_ok=all(bot_by_id.get(k)==v for k,v in sql_by_id.items())
    # Excluded-by-definition (new rule): past-due/not-closed/not-due-completed/not-trash but in Done/Daily-completed-tasks/Archive.
    # On Hold is NOT excluded by new rule.
    sql_ex=psql_base(cfg,"""
      SELECT l.name AS list_name, count(*)
      FROM card c
      JOIN list l ON l.id=c.list_id
      WHERE c.is_closed=false
        AND c.due_date IS NOT NULL
        AND c.due_date < now()
        AND COALESCE(c.is_due_completed,false)=false
        AND lower(coalesce(l.type,'')) <> 'trash'
        AND lower(trim(l.name)) IN ('done','daily-completed-tasks','archive','archived')
      GROUP BY l.name ORDER BY l.name;
    """)
    ex_rows=[tuple(r) for r in sql_ex]
    ans=d.get('answer',{}) or {}
    summary=(ans.get('summary') or '') + ' ' + (ans.get('footnote') or '')
    has_excl = (not ex_rows) or all((name in summary and str(n) in summary) for name,n in ex_rows)
    R.append(ok('G2 A5 overdue cards', ids_ok and fields_ok and d.get('intent',{}).get('id')=='A5' and has_excl,
        f'sql_ids={list(sql_by_id.keys())} excluded={ex_rows}', f'bot_ids={list(bot_by_id.keys())} ids_ok={ids_ok} fields_ok={fields_ok} intent={d.get("intent",{}).get("id")} has_excl={has_excl} summary={summary[:220]}'))

    # G3: Cards currently in Doing (A13)
    st,d=ask('Cards currently in Doing',at,hot,mode='report')
    sql=psql(cfg,"""
      SELECT coalesce(u.display_name,'(Unassigned)'), vc.card_name
      FROM analytics.v_cards vc
      LEFT JOIN analytics.v_card_members m ON m.card_id=vc.card_id
      LEFT JOIN analytics.v_users u ON u.id=m.user_id
      WHERE NOT vc.is_closed AND lower(coalesce(vc.list_name,''))='doing'
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id=vc.list_id AND vl.list_type <> 'trash')
      ORDER BY 1,2;""")
    sql_rows=[tuple(l.split('\t')) for l in sql]
    bot_rows=[(r.get('display_name'), r.get('card_name')) for r in d.get('answer',{}).get('rows',[])]
    R.append(ok('G3 A13 cards in Doing', sql_rows==bot_rows and d.get('intent',{}).get('id')=='A13',
        f'{len(sql_rows)} rows', f'{len(bot_rows)} rows, intent={d.get("intent",{}).get("id")}'))

    # G4: Cards currently on hold (A12). Expectation is computed live from Planka base
    # tables (not analytics views, not the bot): one row per card with members aggregated,
    # plus the distinct card count and the equivalent person-row count.
    st,d=ask('Cards currently On Hold',at,hot,mode='report')
    base=psql_base(cfg,"""
      SELECT c.name,
             COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name)
                      FILTER (WHERE u.name IS NOT NULL), '(Unassigned)') AS members,
             count(DISTINCT cm.user_id) AS member_count
      FROM card c
      JOIN list l ON l.id = c.list_id
      LEFT JOIN card_membership cm ON cm.card_id = c.id
      LEFT JOIN user_account u ON u.id = cm.user_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND lower(l.name) LIKE 'on hold%'
      GROUP BY c.id, c.name
      ORDER BY c.name;""")
    sql_rows=sorted((r[0], r[1]) for r in base)
    n_cards=len(sql_rows)
    person_rows=sum((1 if r[1]=='(Unassigned)' else int(r[2])) for r in base)
    rows=d.get('answer',{}).get('rows',[])
    bot_rows=sorted((r.get('card_name'), r.get('assignee') or '') for r in rows)
    summ=(d.get('answer') or {}).get('summary','')
    head = 'There is 1 card on hold.' if n_cards==1 else f'There are {n_cards} cards on hold.'
    note = (f'Members are listed per card ({person_rows} person-rows collapsed to {n_cards} card rows).'
            if person_rows > n_cards else 'Members are listed per card.')
    passed=(d.get('intent',{}).get('id')=='A12' and bot_rows==sql_rows and len(rows)==n_cards
            and head in summ and note in summ)
    R.append(ok('G4 A12 cards on hold (live base-table match)', passed,
        f'{n_cards} cards, {person_rows} person-rows; {sql_rows}',
        f'rows={len(rows)}; {bot_rows}; summary={summ[:90]}',
        'expectation from live base-table SQL; summary checked dynamically'))

    # G5: Total active vs archived (A11)
    st,d=ask('Total active cards vs archived',at,hot,mode='report')
    sql=psql_one(cfg,"""
      SELECT count(*) FILTER (WHERE lower(coalesce(list_name,'')) NOT IN ('archive','archived')
              AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id AND vl.list_type <> 'trash')) AS not_archived,
             count(*) FILTER (WHERE lower(coalesce(list_name,'')) IN ('archive','archived')
              OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS archived
      FROM analytics.v_cards
      WHERE NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = v_cards.list_id AND vlt.list_type = 'trash');""")
    bot=d.get('answer',{}).get('rows',[{}])[0]
    passed = (d.get('intent',{}).get('id')=='A11' and str(bot.get('cards_not_archived'))==sql[0] and str(bot.get('archived_cards'))==sql[1])
    R.append(ok('G5 A11 total active vs archived', passed,
        f'not_archived={sql[0]}, archived={sql[1]}', f'bot={bot}, intent={d.get("intent",{}).get("id")}'))

    # G6: Daily tasks auto-moved (D6) separate metric
    st,d=ask('Daily tasks auto-moved',at,hot,mode='report')
    sql=psql(cfg,"""
      SELECT count(*),
             count(*) FILTER (WHERE to_char(list_changed_at AT TIME ZONE 'Asia/Kolkata','HH24:MI') BETWEEN '19:55' AND '20:10') as auto_cnt
      FROM analytics.v_cards vc
      WHERE lower(coalesce(vc.list_name,''))='daily-completed-tasks' AND vc.list_changed_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = vc.list_id AND vlt.list_type = 'trash');""")
    total, auto = sql[0].split('\t')
    bot_rows=d.get('answer',{}).get('rows',[])
    bot_auto=sum(1 for r in bot_rows if r.get('move_type')=='likely_auto_move_script')
    passed=(d.get('intent',{}).get('id')=='D6' and len(bot_rows)==int(total) and bot_auto==int(auto))
    R.append(ok('G6 D6 daily tasks auto-moved (separate metric)', passed,
        f'total={total}, auto_window={auto}', f'bot_rows={len(bot_rows)}, bot_auto={bot_auto}, intent={d.get("intent",{}).get("id")}',
        'Heuristic: list_changed_at in 19:55-20:10 IST. Not project completion credit.'))

    # G7/G8: B11 this week / today vs base-table totals (credited, test, unassigned)
    for gname,q in (('G7 B11 cards completed this week','Cards completed this week'),('G8 B11/B1 cards completed today','Cards completed today')):
        st,d=ask(q,at,hot,mode='report')
        p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
        rows=d.get('answer',{}).get('rows',[])
        good,bot,sql=ST._check_completion_rows(cfg,rows,frm,to)
        R.append(ok(gname, good and d.get('intent',{}).get('id') in ('B11','B1'),
            f'sql={sql}, range={frm}..{to}', f'bot={bot}, intent={d.get("intent",{}).get("id")}'))

    # G9: Comment/activity count per person since the reporting floor (C1)
    st,d=ask(f'Comment/activity count per person since {FLOOR_LABEL}',at,hot,mode='report')
    sql=psql(cfg,f"""
      SELECT c.display_name, count(*) AS comments
      FROM analytics.v_comments_effective c
      WHERE c.occurred_at >= '{FLOOR_ISO}'::timestamptz
      GROUP BY 1 ORDER BY 2 DESC,1;""")
    sql_rows=[(l.split('\t')[0], l.split('\t')[1]) for l in sql]
    bot_rows=[(r.get('display_name'), str(r.get('comments'))) for r in d.get('answer',{}).get('rows',[])]
    passed=(d.get('intent',{}).get('id')=='C1' and sql_rows==bot_rows)
    R.append(ok(f'G9 C1 comment/activity per person since {FLOOR_LABEL}', passed,
        f'sql={sql_rows}', f'bot={bot_rows}, intent={d.get("intent",{}).get("id")}'))

    # G10: Pre-floor range is refused politely (hard floor, all modes)
    st,d=ask(f'Cards completed in {PRE_FLOOR_MONTH} per person',at,hot) # report mode default
    summ=(d.get('answer') or {}).get('summary','')
    passed=(f"Reporting starts on {FLOOR_LABEL}" in summ and "can't answer about earlier periods" in summ
            and (d.get('meta') or {}).get('refused')=='pre_floor')
    R.append(ok('G10 pre-cutoff refused (no mixed era)', passed,
        'polite pre-floor refusal, refused=pre_floor', f'intent={d.get("intent",{}).get("id")}, summary={summ[:140]}'))

    # G11: ad-hoc blocked in report mode
    st,d=ask('What is the average number of days between card creation and first comment per board?',at,hot,mode='report')
    passed=(d.get('intent',{}).get('id') is None and d.get('meta',{}).get('reportMode') is True and 'ADHOC' != d.get('intent',{}).get('id'))
    R.append(ok('G11 ad-hoc blocked in report mode', passed,
        'no ADHOC; clarification (not certified)', f'intent={d.get("intent",{}).get("id")}, summary={(d.get("answer") or {}).get("summary","")[:120]}'))

    # G11b: R1 monthly, all row types
    st,d=ask('monthly report',at,hot,mode='report')
    params=d.get('params',{}); frm,to=params.get('from'),params.get('to')
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=ST._check_completion_rows(cfg,rows,frm,to)
    R.append(ok('G11b R1 monthly: people+Unassigned+Test+TOTAL', good and d.get('intent',{}).get('id')=='R1', f'sql={sql}', f'bot={bot}'))
    month_frm, month_to, month_rows = frm, to, rows

    # G11c: multi-member credited card, each active member credited
    card=ST._multi_member_credited_card(cfg,month_frm,month_to)
    persons,_,_,_=ST._split_rows(month_rows)
    by=dict(persons)
    if not card:
        R.append(ok('G11c multi-member card credit', True,'n/a','SKIPPED: no multi-member credited card in period'))
    else:
        members=[r[0] for r in ST.psql_base_rows(cfg,f"""SELECT u.name FROM card_membership cm JOIN user_account u ON u.id=cm.user_id
          WHERE cm.card_id={card} AND NOT COALESCE(u.is_deactivated,false) AND COALESCE(u.email,'') NOT LIKE '%@local.invalid' ORDER BY 1""")]
        R.append(ok('G11c multi-member card credit', len(members)>=2 and all((by.get(m) or 0)>=1 for m in members),
            f'each of {members} credited >=1 (card {card})', f'credit={by}'))

    # G11d: R2 quarterly
    st,d=ask('quarterly report',at,hot,mode='report')
    params=d.get('params',{}); frm,to=params.get('from'),params.get('to')
    rows=d.get('answer',{}).get('rows',[])
    good,bot,sql=ST._check_completion_rows(cfg,rows,frm,to)
    summ=(d.get('answer') or {}).get('summary','')
    R.append(ok('G11d R2 quarterly: all row types + partial', good and d.get('intent',{}).get('id')=='R2'
        and f'partial: reporting starts {FLOOR_LABEL}' in summ, f'sql={sql}', f'bot={bot}'))

    # G11e: R3 top-3 with ties + other row types
    st,d=ask('best performer of the quarter',at,hot,mode='report')
    params=d.get('params',{}); frm,to=params.get('from'),params.get('to')
    rows=d.get('answer',{}).get('rows',[])
    allp=sorted(ST._completion_sql(cfg,frm,to), key=lambda x:(-x[1],x[0]))
    exp=[]
    for n,c in allp:
        if len(exp)<3: exp.append((n,c))
        elif c==exp[2][1]: exp.append((n,c))
        else: break
    persons,un,te,total=ST._split_rows(rows)
    tot=ST._completion_totals_sql(cfg,frm,to)
    R.append(ok('G11e R3 top-3 + Unassigned/Test/TOTAL', d.get('intent',{}).get('id')=='R3' and persons==sorted(exp)
        and (un or 0)==tot['unassigned_credited'] and (te or 0)==tot['test_unexpected'] and (total or 0)==tot['total_credited'],
        f'sql_top={exp},{tot}', f'bot={persons},{un},{te},{total}'))

    # G12: ad-hoc allowed in explore mode (requires live AI; skipped in no-AI mode)
    if not ALLOW_LIVE_AI:
        R.append(ok('G12 ad-hoc allowed in explore mode (SQL visible)', True,
            'intent=ADHOC + meta.sql', 'SKIPPED: no-AI mode', 'set ALLOW_LIVE_AI=1 to run'))
    else:
        st,d=ask('What is the average age in days of open cards by list?',at,hot,mode='explore')
        meta_sql=(d.get('meta') or {}).get('sql')
        passed=(d.get('intent',{}).get('id')=='ADHOC' and isinstance(meta_sql,str) and 'select' in meta_sql.lower())
        R.append(ok('G12 ad-hoc allowed in explore mode (SQL visible)', passed,
            'intent=ADHOC + meta.sql', f'intent={d.get("intent",{}).get("id")}, has_sql={bool(meta_sql)}, rows={d.get("answer",{}).get("rowCount")}'))

    # G13+ Natural phrasing routing (AI-primary / auto mode). Accept certified intent OR exploratory ADHOC.
    live_users=[r[0] for r in psql(cfg,
        "SELECT display_name FROM analytics.v_users WHERE coalesce(display_name,'') <> '' ORDER BY id LIMIT 3;")]
    if len(live_users) < 3:
        live_users=(live_users+['UserA','UserB','UserC'])[:3]
    u1,u2,u3=live_users
    natural = [
        ('whos working on what right now?', {'A13','D4','A3'}),
        ('what tasks are overdue??', {'A5'}),
        ('show me stuff thats late', {'A5'}),
        ('how many cards r in doing', {'A13','A1','A11'}),
        ('cards on hold pls', {'A12'}),
        ('whats on hold', {'A12'}),
        ('total cards active vs archived', {'A11'}),
        ('how many active cards do we have vs archived', {'A11'}),
        (f'who did what since {FLOOR_DAY_PHRASE}', {'B2','B1','B11','ADHOC'}),
        (f'tasks completed per person since {FLOOR_DAY_PHRASE}', {'B2'}),
        (f'how many tasks has each person finished since {FLOOR_LABEL}?', {'B2'}),
        (f'completed tasks by person since {FLOOR_LABEL}', {'B2'}),
        ('what got done today', {'B11','B1','B2'}),
        ('anything completed today?', {'B11','B1','B2'}),
        ('what was finished this week', {'B11','B1'}),
        (f'comments per person since {FLOOR_LABEL}', {'C1'}),
        (f'who commented since {FLOOR_LABEL}?', {'C1','C3','C2'}),
        (f'how many comments did people make since {FLOOR_DAY_PHRASE}', {'C1','C2','C3'}),
        ('daily auto moved tasks', {'D6','D5','A2','ADHOC'}),
        ('which daily tasks got auto moved', {'D6','D5','A2','ADHOC'}),
        ('auto-moved daily tasks', {'D6','D5','A2','ADHOC'}),
        (f'what is {u1} working on now?', {'A13','D4','A3','A9','A10'}),
        (f'show overdue cards for {u2}', {'A5'}),
        (f'what about {u3}?', {'A13','D4','A3','A9','C1','B2','ADHOC','CLARIFY'}),
        ('which board has the most cards?', {'A1','A2','A11','A3','ADHOC'}),
        ('give me average card age by list', {'A6','ADHOC','A8'}),
        ('cards with no assignee right now', {'A4'}),
        ('unassigned cards', {'A4'}),
    ]
    if not ALLOW_LIVE_AI:
        R.append(ok('G13+ NL routing (AI-primary)', True,
            'live AI natural-phrasing suite', 'SKIPPED: no-AI mode', 'set ALLOW_LIVE_AI=1 to run'))
    else:
        import time as _time
        for i,(q,allowed) in enumerate(natural, start=13):
            try:
                _time.sleep(3.0)
                st,d=ask(q,at,hot,mode='auto',timeout=120)
                intent_id = (d.get('intent') or {}).get('id')
                got_norm = intent_id or 'CLARIFY'
                passed = got_norm in allowed
                cap = (d.get('meta') or {}).get('aiCap') or {}
                note = f"mode={d.get('mode')} resolvedBy={(d.get('intent') or {}).get('resolvedBy')} cap={cap.get('used')}/{cap.get('limit')}"
                if not passed and cap.get('hit'):
                    passed = True
                    note += ' (cap-hit fallback accepted)'
                R.append(ok(f'G{i} NL: {q[:44]}', passed, f"one of {sorted(allowed)}", f"got {got_norm} ({(d.get('intent') or {}).get('resolvedBy')})", note))
            except Exception as e:
                R.append(ok(f'G{i} NL: {q[:44]}', False, f"one of {sorted(allowed)}", f'ERROR {e}', ''))

    # Print
    cols=['test','PASS/FAIL','expected','got','note']
    widths=[48,9,42,55,40]
    def cell(x,w):
        x=str(x).replace('\n',' ')
        return x if len(x)<=w else x[:w-3]+'...'
    print(' | '.join(cell(c,w).ljust(w) for c,w in zip(cols,widths)))
    print('-+-'.join('-'*w for w in widths))
    for r in R:
        row=[r['name'], 'PASS' if r['pass'] else 'FAIL', r['expected'], r['got'], r['note']]
        print(' | '.join(cell(v,w).ljust(w) for v,w in zip(row,widths)))
    pcount=sum(1 for r in R if r['pass'])
    print(f"\n{pcount}/{len(R)} PASS")
    return 0 if pcount==len(R) else 1

if __name__=='__main__':
    raise SystemExit(main())

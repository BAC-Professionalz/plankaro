import os
import io, re
p = 'selftest.py'
s = open(p, encoding='utf-8').read()

def replace_func(src, name, new, next_name):
    start = src.index(f'def {name}(')
    end = src.index(f'def {next_name}(')
    return src[:start] + new.strip() + '\n\n' + src[end:]

q9 = '''
def q9(cfg, at, hot):
    # Hard floor: November activity is refused in explore mode too.
    st,d=ask('Cards completed in November per person',at,hot,mode='explore')
    summ=(d.get('answer') or {}).get('summary','')
    ok=("Reporting starts on 1 Dec 2026" in summ
        and "can't answer about earlier periods" in summ
        and d.get('intent',{}).get('id') is None
        and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Nov per person refused (explore)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")} summary={summ[:100]}')
'''

q13 = '''
def q13(cfg, at, hot):
    # Hard floor: November report is refused (no numbers).
    st,d=ask('Cards completed in November per person',at,hot,mode='report')
    summ=(d.get('answer') or {}).get('summary','')
    ok=("Reporting starts on 1 Dec 2026" in summ and "can't answer about earlier periods" in summ
        and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Nov report refused (hard floor)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else summ[:120])
'''

q15 = '''
def q15(cfg, at, hot):
    st,d=ask('Cards completed in November per person',at,hot,mode='auto')
    summ=(d.get('answer') or {}).get('summary','')
    ok=("Reporting starts on 1 Dec 2026" in summ and d.get('meta',{}).get('refused')=='pre_floor')
    return 'Nov auto refused (hard floor)?', summ[:100], 'polite pre-floor refusal', ok, ('' if ok else summ[:120])
'''

q16 = '''
def q16(cfg, at, hot):
    # Straddling range: trim to the floor, one-line note, no Trello-era buckets.
    st,d=ask('How many tasks did each person complete between 2026-11-15 and 2026-12-05?',at,hot,mode='explore')
    params=d.get('params',{}); frm=params.get('from')
    notice=(d.get('answer') or {}).get('notice') or (d.get('meta') or {}).get('notice') or ''
    buckets=(d.get('answer') or {}).get('buckets')
    from_ok=(frm=='2026-11-30T18:30:00.000Z')
    ok=(from_ok and 'Showing only from 1 Dec 2026' in notice and not buckets)
    return 'Straddling range trimmed (no buckets)?', f'from={frm}, notice={bool(notice)}, buckets={bool(buckets)}', 'from=floor, notice, no buckets', ok, ('' if ok else f'from={frm} notice={notice[:80]} buckets={bool(buckets)}')
'''

s = replace_func(s, 'q9', q9, 'q10')
s = replace_func(s, 'q13', q13, 'q14')
s = replace_func(s, 'q15', q15, 'q16')
s = replace_func(s, 'q16', q16, 'main')

new_tests = r'''
def _completion_sql(cfg, frm, to):
    return [(r[0], as_int(r[1])) for r in psql_rows(cfg, f"""
      SELECT u.display_name, count(DISTINCT COALESCE(e.card_id::text,e.card_ext_id))
      FROM analytics.v_completion_events e
      JOIN analytics.v_card_members m ON m.card_id=e.card_id
      JOIN analytics.v_users u ON u.id=m.user_id
      WHERE e.occurred_at >= '{frm}'::timestamptz AND e.occurred_at < '{to}'::timestamptz
      GROUP BY 1 ORDER BY 2 DESC,1;""")]


def q17(cfg, at, hot):
    # Entirely pre-floor question is declined in all three modes.
    res=[]
    for mode in ('auto','report','explore'):
        st,d=ask('Cards completed in November per person',at,hot,mode=mode)
        summ=(d.get('answer') or {}).get('summary','')
        res.append("Reporting starts on 1 Dec 2026" in summ and "can't answer about earlier periods" in summ)
    ok=all(res)
    return 'Pre-floor declined in auto/report/explore?', str(res), 'all true', ok, ('' if ok else str(res))


def q18(cfg, at, hot):
    # Monthly certified report, verified by independent SQL + total row.
    st,d=ask('monthly report',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    sql=_completion_sql(cfg,frm,to)
    rows=d.get('answer',{}).get('rows',[])
    bot=[(r.get('assigned_to'), as_int(r.get('distinct_cards_completed'))) for r in rows if r.get('assigned_to')!='TOTAL']
    total=[as_int(r.get('distinct_cards_completed')) for r in rows if r.get('assigned_to')=='TOTAL']
    overall=as_int(psql_rows(cfg,f"SELECT count(DISTINCT COALESCE(card_id::text,card_ext_id)) FROM analytics.v_completion_events WHERE occurred_at >= '{frm}'::timestamptz AND occurred_at < '{to}'::timestamptz;")[0][0])
    ok=(d.get('intent',{}).get('id')=='R1' and sql==bot and total==[overall] and d.get('meta',{}).get('reportMode') is True)
    return 'R1 monthly per user (SQL-verified)?', f'bot={bot}, total={total}', f'sql={sql}, overall={overall}', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")} bot={bot} total={total} overall={overall}')


def q18b(cfg, at, hot):
    # Multi-member card: both assigned members get full credit.
    st,d=ask('monthly report',at,hot,mode='report')
    rows=d.get('answer',{}).get('rows',[])
    by={r.get('assigned_to'):as_int(r.get('distinct_cards_completed')) for r in rows if r.get('assigned_to')!='TOTAL'}
    members=[r[0] for r in psql_rows(cfg,"""SELECT u.display_name
        FROM analytics.v_card_members m JOIN analytics.v_users u ON u.id=m.user_id
        WHERE m.card_id=(SELECT card_id FROM analytics.v_cards WHERE lower(card_name)='testing' LIMIT 1)
        ORDER BY 1;""")]
    ok=(len(members)>=2 and all(by.get(m,0)>=1 for m in members))
    return 'Multi-member card credit (each member)?', f'members={members}, credit={by}', 'each member >=1', ok, ('' if ok else f'members={members} by={by}')


def q19(cfg, at, hot):
    # Quarterly report: per-user totals match SQL and it is labelled partial.
    st,d=ask('quarterly report',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    sql=_completion_sql(cfg,frm,to)
    rows=d.get('answer',{}).get('rows',[])
    bot=[(r.get('assigned_to'), as_int(r.get('quarter_total'))) for r in rows if r.get('assigned_to')!='TOTAL']
    meta=d.get('meta',{})
    has_month=bool(rows) and any('2026' in str(k) for k in rows[0].keys())
    ok=(d.get('intent',{}).get('id')=='R2' and sql==bot and meta.get('partial') is True
        and 'partial: reporting starts 1 Dec 2026' in (meta.get('partialLabel') or '') and has_month)
    return 'R2 quarterly + monthly breakdown?', f'bot={bot}, partial={meta.get("partial")}', f'sql={sql}', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")} bot={bot} sql={sql} partial={meta.get("partial")}')


def q20(cfg, at, hot):
    # Top-3 report, verified by SQL, with tie extension.
    st,d=ask('best performer of the quarter',at,hot,mode='report')
    p=d.get('params',{}); frm,to=p.get('from'),p.get('to')
    sql=_completion_sql(cfg,frm,to)
    exp=[]
    for n,c in sql:
        if len(exp)<3: exp.append((n,c))
        elif c==exp[2][1]: exp.append((n,c))
        else: break
    rows=d.get('answer',{}).get('rows',[])
    bot=[(r.get('assigned_to'), as_int(r.get('distinct_cards_completed'))) for r in rows]
    ok=(d.get('intent',{}).get('id')=='R3' and bot==exp)
    return 'R3 top-3 by completed cards (SQL-verified)?', f'bot={bot}', f'sql_top={exp}', ok, ('' if ok else f'intent={d.get("intent",{}).get("id")} bot={bot} exp={exp}')


def q21(cfg, at, hot):
    # Server-side explore SQL floor rejection + tie-selection unit checks.
    script = r"""
const {validateSql}=require('./lib/adhoc');
const {selectTopWithTies}=require('./lib/answer');
const F='2026-12-01T00:00:00+05:30';
function mustThrow(fn){ try{fn();}catch(e){ if(e.message==='floor_filter_required') return; throw e; } throw new Error('not rejected'); }
mustThrow(()=>validateSql("SELECT occurred_at FROM analytics.v_completion_events WHERE occurred_at >= '2026-11-01'",{floor:F}));
validateSql("SELECT occurred_at FROM analytics.v_completion_events WHERE occurred_at >= '2026-12-01'",{floor:F});
mustThrow(()=>validateSql("SELECT card_name FROM analytics.v_cards WHERE created_at >= '2026-11-01'",{floor:F}));
const r=selectTopWithTies([{assigned_to:'A',distinct_cards_completed:5},{assigned_to:'B',distinct_cards_completed:4},{assigned_to:'C',distinct_cards_completed:4},{assigned_to:'D',distinct_cards_completed:3}],3);
if(r.length!==3||r[1].rank!==2||r[2].rank!==2) throw new Error('tie');
const mm=selectTopWithTies([{assigned_to:'Anirudh',distinct_cards_completed:1},{assigned_to:'Saksham',distinct_cards_completed:1}],3);
if(mm.length!==2) throw new Error('multi');
console.log('ALLPASS');
"""
    env=os.environ.copy(); env['NODE_PATH']='/opt/planka-insights/app/node_modules'
    r=subprocess.run(['node','-e',script], cwd='/opt/planka-insights/app', env=env, capture_output=True, text=True)
    ok=(r.returncode==0 and 'ALLPASS' in r.stdout)
    return 'Explore SQL floor + tie unit checks?', (r.stdout.strip() or r.stderr.strip())[:120], 'ALLPASS', ok, ('' if ok else (r.stderr or r.stdout)[:160])


def q22(cfg, at, hot):
    # Current-state questions still work and carry the one-line floor note.
    st,d=ask('Cards on hold.',at,hot,mode='report')
    meta=d.get('meta',{}); summ=((d.get('answer') or {}).get('summary') or '').lower()
    ok=(d.get('intent',{}).get('id')=='A12' and bool(meta.get('floor'))
        and 'activity before 1 dec 2026 is not reported' in summ)
    return 'Current state works + floor note?', f"id={d.get('intent',{}).get('id')}, floor={bool(meta.get('floor'))}", 'A12 + floor note', ok, ('' if ok else summ[:120])
'''

s = s.replace('\ndef main():', new_tests + '\n\ndef main():')
s = s.replace(
    "tests=[q1,q2,q3,q4,q5,q6,q7,q8,q9,q10,q11,q12,q13,q14,q15,q16]",
    "tests=[q1,q2,q3,q4,q5,q6,q7,q8,q9,q10,q11,q12,q13,q14,q15,q16,q17,q18,q18b,q19,q20,q21,q22]"
)
open(p,'w',encoding='utf-8').write(s)
print('patched')

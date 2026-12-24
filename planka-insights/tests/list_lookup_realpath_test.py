import json, subprocess, sys, os, re
sys.path.insert(0, os.path.dirname(__file__))
from harness import get_admin_session, ask

def psql_rows(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError(r.stderr.strip())
    out=[]
    for line in r.stdout.splitlines():
        if not line.strip(): continue
        out.append(line.split('\t'))
    return out

# real lists at run time (exclude trash). Include user-facing Archive list.
lists = psql_rows("""
SELECT l.list_name
  FROM analytics.v_lists l
 WHERE lower(coalesce(l.list_type,'')) <> 'trash'
 ORDER BY l.list_name;
""")
list_names=[r[0] for r in lists if r]
# ensure Archive is present (user-facing)
if not any(x.strip().lower()=='archive' for x in list_names):
    list_names.append('Archive')

at,hot=get_admin_session()
passed=0; total=0; failures=[]

def sql_cards_for(list_name):
    rows=psql_rows(f"""
SELECT c.id::text
  FROM card c
  JOIN list l ON l.id=c.list_id
 WHERE lower(trim(l.name)) = lower(trim('{list_name.replace("'","''")}'))
   AND lower(trim(coalesce(l.name,''))) NOT IN ('archive','archived')
 ORDER BY c.id::text;
""")
    # match handler: exclude closed? handler uses NOT vc.is_closed and excludes trash via v_lists
    # use base tables equivalently: card not closed via card.closed? need to be careful.
    return [r[0] for r in rows if r]

# Use base-table SQL equivalent to handler.
def sql_cards_for_base(list_name):
    is_arch = list_name.strip().lower() in ('archive','archived')
    closed_clause = "" if is_arch else "AND c.is_closed = false"
    rows=psql_rows(f"""
SELECT c.id::text
  FROM card c
  JOIN list l ON l.id=c.list_id
 WHERE lower(trim(l.name)) = lower(trim('{list_name.replace("'","''")}'))
   {closed_clause}
 ORDER BY c.id::text;
""")
    return sorted(set(r[0] for r in rows if r))

phrasings = [
    lambda ln: f'name of all cards in {ln}',
    lambda ln: f'list all the cards in {ln}',
    lambda ln: f'how many tasks are in {ln} list',
]

# explicit required phrasings
explicit = [
    ('can you list all the crads in tasks daily list', 'tasks daily'),
    ('how many tasks are in doing list', 'Doing'),
]

print('LIST\tPHRASING\tSQL_COUNT\tBOT_COUNT\tSET_MATCH\tPASS\tCERTIFIED')

def is_archive_name(ln):
    return ln.strip().lower() in ('archive','archived')

for list_name in list_names:
    sql_ids = sql_cards_for_base(list_name)
    sql_set = set(sql_ids)
    for pfn in phrasings:
        q=pfn(list_name)
        total += 1
        try:
            d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
        except Exception as e:
            failures.append(('ERR', list_name, q, str(e)[:120]))
            print(f'{list_name}\t{q[:55]}\t{len(sql_set)}\tERR\tno\tno\t-')
            continue
        ans=d.get('answer') or {}; intent=(d.get('intent') or {})
        meta=d.get('meta') or {}
        rows=ans.get('rows') or []
        bot_ids = set(str(r.get('card_id')) for r in rows if isinstance(r,dict) and r.get('card_id'))
        bot_count = len(bot_ids) if bot_ids else (0 if (ans.get('rowCount')==0 or '0 cards in' in (ans.get('summary') or '')) else len(rows))
        # Archive may be capped to 50 shown of N
        if is_archive_name(list_name) and len(sql_set) > 50:
            shown_set = set(list(sql_ids)[:50]) if False else None
            # shown rows must be subset of SQL set and count must match min(50, N) or bot reports showing
            set_match = bot_ids.issubset(sql_set) and len(bot_ids) == min(50, len(sql_set))
            # also require summary mentions showing and total N
            summary = ans.get('summary') or ''
            cap_ok = (str(len(bot_ids)) in summary and str(len(sql_set)) in summary and ('showing' in summary.lower()))
            set_match = set_match and cap_ok
        else:
            set_match = (bot_ids == sql_set)
        # label must be certified/official for L1
        answer_label = (meta.get('answerLabel') or meta.get('answerKind') or '')
        certified = (meta.get('answerKind') == 'official' or 'Official' in str(answer_label) or meta.get('certified') is True)
        ok = (intent.get('id') == 'L1') and set_match and certified
        if ok: passed += 1
        else: failures.append(('MISMATCH', list_name, q, f"intent={intent.get('id')} sql={len(sql_set)} bot={len(bot_ids)} set_match={set_match} certified={certified} label={answer_label} summary={(ans.get('summary') or '')[:140]}"))
        print(f'{list_name}\t{q[:55]}\t{len(sql_set)}\t{len(bot_ids)}\t{set_match}\t{"yes" if ok else "no"}\tcertified={certified}')

# explicit
for q, list_name in explicit:
    sql_ids = sql_cards_for_base(list_name)
    sql_set = set(sql_ids)
    total += 1
    try:
        d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
    except Exception as e:
        failures.append(('ERR', list_name, q, str(e)[:120]))
        print(f'{list_name}\t{q[:55]}\t{len(sql_set)}\tERR\tno\tno\t-')
        continue
    ans=d.get('answer') or {}; intent=(d.get('intent') or {})
    meta=d.get('meta') or {}
    rows=ans.get('rows') or []
    bot_ids = set(str(r.get('card_id')) for r in rows if isinstance(r,dict) and r.get('card_id'))
    set_match = (bot_ids == sql_set)
    answer_label = (meta.get('answerLabel') or meta.get('answerKind') or '')
    certified = (meta.get('answerKind') == 'official' or 'Official' in str(answer_label) or meta.get('certified') is True)
    ok = (intent.get('id') == 'L1') and set_match and certified
    if ok: passed += 1
    else: failures.append(('MISMATCH', list_name, q, f"intent={intent.get('id')} sql={len(sql_set)} bot={len(bot_ids)} set_match={set_match} certified={certified} label={answer_label} summary={(ans.get('summary') or '')[:140]}"))
    print(f'{list_name}\t{q[:55]}\t{len(sql_set)}\t{len(bot_ids)}\t{set_match}\t{"yes" if ok else "no"}\tcertified={certified}')

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)}')
for f in failures[:20]:
    print('FAIL', f)
sys.exit(0 if not failures else 1)

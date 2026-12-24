import json, subprocess, sys, os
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

at,hot=get_admin_session()

# base-table SQL at run time (owner definition): not closed, due date in past, not due-completed, not in Done/Daily-completed-tasks/Archive, not trash
sql = psql_rows("""
SELECT c.id::text, c.name, l.name AS list_name,
       to_char((c.due_date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS due_ist,
       (CURRENT_DATE - ((c.due_date AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date)::int AS days_overdue
FROM card c
JOIN list l ON l.id=c.list_id
WHERE c.is_closed = false
  AND c.due_date IS NOT NULL
  AND c.due_date < now()
  AND COALESCE(c.is_due_completed,false) = false
  AND lower(coalesce(l.type,'')) <> 'trash'
  AND lower(trim(l.name)) NOT IN ('done','daily-completed-tasks','archive','archived')
ORDER BY c.due_date ASC, c.name ASC;
""")
sql_ids = [r[0] for r in sql]
sql_set = set(sql_ids)

questions = [
    'overdue crads',
    'show overdue cards',
    'wat tasks r overdue',
]

failures=[]; passed=0; total=0
print('SQL_OVERDUE_IDS=' + json.dumps(sql_ids))
for row in sql:
    print('SQL_ROW=' + '\t'.join(row))

for q in questions:
    total += 1
    try:
        d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
    except Exception as e:
        failures.append(('ERR', q, str(e)[:200]))
        print('ERR', q, e)
        continue
    ans=d.get('answer') or {}; intent=d.get('intent') or {}; meta=d.get('meta') or {}
    rows=ans.get('rows') or []
    bot_ids = [str(r.get('card_id') or '') for r in rows if r.get('card_id')]
    bot_set = set(bot_ids)
    # also accept if bot returned rows without card_id? no, we added card_id
    set_match = (bot_set == sql_set)
    order_match = (bot_ids == sql_ids)
    certified = (meta.get('answerKind') == 'official' or 'Official' in str(meta.get('answerLabel') or '') or meta.get('certified') is True)
    ok = intent.get('id') == 'A5' and set_match and certified
    if ok: passed += 1
    else: failures.append(('MISMATCH', q, f"intent={intent.get('id')} sql_n={len(sql_ids)} bot_n={len(bot_ids)} set_match={set_match} certified={certified} summary={(ans.get('summary') or '')[:160]} bot_ids={bot_ids}"))
    print(f'Q={q}\tintent={intent.get("id")}\tsql_n={len(sql_ids)}\tbot_n={len(bot_ids)}\tset_match={set_match}\torder_match={order_match}\tcertified={certified}\t{"PASS" if ok else "FAIL"}')

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)}')
for f in failures:
    print('FAIL:', f)
sys.exit(0 if not failures else 1)

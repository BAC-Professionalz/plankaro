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

cases = [
    ('which tasks look risky or stuck?', 7),
    ('cards stuck for more than 14 days', 14),
    ('cards stuck for more than 3 days', 3),
]

failures=[]; passed=0; total=0
for q, n in cases:
    total += 1
    sql = psql_rows(f"""
SELECT c.id::text,
       GREATEST(0, floor(EXTRACT(epoch FROM now() - c.list_changed_at::timestamp with time zone) / 86400::numeric))::int AS days_in_list
FROM card c
JOIN list l ON l.id=c.list_id
WHERE c.is_closed = false
  AND lower(coalesce(l.type,'')) <> 'trash'
  AND lower(trim(coalesce(l.name,''))) IN ('to do','doing','on hold tasks','tasks daily')
  AND c.list_changed_at IS NOT NULL
  AND GREATEST(0, floor(EXTRACT(epoch FROM now() - c.list_changed_at::timestamp with time zone) / 86400::numeric))::int >= {n}
ORDER BY GREATEST(0, floor(EXTRACT(epoch FROM now() - c.list_changed_at::timestamp with time zone) / 86400::numeric))::int DESC, c.name ASC;
""")
    sql_ids = [r[0] for r in sql]
    sql_days = {r[0]: int(r[1]) for r in sql}
    try:
        d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
    except Exception as e:
        failures.append(('ERR', q, str(e)[:200]))
        print('ERR', q, e)
        continue
    ans=d.get('answer') or {}; intent=d.get('intent') or {}; meta=d.get('meta') or {}
    rows=ans.get('rows') or []
    bot_ids = [str(r.get('card_id') or '') for r in rows if r.get('card_id')]
    bot_days = {str(r.get('card_id')): int(r.get('days_in_list')) for r in rows if r.get('card_id') is not None and str(r.get('card_id')) != ''}
    ids_match = set(bot_ids) == set(sql_ids)
    days_match = all(bot_days.get(k) == sql_days.get(k) for k in sql_ids)
    intent_ok = intent.get('id') == 'A6'
    summary = (ans.get('summary') or '')
    threshold_ok = (f"{n}+" in summary) or (f"{n} +" in summary)
    ok = intent_ok and ids_match and days_match and threshold_ok
    if ok: passed += 1
    else: failures.append(('MISMATCH', q, f"n={n} intent={intent.get('id')} sql_n={len(sql_ids)} bot_n={len(bot_ids)} ids_match={ids_match} days_match={days_match} threshold_ok={threshold_ok} summary={summary[:180]}"))
    print(f"Q={q}\tn={n}\tintent={intent.get('id')}\tsql_n={len(sql_ids)}\tbot_n={len(bot_ids)}\tids_match={ids_match}\tdays_match={days_match}\tthreshold_ok={threshold_ok}\t{'PASS' if ok else 'FAIL'}")
    if not ok:
        missing = set(sql_ids) - set(bot_ids)
        extra = set(bot_ids) - set(sql_ids)
        if missing: print('  missing_ids=', sorted(list(missing))[:5])
        if extra: print('  extra_ids=', sorted(list(extra))[:5])

print(f"PASSED={passed} TOTAL={total} FAILED={len(failures)}")
for f in failures:
    print('FAIL:', f)
sys.exit(0 if not failures else 1)

#!/usr/bin/env python3
import json, os, subprocess, sys
from harness import get_admin_session, ask as _ask, psql as _psql, BASE

def psql(sql):
    return _psql(sql)

def ask(q,at,hot):
    return _ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False, base=BASE)

def ist_created(name):
    # Independent SQL using same naive-UTC -> IST rule as helper.
    rows = psql(f"""SELECT to_char((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI')
FROM card WHERE name='{name.replace("'","''")}' LIMIT 1;""")
    return rows[0][0] if rows else None

at,hot=get_admin_session()
results=[]

cases = [
    ('Tell me about task done', 'task done', 'T1'),
    ('Tell me about task done-testing', 'task done-testing', 'T1'),
    ('Tell me about testing', 'testing', 'T1'),
    ('Tell me about New PBX testing', 'New PBX testing', 'T1'),
]
for q, expected_name, expected_intent in cases:
    d=ask(q,at,hot)
    intent=(d.get('intent') or {}).get('id')
    rows=(d.get('answer') or {}).get('rows') or []
    cards=[r for r in rows if r.get('section') in ('CARD','BASICS')]
    gold=ist_created(expected_name)
    card = cards[0] if cards else None
    got = (card or {}).get('created_ist')
    name = (card or {}).get('name')
    # Must fail if missing
    ok = intent==expected_intent and card is not None and bool(got) and got==gold and name==expected_name
    results.append((f'realpath: {q}', ok, f"intent={intent} name={name!r} created_ist={got!r} gold={gold!r} rows={len(rows)}"))

# Ambiguous case: "Tell me about testing" used to be expected ambiguous; withdrawn. Now exact wins.
# "details of User onboarding" remains ambiguous clarification listing candidates.
d=ask('details of User onboarding',at,hot)
rows=(d.get('answer') or {}).get('rows') or []
summary=((d.get('answer') or {}).get('summary') or '')
cards=[r for r in rows if r.get('section') in ('CARD','BASICS')]
sql=psql("SELECT count(*) FROM card WHERE name ILIKE '%User onboarding%';")
ok = (d.get('intent') or {}).get('id')=='T1' and len(cards)==0 and 'Which one' in summary and len(rows)==int(sql[0][0])
results.append(('realpath: ambiguous User onboarding asks which', ok, f"cards={len(cards)} rows={len(rows)} sql={sql[0][0]} summary={summary[:90]}"))

# Regression: completion report still works
d=ask('tasks done this week',at,hot)
intent=(d.get('intent') or {}).get('id')
ok = intent in ('B1','B11','B2')
results.append(('realpath: tasks done this week -> completion report', ok, f"intent={intent}"))

passed=sum(1 for _,ok,_ in results if ok)
for name,ok,detail in results:
    print(('PASS' if ok else 'FAIL') + '\t' + name + '\t' + detail)
print(f"{passed}/{len(results)} PASS")
sys.exit(0 if passed==len(results) else 1)

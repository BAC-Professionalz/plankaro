#!/usr/bin/env python3
import json, os, subprocess, urllib.request
from harness import get_admin_session, ask as _ask, psql as _psql, BASE

def psql(sql):
    return _psql(sql)

def ask(q,at,hot):
    return _ask(q, at=at, hot=hot, mode='report', allow_live_ai=False, base=BASE)

at,hot=get_admin_session()
results=[]

# 1 no comments (pick at runtime; avoids brittle hardcoded card that may gain comments)
# OLD (brittle): hardcoded name='pbx server updation' and asserted 0 comments.
# Reason: real data changed (pbx server updation now has 1 comment), so hardcoded expectation broke.
# New: select any card with zero effective comments via independent SQL.
sql0=psql("SELECT c.name FROM card c WHERE NOT EXISTS (SELECT 1 FROM analytics.v_comments_effective ce WHERE ce.card_id=c.id) ORDER BY c.updated_at DESC NULLS LAST LIMIT 1;")
if not sql0:
    results.append(('no-comments card', True, 'SKIP: no card with zero comments found by SQL'))
else:
    name=sql0[0][0]
    d=ask(f'tell me about {name}',at,hot)
    rows=(d.get('answer') or {}).get('rows',[])
    comments=[r for r in rows if r.get('section')=='COMMENT']
    safe_name = name.replace("'", "''")
    sql=psql(f"SELECT count(*) FROM analytics.v_comments_effective WHERE card_id=(SELECT id FROM card WHERE name='{safe_name}' LIMIT 1);")
    ok = d.get('intent',{}).get('id')=='T1' and len(comments)==int(sql[0][0]) and len(comments)==0
    results.append(('no-comments card', ok, f'name={name!r} comments={len(comments)} sql={sql[0][0]}'))

# 2 ambiguous name
d=ask('details of User onboarding',at,hot)
sql=psql("SELECT count(*) FROM card WHERE name ILIKE '%User onboarding%';")
ok = d.get('intent',{}).get('id')=='T1' and 'Which one' in ((d.get('answer') or {}).get('summary') or '') and (d.get('answer') or {}).get('rowCount',0)==int(sql[0][0])
results.append(('ambiguous name asks which', ok, f"rowCount={(d.get('answer') or {}).get('rowCount')} sql={sql[0][0]} summary={((d.get('answer') or {}).get('summary') or '')[:90]}"))

# 3 typo
# Old expectation (old format): summary contained "No card found" or rowCount==0.
# New expectation (owner-specified not-found format, 2026-12-10): summary contains
# "I couldn't find a card with that name" and the typo must NOT resolve to wrong card.
# Independent SQL/reason: normalised("pbx server updaton") != normalised("pbx server")
# and ILIKE '%pbx server updaton%' does not match "pbx server"; only filler trailing
# words may be dropped (updaton is not filler), so not-found is correct.
d=ask('history of pbx server updaton',at,hot)
ans = d.get('answer') or {}
summary = ans.get('summary') or ''
rows = ans.get('rows') or []
wrong = any((r.get('section') in ('CARD','BASICS')) and str(r.get('name','')).strip().lower()=='pbx server' for r in rows)
ok = d.get('intent',{}).get('id')=='T1' and ("couldn't find a card with that name" in summary.lower()) and (not wrong)
results.append(('typo graceful not-found', ok, f"summary={summary[:120]} wrong_resolved={wrong} rowCount={ans.get('rowCount')}"))

# 4 trello-era member card
name2='Fixed alerts on apps-server and candela-sdc'
d=ask(f"what's the status of {name2}",at,hot)
rows=(d.get('answer') or {}).get('rows',[])
mem=[r for r in rows if r.get('section')=='MEMBER']
sqlm=psql(f"""SELECT count(DISTINCT tm.trello_name) FROM analytics.trello_card tc
JOIN analytics.v_trello_card_members tm ON tm.ext_card_id=tc.ext_id
WHERE tc.planka_card_id=(SELECT id FROM card WHERE name='{name2}' LIMIT 1);""")
ok = d.get('intent',{}).get('id')=='T1' and len(mem)==int(sqlm[0][0]) and any('trello-era' in str(r.get('marker','')).lower() for r in mem)
results.append(('trello-era member card', ok, f"members={len(mem)} sql={sqlm[0][0]} marker={mem[0].get('marker') if mem else None}"))

# 5 route phrases
for q in ['tell me about Gemini CI-CD upgarde','details of Gemini CI-CD upgarde','comments on Gemini CI-CD upgarde','history of Gemini CI-CD upgarde',"what's the status of Gemini CI-CD upgarde"]:
    d=ask(q,at,hot)
    ok = d.get('intent',{}).get('id')=='T1'
    results.append((f'route: {q[:35]}', ok, f"intent={d.get('intent',{}).get('id')}"))

# 6 comment-phrasing regression (panel default auto mode, AI off) — counts vs independent SQL
# "AI Dev agent" has 5 comments in analytics.v_comments_effective (independent SQL).
name3='AI Dev agent'
sql3=psql(f"SELECT count(*) FROM analytics.v_comments_effective WHERE card_id=(SELECT id FROM card WHERE lower(name)=lower('{name3}') LIMIT 1);")
expected_comments=int(sql3[0][0])
comment_phrases=[
    f'Comments on {name3}',
    f'comments on the {name3} ticket',
    f'what did people say on {name3}',
    f'show comments for {name3}',
    f'comments on {name3} card',
]
for q in comment_phrases:
    d=_ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False, base=BASE)
    rows=(d.get('answer') or {}).get('rows',[])
    comments=[r for r in rows if r.get('section')=='COMMENT']
    ok = d.get('intent',{}).get('id')=='T1' and len(comments)==expected_comments
    results.append((f'comment-phrase(auto): {q[:45]}', ok, f"intent={d.get('intent',{}).get('id')} comments={len(comments)} sql={expected_comments}"))

passed=sum(1 for _,ok,_ in results if ok)
for name,ok,note in results:
    print(('PASS' if ok else 'FAIL')+'\t'+name+'\t'+note)
print(f"\n{passed}/{len(results)} PASS")

#!/usr/bin/env python3
import json,subprocess,urllib.request
BASE='http://192.168.2.86:8090'
r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-tA','-F','\t','-c',
    "SELECT s.access_token,s.http_only_token FROM session s JOIN user_account u ON u.id=s.user_id WHERE s.deleted_at IS NULL AND s.access_token IS NOT NULL AND u.role='admin' ORDER BY s.id DESC LIMIT 1;"],
    capture_output=True,text=True,check=True)
at,hot=r.stdout.strip().splitlines()[0].split('\t')
H={'content-type':'application/json','authorization':f'Bearer {at}','cookie':f'httpOnlyToken={hot}','x-planka-insights-no-ai':'1'}

def ask(q):
    req=urllib.request.Request(BASE+'/insights/ask',data=json.dumps({'question':q,'mode':'auto'}).encode(),headers=H,method='POST')
    resp=urllib.request.urlopen(req,timeout=60)
    d=json.loads(resp.read().decode())
    return d

bad=[]
def ok(name, cond, detail=''):
    print(('PASS' if cond else 'FAIL')+'\t'+name+('\t'+detail if detail else ''))
    if not cond: bad.append(name)

# 1) first + latest (was returning only latest / D8)
d=ask('i meant which card was made 1st thenn whihch is latest')
ans=d.get('answer') or {}; intent=(d.get('intent') or {})
ok('first+latest intent D9', intent.get('id')=='D9', f"intent={intent.get('id')} resolvedBy={intent.get('resolvedBy')}")
ok('first+latest rows=2', ans.get('rowCount')==2, f"rows={ans.get('rowCount')}")
rows=ans.get('rows') or []
wh = [str(r.get('which','')) for r in rows]
ok('first+latest has oldest+newest', any('oldest' in x for x in wh) and any('newest' in x for x in wh), f"which={wh}")

# 2) simple latest still works
for q in ['what is the latest card made?','only the latest']:
    d=ask(q); ans=d.get('answer') or {}; intent=(d.get('intent') or {})
    ok(f'latest simple: {q}', intent.get('id')=='D8' and ans.get('rowCount')==1, f"intent={intent.get('id')} rows={ans.get('rowCount')}")

# 3) "tasks done" must NOT use checklist subtasks; should map to completion/cards count
d=ask('how much tasks are done ??')
ans=d.get('answer') or {}; intent=(d.get('intent') or {})
txt=json.dumps(d).lower()
ok('tasks-done maps to B11', intent.get('id')=='B11', f"intent={intent.get('id')}")
ok('tasks-done not v_tasks checklist count', 'v_tasks' not in txt and 'checklist' not in (ans.get('summary') or '').lower(), 'summary='+ (ans.get('summary') or '')[:120])
ok('tasks-done has count', ans.get('rowCount')==1 and ('distinct_cards_completed' in ((ans.get('rows') or [{}])[0])), f"rows={ans.get('rowCount')}")

# 4) compound "last 4 ... and what tasks are on hold" must NOT return wrong partial certified answer
d=ask('last 4 task and what tasks are on hold')
ans=d.get('answer') or {}; meta=d.get('meta') or {}; intent=(d.get('intent') or {})
# acceptable: constraint mismatch clarification OR AI SQL path (but no-AI so clarification)
mismatch = meta.get('constraintMismatch')
summary = (ans.get('summary') or '').lower()
ok('compound-last4 blocked or clarified', bool(mismatch) or 'clarif' in summary or 'auto/explore' in summary or 'not fully sure' in summary, f"intent={intent.get('id')} mismatch={mismatch} summary={(ans.get('summary') or '')[:100]}")
ok('compound-last4 not raw A12-only dump as final', not (intent.get('id')=='A12' and ans.get('rowCount')==4 and not mismatch), f"intent={intent.get('id')} rows={ans.get('rowCount')} mismatch={mismatch}")

# 5) "created today + latest only" must not return wrong global-latest-as-answer without guard
d=ask('which tasks are created today?? give me last latest one only')
ans=d.get('answer') or {}; meta=d.get('meta') or {}; intent=(d.get('intent') or {})
mismatch = meta.get('constraintMismatch')
ok('created-today+latest not wrong unguarded D8', not (intent.get('id')=='D8' and not mismatch), f"intent={intent.get('id')} mismatch={mismatch} rows={ans.get('rowCount')}")

# 6) follow-up "rank these..." should not crash; should clarify / not guess wrong
d=ask('rank these last 4 according to time')
ans=d.get('answer') or {}; intent=(d.get('intent') or {})
summary=(ans.get('summary') or '').lower()
ok('followup-rank no crash', isinstance(d, dict) and d.get('ok') is True, f"ok={d.get('ok')}")
ok('followup-rank safe response', (ans.get('rowCount') or 0) == 0 or 'not fully sure' in summary or 'clarif' in summary or 'rephrase' in summary or 'could not' in summary or bool((d.get('meta') or {}).get('constraintMismatch')), f"rows={ans.get('rowCount')} summary={(ans.get('summary') or '')[:100]}")

print(f"\n{len([1 for x in open(__file__) if False])}") # noop
print(f"RESULT: { ( 'PASS' if not bad else 'FAIL') }  ({len(bad)} failures)")
raise SystemExit(1 if bad else 0)

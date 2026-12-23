#!/usr/bin/env python3
import json, urllib.request
from harness import get_admin_session, ask as _ask, BASE

at,hot=get_admin_session()
qs=[
 'show cards with label bug',
 'cards tagged urgent',
 'which cards have label backend',
 'list tasks with tag frontend',
 'cards with labels',
]
bad=[]
for q in qs:
    try:
        d = _ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False, base=BASE)
        summ=((d.get('answer') or {}).get('summary') or '')
        # must not be an error; must be clarification or labeled AI SQL path (but no-AI so clarification ok)
        ok = d.get('ok') is True and ('error' not in summ.lower() or 'label is not a function' not in summ.lower())
        # also should not crash / no function error
        err = 'label is not a function' in json.dumps(d).lower()
        if err: ok=False
        print(('PASS' if ok else 'FAIL')+'\t'+q+'\t=> '+summ[:120])
        if not ok: bad.append(q)
    except Exception as e:
        print('FAIL\t'+q+'\t=> EXC '+str(e)[:120]); bad.append(q)
print(f"\n{len(qs)-len(bad)}/{len(qs)} PASS")
raise SystemExit(1 if bad else 0)

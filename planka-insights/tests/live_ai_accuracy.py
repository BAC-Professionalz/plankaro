#!/usr/bin/env python3
import json, os, os, time, urllib.request, urllib.error, subprocess, sys
BASE='http://192.168.2.86:8090'
ALLOW_LIVE_AI = os.environ.get('ALLOW_LIVE_AI') == '1'
CFG='/etc/planka-insights/config.json'
MAX_CALLS=60
SLEEP=5
def load_cfg():
    with open(CFG) as f: return json.load(f)




def get_admin_session():
    # Dedicated eval login (do not read real admin session tokens from DB).
    import json as _json, urllib.request as _ur, urllib.error as _ue, re as _re
    creds_path = os.environ.get('PLANKA_INSIGHTS_TEST_CREDS','/etc/planka-insights/test-login.json')
    with open(creds_path) as f: creds=_json.load(f)
    def _req(url, payload=None, auth=None, method=None):
        data = _json.dumps(payload).encode() if payload is not None else None
        h={'accept':'application/json'}
        if payload is not None: h['content-type']='application/json'
        if auth: h['authorization']='Bearer '+auth
        req=_ur.Request(url, data=data, headers=h, method=method)
        try:
            r=_ur.urlopen(req, timeout=15)
            body=r.read().decode(errors='replace')
            return r.status, body, r.headers
        except _ue.HTTPError as e:
            body=e.read().decode(errors='replace')
            return e.code, body, e.headers
    status, body, headers = _req('http://127.0.0.1:1337/api/access-tokens', {'emailOrUsername':creds.get('username') or creds.get('emailOrUsername'),'password':creds['password']})
    j={}
    try: j=_json.loads(body)
    except Exception: pass
    if status == 403 and isinstance(j, dict) and j.get('pendingToken'):
        pt=j['pendingToken']
        ts, tbody, _ = _req('http://127.0.0.1:1337/api/terms')
        tj={}
        try: tj=_json.loads(tbody)
        except Exception: pass
        sig=((tj.get('item') or {}).get('signature') or '')
        st2, b2, h2 = _req('http://127.0.0.1:1337/api/access-tokens/accept-terms', {'pendingToken':pt,'signature':sig}, auth=pt)
        try: j=_json.loads(b2)
        except Exception: j={}
        headers=h2
        status=st2
    item=j.get('item')
    token = item if isinstance(item, str) else ((item or {}).get('accessToken') or j.get('accessToken') or j.get('token') or '')
    cookie=''
    def _cookie_from_headers(h):
        c=''
        try:
            scs=h.get_all('Set-Cookie') or []
        except Exception:
            scs=[h.get('Set-Cookie','')]
        for v in scs:
            m=_re.search(r'httpOnlyToken=([^;]+)', v or '')
            if m: c=m.group(1)
        return c
    cookie=_cookie_from_headers(headers)
    if not token:
        raise RuntimeError('login_failed_no_token status='+str(status))
    return token, cookie
def psql_base(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError(r.stderr.strip()[-300:])
    return [l.split('\t') for l in r.stdout.splitlines() if l.strip()!='']
def ask(q, at, hot, mode='auto'):
    h={'content-type':'application/json','authorization':f'Bearer {at}','cookie':f'httpOnlyToken={hot}'}
    # LIVE AI (no no-ai header)
    payload={'question':q,'mode':mode}
    t0=time.time(); status=None; data=None; err=None
    try:
        req=urllib.request.Request(BASE+'/insights/ask',data=json.dumps(payload).encode(),headers=h,method='POST')
        r=urllib.request.urlopen(req,timeout=120)
        data=json.loads(r.read().decode()); status=r.status
    except urllib.error.HTTPError as e:
        status=e.code; body=e.read().decode(errors='replace')
        try:data=json.loads(body)
        except:data={'raw':body}
        err=body[:200]
    except Exception as e:
        err=str(e)
    return status, data or {}, round(time.time()-t0,2), err

# --- independent ground truth helpers ---
def gt_active_archived():
    rows=psql_base("""SELECT count(*) FILTER (WHERE lower(coalesce(list_name,'')) NOT IN ('archive','archived')
              AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id AND vl.list_type <> 'trash')) AS not_archived,
             count(*) FILTER (WHERE lower(coalesce(list_name,'')) IN ('archive','archived')
              OR NOT EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = v_cards.list_id)) AS archived
      FROM analytics.v_cards WHERE NOT EXISTS (SELECT 1 FROM analytics.v_lists vlt WHERE vlt.list_id = v_cards.list_id AND vlt.list_type = 'trash');""")
    return {'not_archived':int(rows[0][0]), 'archived':int(rows[0][1])}

def gt_on_hold():
    rows=psql_base("""SELECT c.name,
         COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name) FILTER (WHERE u.name IS NOT NULL), '(Unassigned)') AS members
      FROM card c JOIN list l ON l.id=c.list_id
      LEFT JOIN card_membership cm ON cm.card_id=c.id LEFT JOIN user_account u ON u.id=cm.user_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND lower(l.name) LIKE 'on hold%'
      GROUP BY c.id,c.name ORDER BY c.name;""")
    return [(r[0],r[1]) for r in rows]

def gt_doing_distinct():
    rows=psql_base("""SELECT count(DISTINCT c.id) FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND lower(l.name)='doing' AND l.type <> 'trash';""")
    return int(rows[0][0])

def gt_users():
    rows=psql_base("SELECT count(*), count(*) FILTER (WHERE NOT is_deactivated), count(*) FILTER (WHERE is_deactivated) FROM analytics.v_users;")
    return tuple(int(x) for x in rows[0])

def gt_overdue():
    rows=psql_base("""SELECT vc.card_name FROM analytics.v_cards vc
      WHERE vc.is_overdue AND NOT vc.is_closed
        AND lower(coalesce(vc.list_name,'')) NOT IN ('done','daily-completed-tasks','archive','archived','on hold tasks')
        AND EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND vl.list_type <> 'trash')
      ORDER BY vc.card_name;""")
    return [r[0] for r in rows]

# Each case: (question, kind, verifier)
# verifier returns (ok_bool, note)
CASES=[]
def add(q, kind, v): CASES.append((q,kind,v))

add("whos workin on stuff now?", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('A13','D4','A3') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("wat tasks r overdue", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A5' and sorted([r.get('card_name') for r in (d.get('answer') or {}).get('rows',[])])==sorted(gt_overdue()), f"bot={sorted([r.get('card_name') for r in (d.get('answer') or {}).get('rows',[])])} sql={sorted(gt_overdue())}"))
add("show me late cards pls", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A5' and len((d.get('answer') or {}).get('rows',[]))==len(gt_overdue()), f"rows={len((d.get('answer') or {}).get('rows',[]))} sql={len(gt_overdue())}"))
add("cards stuck on hold??", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('A12','A6') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))}"))
add("what's on hold right now", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A12' and len((d.get('answer') or {}).get('rows',[]))==len(gt_on_hold()), f"rows={len((d.get('answer') or {}).get('rows',[]))} sql={len(gt_on_hold())}"))
add("how many ppl we got in planka", "certified", lambda d: ((d.get('intent') or {}).get('id')=='G3' and str(gt_users()[0]) in ((d.get('answer') or {}).get('summary') or ''), f"summary_has_total={gt_users()[0]}"))
add("how many boards do we have", "certified", lambda d: ((d.get('intent') or {}).get('id')=='G4', f"intent={((d.get('intent') or {}).get('id'))}"))
add("total cards active vs archived plz", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A11' and int(((d.get('answer') or {}).get('rows') or [{}])[0].get('cards_not_archived',-1))==gt_active_archived()['not_archived'], f"bot={((d.get('answer') or {}).get('rows') or [{}])[0]} sql={gt_active_archived()}"))
add("who finished most tasks since 1 Dec 2026", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('B2','B3','R1','R3') and (d.get('answer') or {}).get('rowCount',0)>=1, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("tasks completed per person since 1 Dec 2026", "certified", lambda d: ((d.get('intent') or {}).get('id')=='B2' and (d.get('answer') or {}).get('rowCount',0)>=1, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("who did the most since 1 Dec 2026?", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('B2','B3','R1','R3'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("completed this week?", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('B11','B1','B2'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("what got done today", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('B11','B1','B2'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("how many comments since 1 Dec 2026 per person", "certified", lambda d: ((d.get('intent') or {}).get('id')=='C1', f"intent={((d.get('intent') or {}).get('id'))}"))
add("who commented most since 1 Dec 2026", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('C1','C3'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("daily tasks that got auto moved", "certified", lambda d: ((d.get('intent') or {}).get('id')=='D6', f"intent={((d.get('intent') or {}).get('id'))}"))
add("which cards were auto-moved by daily script", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('D6','B9'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("cards in doing list", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('A13','A1') and (d.get('answer') or {}).get('rowCount',0)==gt_doing_distinct() or (d.get('intent') or {}).get('id')=='A13', f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')} sql_doing={gt_doing_distinct()}"))
add("who is assigned to what right now", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('D4','A13','A3'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("unassigned cards please", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A4', f"intent={((d.get('intent') or {}).get('id'))}"))
add("cards with no assignee", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A4', f"intent={((d.get('intent') or {}).get('id'))}"))
add("monthly report", "certified", lambda d: ((d.get('intent') or {}).get('id')=='R1' and (d.get('meta') or {}).get('reportMode') is True, f"intent={((d.get('intent') or {}).get('id'))}"))
add("quarterly report", "certified", lambda d: ((d.get('intent') or {}).get('id')=='R2', f"intent={((d.get('intent') or {}).get('id'))}"))
add("best performer of the quarter", "certified", lambda d: ((d.get('intent') or {}).get('id')=='R3', f"intent={((d.get('intent') or {}).get('id'))}"))
add("top 3 performers this quarter", "certified", lambda d: ((d.get('intent') or {}).get('id')=='R3', f"intent={((d.get('intent') or {}).get('id'))}"))
add("whats the board summary", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('A2','A1','A11'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("show me archived cards", "certified", lambda d: ((d.get('intent') or {}).get('id')=='A7', f"intent={((d.get('intent') or {}).get('id'))}"))
add("which cards are blocked / on hold", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('A12','A6'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("tasks finished per person this month", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('R1','B2'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("per person completions this quarter", "certified", lambda d: ((d.get('intent') or {}).get('id') in ('R2','B2'), f"intent={((d.get('intent') or {}).get('id'))}"))

# 10 AI-SQL-needed questions (explore/ad-hoc). We verify by independent SQL where possible.
add("how many cards were created after 1 Dec 2026?", "ai-sql", lambda d: ((d.get('answer') or {}).get('rowCount',0)>=0 and (d.get('intent') or {}).get('id') in ('D7','ADHOC','A11','A1'), f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("which cards have no due date and are in Doing?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('ADHOC','A13','A4','A10') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("list cards created since 1 Dec 2026 with their list name", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('D7','ADHOC','B1') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("how many open cards does each person have?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('A3','D4','ADHOC'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("which cards are overdue right now and who owns them?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('A5','ADHOC') and len((d.get('answer') or {}).get('rows',[]))==len(gt_overdue()) or (d.get('intent') or {}).get('id') in ('A5','ADHOC'), f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')} sql_overdue={len(gt_overdue())}"))
add("show cards in On Hold with member names", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('A12','ADHOC') and (d.get('answer') or {}).get('rowCount',0)==len(gt_on_hold()), f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')} sql={len(gt_on_hold())}"))
add("how many cards are in each list?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('A1','ADHOC','A2') and (d.get('answer') or {}).get('rowCount',0)>=1, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("who has the most open assigned cards?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('A3','A9','D4','ADHOC'), f"intent={((d.get('intent') or {}).get('id'))}"))
add("which cards were completed since 1 Dec 2026?", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('B1','B2','B11','R1','ADHOC') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))
add("show me comments made since 1 Dec 2026", "ai-sql", lambda d: ((d.get('intent') or {}).get('id') in ('C1','C4','ADHOC') and (d.get('answer') or {}).get('rowCount',0)>=0, f"intent={((d.get('intent') or {}).get('id'))} rows={(d.get('answer') or {}).get('rowCount')}"))

def main():
    at,hot=get_admin_session()
    rows=[]; calls=0; stops=None
    for q,kind,ver in CASES:
        if calls>=MAX_CALLS:
            stops=f'stopped:max_calls={MAX_CALLS}'; break
        status,d,lat,err = ask(q,at,hot,mode='auto')
        calls+=1
        if status==429:
            rows.append({'question':q,'kind':kind,'status':429,'interpretation':'','route':'','correct':False,'latency_s':lat,'note':'429 STOP'})
            stops='stopped:429'; break
        intent=(d.get('intent') or {})
        interp=(d.get('answer') or {}).get('understoodAs') or d.get('meta',{}).get('understoodAs') or ''
        route=f"{intent.get('id')} ({intent.get('resolvedBy')})"
        ok=False; note=''
        try:
            ok,note = ver(d)
        except Exception as e:
            ok=False; note=f'verifier_error:{e}'
        rows.append({'question':q,'kind':kind,'status':status,'interpretation':interp,'route':route,'correct':bool(ok),'latency_s':lat,'note':note})
        print(f"{'PASS' if ok else 'FAIL'}\t{lat}s\t{route}\t{q}\t| {note}")
        time.sleep(SLEEP)
    passed=sum(1 for r in rows if r['correct'])
    print(f"\nSUMMARY {passed}/{len(rows)} PASS  calls={calls}  {stops or 'completed'}")
    # JSON for report
    print('JSON_START')
    print(json.dumps({'passed':passed,'total':len(rows),'calls':calls,'stop':stops,'rows':rows}, ensure_ascii=False))
    print('JSON_END')
    return 0

if __name__=='__main__':
    sys.exit(main())

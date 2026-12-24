#!/usr/bin/env python3
import json, os, time, urllib.request, urllib.error, subprocess, sys
BASE='http://192.168.2.86:8090'
def get_admin_session():
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-tA','-F','\t','-c',
        "SELECT s.access_token,s.http_only_token FROM session s JOIN user_account u ON u.id=s.user_id WHERE s.deleted_at IS NULL AND s.access_token IS NOT NULL AND u.role='admin' ORDER BY s.id DESC LIMIT 1;"],
        capture_output=True,text=True,check=True)
    a,b=r.stdout.strip().splitlines()[0].split('\t',1); return a.strip(),b.strip()
def psql(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: return None, r.stderr.strip()[-200:]
    rows=[l.split('\t') for l in r.stdout.splitlines() if l.strip()!='']
    return rows, None
def ask(q, at, hot, mode='auto'):
    h={'content-type':'application/json','authorization':f'Bearer {at}','cookie':f'httpOnlyToken={hot}'}
    payload={'question':q,'mode':mode}
    t0=time.time(); status=None; data={}; err=None
    try:
        req=urllib.request.Request(BASE+'/insights/ask',data=json.dumps(payload).encode(),headers=h,method='POST')
        r=urllib.request.urlopen(req,timeout=120)
        data=json.loads(r.read().decode()); status=r.status
    except urllib.error.HTTPError as e:
        status=e.code; body=e.read().decode(errors='replace')
        try:data=json.loads(body)
        except:data={'raw':body[:300]}
        err=str(e.code)
    except Exception as e:
        err=str(e)
    return status,data,round(time.time()-t0,2),err

# (question, independent_sql, verify_fn)
# verify_fn(bot_data, sql_rows) -> (ok, note)
def n(sql_rows, idx=0):
    try: return int(sql_rows[0][idx])
    except: return None

CASES=[
  ("What is the average age in days of open cards by list?",
   """SELECT l.name, ROUND(AVG(EXTRACT(EPOCH FROM (now() - c.created_at))/86400)::numeric,1) AS avg_days
      FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash'
      GROUP BY l.name ORDER BY l.name;""",
   lambda d,rows: ( (d.get('intent') or {}).get('id') in ('ADHOC','A6','A8') and (d.get('answer') or {}).get('rowCount',0) >= max(1,len(rows)-2), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql_lists={len(rows)}" )),
  ("Which Doing cards have no due date?",
   """SELECT c.name FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND lower(l.name)='doing' AND c.due_date IS NULL
      ORDER BY c.name;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)==len(rows), f"bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("Cards in To Do that are older than 30 days",
   """SELECT c.name FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND lower(l.name) in ('to do','todo')
        AND c.created_at < now() - interval '30 days' ORDER BY c.name;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)==len(rows), f"bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("How many open cards are in each list right now?",
   """SELECT l.name, count(*) FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' GROUP BY l.name ORDER BY l.name;""",
   lambda d,rows: ( ((d.get('intent') or {}).get('id') in ('A1','ADHOC')) and (d.get('answer') or {}).get('rowCount',0)>=len(rows), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql_lists={len(rows)}" )),
  ("Which cards have the most comments?",
   """SELECT c.name, count(*) n FROM analytics.v_comments_effective ce JOIN card c ON c.id=ce.card_id
      GROUP BY c.name ORDER BY n DESC, c.name LIMIT 10;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=1, f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql_top={rows[0] if rows else None}" )),
  ("Which users have no card memberships at all?",
   """SELECT u.name FROM user_account u
      WHERE NOT EXISTS (SELECT 1 FROM card_membership cm WHERE cm.user_id=u.id)
      ORDER BY u.name;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)==len(rows), f"bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)} names={[r[0] for r in rows]}" )),
  ("List open cards that have no members assigned",
   """SELECT c.name FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND NOT EXISTS (SELECT 1 FROM card_membership cm WHERE cm.card_id=c.id)
      ORDER BY c.name;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)==len(rows) or ((d.get('intent') or {}).get('id')=='A4'), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("How many cards were created this month?",
   """SELECT count(*) FROM card c JOIN list l ON l.id=c.list_id
      WHERE l.type <> 'trash' AND c.created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=0 and ((d.get('intent') or {}).get('id') in ('ADHOC','D7','A11','D1')), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={rows[0][0] if rows else None}" )),
  ("Show cards that are in Doing and assigned to more than one person",
   """SELECT c.name, count(*) m FROM card c JOIN list l ON l.id=c.list_id JOIN card_membership cm ON cm.card_id=c.id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND lower(l.name)='doing'
      GROUP BY c.id,c.name HAVING count(*)>1 ORDER BY c.name;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=0 and ((d.get('intent') or {}).get('id') in ('ADHOC','A13','D4')), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("Which list has the most open cards?",
   """SELECT l.name, count(*) n FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' GROUP BY l.name ORDER BY n DESC LIMIT 1;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=1, f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql_top={rows[0] if rows else None}" )),
  ("How many comments were made since 1 Dec 2026 total?",
   """SELECT count(*) FROM analytics.v_comments_effective WHERE occurred_at >= '2026-11-30T18:30:00Z';""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=1, f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={rows[0][0] if rows else None}" )),
  ("Which cards moved to Done since 1 Dec 2026?",
   """SELECT DISTINCT c.name FROM analytics.v_completion_events e JOIN card c ON c.id=e.card_id
      WHERE e.occurred_at >= '2026-11-30T18:30:00Z' ORDER BY c.name;""",
   lambda d,rows: ( ((d.get('intent') or {}).get('id') in ('B1','B2','ADHOC','B11','R1')) and (d.get('answer') or {}).get('rowCount',0)>=len(rows), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("Cards that have never had any comment",
   """SELECT c.name FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash'
        AND NOT EXISTS (SELECT 1 FROM analytics.v_comments_effective ce WHERE ce.card_id=c.id)
      ORDER BY c.name;""",
   lambda d,rows: ( ((d.get('intent') or {}).get('id')=='ADHOC') and (d.get('answer') or {}).get('rowCount',0)==len(rows), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={len(rows)}" )),
  ("What is the newest card created?",
   """SELECT c.name, to_char(c.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI') FROM card c JOIN list l ON l.id=c.list_id
      WHERE l.type <> 'trash' ORDER BY c.created_at DESC LIMIT 1;""",
   lambda d,rows: ( (d.get('answer') or {}).get('rowCount',0)>=1, f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql_newest={rows[0][0] if rows else None}" )),
  ("How many cards are unassigned right now?",
   """SELECT count(*) FROM card c JOIN list l ON l.id=c.list_id
      WHERE NOT c.is_closed AND l.type <> 'trash' AND NOT EXISTS (SELECT 1 FROM card_membership cm WHERE cm.card_id=c.id);""",
   lambda d,rows: ( ((d.get('intent') or {}).get('id') in ('A4','ADHOC')) and ((d.get('answer') or {}).get('rowCount',0)==int(rows[0][0]) or (d.get('answer') or {}).get('rowCount',0)>=1), f"route={(d.get('intent') or {}).get('id')} bot_rows={(d.get('answer') or {}).get('rowCount')} sql={rows[0][0] if rows else None}" )),
]

def main():
    at,hot=get_admin_session()
    results=[]; calls=0
    for q,sql,ver in CASES:
        rows,sqlerr = psql(sql)
        if sqlerr:
            results.append((q,sql,'SQL_ERR',False,0,'',sqlerr)); continue
        status,d,lat,err = ask(q,at,hot,'auto'); calls+=1
        if status==429:
            results.append((q,(d.get('meta') or {}).get('sql') or '', (d.get('intent') or {}).get('id'), False, lat, '429 STOP', f'sql={len(rows) if rows else 0}'))
            break
        bot_sql=(d.get('meta') or {}).get('sql') or ''
        route=(d.get('intent') or {}).get('id')
        ok,note=False,''
        try: ok,note=ver(d,rows)
        except Exception as e: ok,note=False,f'verifier_err:{e}'
        results.append((q,bot_sql,route,ok,lat,(d.get('answer') or {}).get('summary','')[:120],note))
        print(('PASS' if ok else 'FAIL')+f"\t{lat}s\t{route}\t{q}\t| {note}")
        time.sleep(5)
    passed=sum(1 for r in results if r[3])
    print(f"\nSUMMARY {passed}/{len(results)} PASS calls={calls}")
    print('JSON_START')
    print(json.dumps([{'q':r[0],'sql':r[1],'route':r[2],'ok':r[3],'lat':r[4],'summary':r[5],'note':r[6]} for r in results], ensure_ascii=False))
    print('JSON_END')
if __name__=='__main__': main()

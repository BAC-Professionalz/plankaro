import json,subprocess,urllib.request,time
BASE='http://192.168.2.86:8090'
def get_admin_session():
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-tA','-F','\t','-c',
        "SELECT s.access_token,s.http_only_token FROM session s JOIN user_account u ON u.id=s.user_id WHERE s.deleted_at IS NULL AND s.access_token IS NOT NULL AND u.role='admin' ORDER BY s.id DESC LIMIT 1;"],
        capture_output=True,text=True,check=True)
    a,b=r.stdout.strip().splitlines()[0].split('\t',1); return a.strip(),b.strip()
def psql(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-v','ON_ERROR_STOP=1','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: return None, r.stderr.strip()[-300:]
    return [l.split('\t') for l in r.stdout.splitlines() if l.strip()!=''], None
def ask(q, at, hot):
    h={'content-type':'application/json','authorization':f'Bearer {at}','cookie':f'httpOnlyToken={hot}'}
    payload={'question':q,'mode':'auto'}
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

CASES=[
 ("average age of open cards by list",
  """SELECT l.name, ROUND(AVG(EXTRACT(EPOCH FROM (now() - c.created_at))/86400)::numeric,1), count(*)
     FROM card c JOIN list l ON l.id=c.list_id
     WHERE NOT c.is_closed AND l.type <> 'trash'
     GROUP BY l.name ORDER BY l.name;"""),
 ("open cards per list",
  """SELECT l.name, count(*)
     FROM card c JOIN list l ON l.id=c.list_id
     WHERE NOT c.is_closed AND l.type <> 'trash'
     GROUP BY l.name ORDER BY l.name;"""),
 ("cards that never had a comment",
  """SELECT c.name, l.name as list_name
     FROM card c JOIN list l ON l.id=c.list_id
     WHERE NOT c.is_closed AND l.type <> 'trash'
       AND NOT EXISTS (SELECT 1 FROM analytics.v_comments_effective ce WHERE ce.card_id=c.id)
     ORDER BY l.name, c.name;"""),
 ("To Do cards older than 30 days",
  """SELECT c.name, l.name as list_name, to_char(c.created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') as created_ist
     FROM card c JOIN list l ON l.id=c.list_id
     WHERE NOT c.is_closed AND l.type <> 'trash'
       AND lower(l.name) IN ('to do','todo')
       AND c.created_at < now() - interval '30 days'
     ORDER BY c.created_at;"""),
]

at,hot=get_admin_session()
for i,(q,sql) in enumerate(CASES,1):
    rows,err = psql(sql)
    if err:
        print('SQL_ERR',q,err); continue
    status,d,lat,err = ask(q,at,hot)
    intent=(d.get('intent') or {})
    route=f"{intent.get('id')}({intent.get('resolvedBy')})"
    summ=((d.get('answer') or {}).get('summary') or '')[:220]
    bot_rows=(d.get('answer') or {}).get('rowCount')
    bot_sql=(d.get('meta') or {}).get('sql') or ''
    print('===')
    print('Q:',q)
    print('ROUTE:',route,'HTTP:',status,'LAT:',lat)
    print('BOT_ROWS:',bot_rows,'SQL_ROWS:',len(rows))
    print('SUMMARY:',summ)
    print('BOT_SQL:',bot_sql[:500])
    print('SQL_RESULT:')
    for r in rows[:20]:
        print('\t'.join(r))
    if len(rows)>20: print(f'... ({len(rows)} total)')
    print('BOT_SAMPLE:')
    for r in ((d.get('answer') or {}).get('rows') or [])[:10]:
        print(json.dumps(r,ensure_ascii=False))
    if status==429:
        print('429 STOP'); break
    if i < len(CASES): time.sleep(5)

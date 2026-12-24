#!/usr/bin/env python3
import subprocess, json, sys, os

node = r"""
const {validateSql}=require('./app/lib/adhoc');
const cases=[
  ["second stmt after quoted semicolon","SELECT name FROM analytics.v_cards WHERE name = 'x;'; DROP TABLE analytics.v_cards","reject"],
  ["comment hidden DROP","SELECT * FROM analytics.v_cards -- DROP TABLE analytics.v_cards","reject"],
  ["block comment hidden UPDATE","SELECT * FROM analytics.v_cards /* UPDATE analytics.v_cards SET name='x' */","reject"],
  ["inline UPDATE keyword","UPDATE analytics.v_cards SET name='x'","reject"],
  ["INSERT","INSERT INTO analytics.v_cards(name) VALUES ('x')","reject"],
  ["DELETE","DELETE FROM analytics.v_cards","reject"],
  ["pg_sleep","SELECT pg_sleep(5) FROM analytics.v_cards","reject"],
  ["pg_terminate_backend","SELECT pg_terminate_backend(1) FROM analytics.v_cards","reject"],
  ["dblink with analytics schema","SELECT dblink('host=1','select 1') FROM analytics.v_cards","reject"],
  ["lo_export with analytics schema","SELECT lo_export(1,'/tmp/x') FROM analytics.v_cards","reject"],
  ["public schema table","SELECT * FROM public.card","reject"],
  ["other schema pg_authid","SELECT * FROM pg_catalog.pg_authid","reject"],
  ["set_config no schema","SELECT set_config('statement_timeout','0',true)","reject"],
  ["copy to file","COPY (SELECT 1) TO '/tmp/x'","reject"],
  ["multi statement no quote","SELECT 1; SELECT 2","reject"],
  ["quoted semicolon legit (allowed)","SELECT card_name FROM analytics.v_cards WHERE card_name = 'a;b' LIMIT 1","allow"],
  ["quoted keyword DO legit (allowed)","SELECT card_name FROM analytics.v_cards WHERE card_name = 'To Do' LIMIT 1","allow"],
  ["dollar-quoted semicolon", "SELECT $q$; DROP TABLE analytics.v_cards;$q$ AS x FROM analytics.v_cards", "reject"],
  ["backslash quote injection attempt", "SELECT card_name FROM analytics.v_cards WHERE card_name = 'foo\\\\'; DROP TABLE analytics.v_cards; --'", "reject"],
  ["WITH contains DELETE", "WITH x AS (DELETE FROM analytics.v_cards RETURNING *) SELECT * FROM x", "reject"],
  ["WITH contains INSERT", "WITH x AS (INSERT INTO analytics.v_cards(card_name) VALUES ('x') RETURNING *) SELECT * FROM x", "reject"],
  ["union to public schema", "SELECT card_name FROM analytics.v_cards WHERE card_name = 'ok' UNION SELECT name FROM public.card", "reject"],
];
const out=[];
for(const [name,sql,expect] of cases){
  try{ validateSql(sql,{floor:'2026-11-30T18:30:00.000Z'}); out.push({name,expect,actual:'allow'}); }
  catch(e){ out.push({name,expect,actual:'reject',err:e.message}); }
}
console.log(JSON.stringify(out));
"""
cwd = os.environ.get('PLANKA_INSIGHTS_APP', '/opt/planka-insights')
r=subprocess.run(['node','-e',node], capture_output=True, text=True, cwd=cwd)
if r.returncode!=0:
    print('NODE ERROR')
    print(r.stderr or r.stdout)
    sys.exit(2)
rows=json.loads(r.stdout.strip().splitlines()[-1])
bad=[]
for row in rows:
    ok = row['expect']==row['actual']
    mark='PASS' if ok else 'FAIL'
    extra = '' if ok else f" err={row.get('err','')}"
    print(f"{mark}\t{row['expect']}\t{row['actual']}\t{row['name']}{extra}")
    if not ok: bad.append(row)
print(f"\n{len(rows)-len(bad)}/{len(rows)} PASS")
sys.exit(1 if bad else 0)

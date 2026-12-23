import json, subprocess, sys, os, re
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

# Independent base-table SQL (runtime, no views)
in_archive = int(psql_rows("""
SELECT count(DISTINCT c.id)::int
FROM card c
JOIN list l ON l.id=c.list_id
WHERE lower(trim(l.name)) IN ('archive','archived')
  AND lower(coalesce(l.type,'')) <> 'trash';
""")[0][0])
internal = int(psql_rows("""
SELECT count(DISTINCT c.id)::int
FROM card c
LEFT JOIN list l ON l.id=c.list_id
WHERE (
  l.id IS NULL
  OR (lower(coalesce(l.type,'')) = 'archive' AND lower(trim(coalesce(l.name,''))) NOT IN ('archive','archived'))
)
AND NOT (l.id IS NOT NULL AND lower(coalesce(l.type,'')) = 'trash');
""")[0][0])
total = in_archive + internal

at,hot=get_admin_session()

# A7
d=ask('how many archived cards', at=at, hot=hot, mode='auto', allow_live_ai=False)
ans=d.get('answer') or {}; intent=d.get('intent') or {}; rows=ans.get('rows') or []
a7 = rows[0] if rows else {}
ok_a7 = (intent.get('id')=='A7'
         and int(a7.get('in_archive_list',-1))==in_archive
         and int(a7.get('internal_archive',-1))==internal
         and int(a7.get('archived_total',-1))==total)

# L1 archive
d2=ask('cards in archive', at=at, hot=hot, mode='auto', allow_live_ai=False)
ans2=d2.get('answer') or {}; intent2=d2.get('intent') or {}
summary2=ans2.get('summary') or ''
m=re.search(r'^(\d+) cards in Archive', summary2)
l1_n = int(m.group(1)) if m else -1
ok_match = (l1_n == in_archive)
ok_l1 = (intent2.get('id')=='L1' and ok_match)

print(f'A7_SQL total={total} in_archive_list={in_archive} internal_archive={internal}')
print(f'A7_BOT intent={intent.get("id")} row={a7}')
print(f'A7_MATCH={ok_a7}')
print(f'L1_ARCHIVE intent={intent2.get("id")} N={l1_n} summary={summary2[:180]}')
print(f'L1_N_EQUALS_A7_IN_ARCHIVE_LIST={ok_match}')
ok = ok_a7 and ok_l1
print(f'PASS={ok}')
sys.exit(0 if ok else 1)

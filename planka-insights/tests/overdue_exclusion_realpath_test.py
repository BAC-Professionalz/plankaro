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

# Independent base-table SQL for excluded overdue-by-rule cards
# Rule: not closed, due past, not due-completed, in Done/Daily-completed-tasks/Archive/internal archive. On Hold NOT excluded.
ex_rows = psql_rows("""
SELECT COALESCE(NULLIF(trim(l.name),''), '(no list)') AS list_name, count(*)::int AS n
FROM card c JOIN list l ON l.id=c.list_id
WHERE c.is_closed=false
  AND c.due_date IS NOT NULL
  AND c.due_date < now()
  AND COALESCE(c.is_due_completed,false)=false
  AND lower(coalesce(l.type,'')) <> 'trash'
  AND (
    lower(trim(coalesce(l.name,''))) IN ('done','daily-completed-tasks','archive','archived')
    OR lower(coalesce(l.type,'')) = 'archive'
  )
GROUP BY COALESCE(NULLIF(trim(l.name),''), '(no list)')
ORDER BY 1;
""")
ex = [(r[0], int(r[1])) for r in ex_rows]

d=ask('show overdue cards', at=at, hot=hot, mode='report', allow_live_ai=False)
ans=d.get('answer') or {}; intent=d.get('intent') or {}; meta=d.get('meta') or {}
summary = ans.get('summary') or ''
footnote = ans.get('footnote') or ''
text = summary + ' ' + footnote

failures=[]

# must not mention On Hold as excluded
bad_phrases = ['excludes Done/Daily-completed-tasks/On Hold', 'On Hold tasks (3)', 'excluded by definition: Done (1), On Hold']
for bp in bad_phrases:
    if bp.lower() in text.lower():
        failures.append(('ON_HOLD_MENTIONED_AS_EXCLUDED', bp))

# summary/definition must state On Hold included
if 'on hold is included' not in summary.lower():
    failures.append(('MISSING_ON_HOLD_INCLUDED', summary[:200]))

# excluded counts must match base-table SQL
for name,n in ex:
    if f"{name} ({n})" not in text:
        failures.append(('EXCLUDED_COUNT_MISSING', name, n, text[:300]))

# must not mention any excluded list not in base SQL (except total count text)
# check no "On Hold tasks" appears as an excluded list entry
if 'on hold tasks (' in footnote.lower() or 'on hold tasks (' in summary.lower():
    failures.append(('ON_HOLD_IN_EXCLUDED_COUNTS', footnote[:200]))

# intent/definition sanity
if intent.get('id') != 'A5':
    failures.append(('INTENT', intent.get('id')))
definition = (meta.get('definition') or '')
if 'On Hold is included' not in definition:
    failures.append(('META_DEFINITION', definition))

print('BASE_EXCLUDED=' + json.dumps(ex))
print('SUMMARY=' + summary[:300])
print('FOOTNOTE=' + footnote[:400])
print('INTENT=' + str(intent.get('id')))
print('DEFINITION=' + definition[:200])
if failures:
    print('FAILED=' + str(len(failures)))
    for f in failures: print('FAIL:', f)
    sys.exit(1)
print('PASSED=1 TOTAL=1 FAILED=0')
sys.exit(0)

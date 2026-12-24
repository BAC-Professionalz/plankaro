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

at,hot=get_admin_session()

# pick one card per list at run time (base tables)
cards = psql_rows("""
SELECT DISTINCT ON (lower(trim(l.name)))
  c.id::text, c.name, l.name AS list_name,
  COALESCE(string_agg(DISTINCT u.name, ', ' ORDER BY u.name) FILTER (WHERE u.name IS NOT NULL), 'Unassigned') AS members
FROM card c
JOIN list l ON l.id=c.list_id
LEFT JOIN card_membership cm ON cm.card_id=c.id
LEFT JOIN user_account u ON u.id=cm.user_id
WHERE lower(coalesce(l.type,'')) <> 'trash'
  AND trim(coalesce(l.name,'')) <> ''
GROUP BY c.id, c.name, l.name, c.updated_at
ORDER BY lower(trim(l.name)), c.updated_at DESC NULLS LAST, c.id DESC;
""")

failures=[]; passed=0; total=0

def check(q, expected_intent, exp_members=None, exp_list=None, must_contain=None):
    global passed,total
    total += 1
    try:
        d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
    except Exception as e:
        failures.append(('ERR', q, str(e)[:200])); print('ERR', q, e); return
    ans=d.get('answer') or {}; intent=d.get('intent') or {}; summ=ans.get('summary') or ''
    ok = intent.get('id') == expected_intent
    if exp_members is not None:
        ok = ok and summ.startswith(f'Assigned: {exp_members}.')
    if exp_list is not None:
        ok = ok and f'List: {exp_list}.' in summ
    if must_contain:
        for m in must_contain:
            ok = ok and m.lower() in summ.lower()
    if ok: passed += 1
    else: failures.append(('MISMATCH', q, f"intent={intent.get('id')} summary={summ[:200]} exp_members={exp_members} exp_list={exp_list}"))
    print(('PASS' if ok else 'FAIL') + '\t' + q[:70] + '\t' + str(intent.get('id')) + '\t' + summ[:120])

# required regression cases
check('can you give me comments on Windows fm server setup. card please', 'T1', must_contain=['Assigned:', 'List:'])
check('show comments for AI Dev agent', 'T1', must_contain=['Assigned:', 'List:'])
check('who is working on Gemini CI-CD upgarde', 'T1', exp_members='Anirudh', exp_list='On Hold tasks')

# per-list cards
def members_for_card(card_id):
    rows = psql_rows("SELECT DISTINCT u.name FROM card_membership cm JOIN user_account u ON u.id=cm.user_id WHERE cm.card_id=" + str(card_id) + " ORDER BY 1;")
    names=[r[0] for r in rows if r and r[0]]
    if names:
        return ', '.join(names)
    # trello-era fallback (same as T1): only when no current members
    rows2 = psql_rows("SELECT DISTINCT COALESCE(tm.planka_name, tm.trello_name) AS name FROM analytics.v_trello_card_members tm JOIN analytics.trello_card tc ON tc.ext_id = tm.ext_card_id WHERE tc.planka_card_id = " + str(card_id) + " ORDER BY 1;")
    names2=[r[0] for r in rows2 if r and r[0]]
    return ', '.join(names2) if names2 else 'Unassigned'

for row in cards:
    cid, cname, lname, _members0 = row[0], row[1], row[2], row[3]
    members = members_for_card(cid)
    # who/assigned/status/details
    for tpl in [f'who is working on {cname}', f'who is assigned to {cname}', f'status of {cname}', f'details of {cname}']:
        check(tpl, 'T1', exp_members=members, exp_list=lname)
    # combined
    check(f'who is working on {cname} and show comments', 'T1', exp_members=members, exp_list=lname)

# keep-current-behavior cases
check('who is working on what', 'D4')
check('who is working on now', 'A13')

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)}')
for f in failures[:20]:
    print('FAIL:', f)
sys.exit(0 if not failures else 1)

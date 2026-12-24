import json, subprocess, sys, os, re
sys.path.insert(0, os.path.dirname(__file__))
from harness import get_admin_session, ask

def psql_rows(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError(r.stderr.strip())
    rows=[]
    for line in r.stdout.splitlines():
        if not line.strip(): continue
        parts=line.split('\t')
        rows.append(parts)
    return rows

def norm_title(v):
    import re as _re
    return _re.sub(r'\s+', ' ', str(v or '')).strip()

# pick >=2 cards per target list at run time (no typed numbers)
rows = psql_rows("""
WITH ranked AS (
  SELECT l.name as list_name, c.id::text as card_id, c.name as card_name,
    (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::text as comment_count,
    COALESCE((SELECT left(text,120) FROM comment cm WHERE cm.card_id=c.id ORDER BY cm.created_at DESC, cm.id DESC LIMIT 1),'') as newest,
    ROW_NUMBER() OVER (PARTITION BY l.name ORDER BY (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id) DESC, length(c.name) DESC, c.id) as rn
  FROM card c JOIN list l ON l.id=c.list_id
  WHERE lower(l.name) IN ('tasks daily','to do','doing','on hold tasks','done','daily-completed-tasks','archive')
)
SELECT list_name, card_id, card_name, comment_count, newest
FROM ranked WHERE rn <= 2
ORDER BY list_name, rn;
""")
# add duplicate-title case
dups = psql_rows("""
SELECT l.name, c.id::text, c.name, (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::text,
  COALESCE((SELECT left(text,120) FROM comment cm WHERE cm.card_id=c.id ORDER BY cm.created_at DESC, cm.id DESC LIMIT 1),'')
FROM card c JOIN list l ON l.id=c.list_id
WHERE lower(c.name) IN (SELECT lower(c2.name) FROM card c2 GROUP BY lower(c2.name) HAVING count(*)>1)
ORDER BY c.name, l.name LIMIT 1;
""")
if dups and len(dups[0])>=5:
    rows.append(dups[0])

# explicit required cards
explicit = psql_rows("""
SELECT l.name, c.id::text, c.name, (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::text,
  COALESCE((SELECT left(text,120) FROM comment cm WHERE cm.card_id=c.id ORDER BY cm.created_at DESC, cm.id DESC LIMIT 1),'')
FROM card c JOIN list l ON l.id=c.list_id
WHERE c.id IN (1919674482419565876, 1919674481605870839)
ORDER BY c.id;
""")
for e in explicit:
    if len(e)>=5:
        rows.append(e)

at,hot=get_admin_session()
passed=0; total=0; failures=[]
phrasings = [
    lambda t: f'comments on {t}',
    lambda t: f'can you give me comments on {t} card please',
    lambda t: f'what are the comments of {t}',
    lambda t: f'show comments for card {t}',
    lambda t: f'commnets on {t}',
]

def norm_title_count(card_name):
    rs = psql_rows("SELECT count(*)::text FROM card c JOIN list l ON l.id=c.list_id WHERE trim(regexp_replace(lower(c.name),'[^a-z0-9]+',' ','g')) = trim(regexp_replace(lower('" + card_name.replace("'","''") + "'), '[^a-z0-9]+',' ','g'));")
    return int(rs[0][0]) if rs else 0

print('LIST\tCARD_ID\tSQL_COUNT\tBOT_COUNT\tNEWEST_MATCH\tNORM_SHARED\tMATCH\tPHRASING')
compared = 0
ambiguous = 0
for rec in rows:
    if len(rec) < 5:
        continue
    list_name, card_id, card_name, comment_count, newest = rec[0], rec[1], rec[2], rec[3], rec[4]
    sql_count=int(comment_count)
    shared = norm_title_count(card_name)
    title_variants = [('orig', card_name)]
    collapsed = norm_title(card_name)
    if collapsed != card_name:
        title_variants.append(('collapsed_ws', collapsed))
    for vname, title_used in title_variants:
        for pfn in phrasings:
            q=pfn(title_used)
            total += 1
            try:
                d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
            except Exception as e:
                failures.append(('ERR', list_name, card_id, q[:60], str(e)[:120]))
                print(f'{list_name}\t{card_id}\t{sql_count}\tERR\t-\t{shared}\tno\t[{vname}] {q[:55]}')
                continue
            ans=d.get('answer') or {}; intent=(d.get('intent') or {})
            summary=ans.get('summary') or ''
            if 'Which one do you mean' in summary:
                has_ids = any(isinstance(r,dict) and 'card_id' in r for r in (ans.get('rows') or []))
                # only acceptable when >1 card truly shares normalised title
                ok = has_ids and (shared > 1)
                if ok: ambiguous += 1
                print(f'{list_name}\t{card_id}\t{sql_count}\tAMBIG\t-\t{shared}\t{"yes" if ok else "no"}\t[{vname}] {q[:55]}')
                if ok: passed += 1
                else: failures.append(('AMBIG', list_name, card_id, q[:60], f'shared_norm={shared} has_ids={has_ids} summary={summary[:120]}'))
                continue
            m=re.search(r'(\d+) comment\(s\)', summary)
            bot_n = int(m.group(1)) if m else (0 if 'No comments on this card' in summary else None)
            newest_ok = True
            if sql_count > 0 and newest:
                comment_rows=[r for r in (ans.get('rows') or []) if isinstance(r,dict) and r.get('section')=='COMMENT']
                if comment_rows:
                    newest_ok = any((newest[:40] in str(r.get('detail',''))) for r in comment_rows)
                else:
                    newest_ok = False
            ok = (bot_n == sql_count) and newest_ok
            if ok: compared += 1
            print(f'{list_name}\t{card_id}\t{sql_count}\t{bot_n}\t{newest_ok}\t{shared}\t{"yes" if ok else "no"}\t[{vname}] {q[:55]}')
            if ok: passed += 1
            else: failures.append(('MISMATCH', list_name, card_id, q[:60], f'sql={sql_count} bot={bot_n} newest_ok={newest_ok} shared_norm={shared} summary={summary[:120]}'))

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)} COMPARED={compared} AMBIGUOUS={ambiguous}')
for f in failures[:15]:
    print('FAIL', f)
sys.exit(0 if not failures else 1)

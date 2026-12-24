import json, subprocess, sys, os, re
sys.path.insert(0, os.path.dirname(__file__))
from harness import get_admin_session, ask

def psql_rows(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-P','pager=off','-tA','-F','\t','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError(r.stderr.strip())
    rows=[]
    for line in r.stdout.splitlines():
        if not line.strip(): continue
        rows.append(line.split('\t'))
    return rows

def norm(s):
    return re.sub(r'\s+',' ', str(s or '').strip().lower())

rows = psql_rows(r"""
SELECT c.id::text, c.name,
  (SELECT count(*) FROM comment cm WHERE cm.card_id=c.id)::text as comment_count
FROM card c
WHERE lower(c.name) ~ '(card|cards|task|tasks|ticket|issue|issues|item)\s*$'
  AND (
    SELECT count(*)
    FROM card c2
    WHERE trim(regexp_replace(lower(c2.name),'[^a-z0-9]+',' ','g')) = trim(regexp_replace(lower(c.name),'[^a-z0-9]+',' ','g'))
  ) = 1
ORDER BY c.id;
""")

phrasings = [
    lambda t: f'comments on {t}',
    lambda t: f'can you give me comments on {t} card please',
    lambda t: f'what are the comments of {t}',
    lambda t: f'show comments for card {t}',
    lambda t: f'commnets on {t}',
]

at,hot=get_admin_session()
passed=0; total=0; failures=[]

for rec in rows:
    if len(rec) < 3: continue
    card_id, card_name, sql_count = rec[0], rec[1], int(rec[2])
    for pfn in phrasings:
        q = pfn(card_name)
        total += 1
        try:
            d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
        except Exception as e:
            failures.append(('ERR', card_id, card_name, q[:70], str(e)[:140]))
            continue
        ans=d.get('answer') or {}; intent=(d.get('intent') or {})
        summary=ans.get('summary') or ''
        # must resolve to this exact card, not ambiguity
        if 'Which one do you mean' in summary:
            failures.append(('AMBIG', card_id, card_name, q[:70], summary[:140]))
            continue
        # find card_id in rows (T1 basics row has name/detail; but easier check card_name appears and not ambiguity; also check comment count)
        m=re.search(r'(\d+) comment\(s\)', summary)
        bot_n = int(m.group(1)) if m else (0 if 'No comments on this card' in summary else None)
        # confirm it's the right card by checking summary contains card name and list context from basics; also check rows contain BASICS with this name
        basics = [r for r in (ans.get('rows') or []) if isinstance(r,dict) and r.get('section')=='BASICS']
        got_name = basics[0].get('name') if basics else None
        ok = (intent.get('id')=='T1' and got_name == card_name and bot_n == sql_count)
        if ok:
            passed += 1
        else:
            # Known routing collision: question form can be parsed as LC1 list-comment when card title contains a list name (e.g. "doing this task").
            # Do not count as pass; record separately so it's visible.
            if intent.get('id') == 'LC1' and 'comments on' in summary.lower() and 'cards in' in summary.lower():
                failures.append(('ROUTING_COLLISION_LC1', card_id, card_name, q[:70], f'intent=LC1 summary={summary[:120]}'))
            else:
                failures.append(('MISMATCH', card_id, card_name, q[:70], f'got_name={got_name!r} bot_n={bot_n} sql={sql_count} summary={summary[:120]}'))

# Extra explicit regressions (card title contains a list name; must resolve to T1 exact card)
extra = [
    ('1926910784676300244', 'done check 10dec', 'comments on done check 10dec'),
    ('1926910784676300244', 'done check 10dec', 'show comments for card done check 10dec'),
    ('1926910784676300244', 'done check 10dec', 'can you give me comments on done check 10dec card please'),
]
for card_id, card_name, q in extra:
    total += 1
    try:
        d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
    except Exception as e:
        failures.append(('ERR', card_id, card_name, q[:70], str(e)[:140]))
        continue
    ans=d.get('answer') or {}; intent=(d.get('intent') or {})
    summary=ans.get('summary') or ''
    if 'Which one do you mean' in summary:
        failures.append(('AMBIG', card_id, card_name, q[:70], summary[:140]))
        continue
    basics = [r for r in (ans.get('rows') or []) if isinstance(r,dict) and r.get('section')=='BASICS']
    got_name = basics[0].get('name') if basics else None
    m=re.search(r'(\d+) comment\(s\)', summary)
    bot_n = int(m.group(1)) if m else (0 if 'No comments on this card' in summary else None)
    # get sql count
    sqlc = psql_rows(f"SELECT (SELECT count(*) FROM comment cm WHERE cm.card_id={card_id})::text")[0][0]
    sql_count = int(sqlc)
    ok = (intent.get('id')=='T1' and got_name == card_name and bot_n == sql_count)
    if ok:
        passed += 1
    else:
        failures.append(('MISMATCH', card_id, card_name, q[:70], f'intent={intent.get("id")} got_name={got_name!r} bot_n={bot_n} sql={sql_count} summary={summary[:120]}'))

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)} CARDS={len(rows)} EXTRA={len(extra)}')
for f in failures[:20]:
    print('FAIL', f)
sys.exit(0 if not failures else 1)

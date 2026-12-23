import json, subprocess, sys, os, re
sys.path.insert(0, os.path.dirname(__file__))
from harness import get_admin_session, ask

def psql_rows(sql):
    r=subprocess.run(['sudo','-u','postgres','psql','-d','planka','-P','pager=off','-tA','-F','\x1f','-c',sql],capture_output=True,text=True)
    if r.returncode!=0: raise RuntimeError(r.stderr.strip())
    out=[]
    for line in r.stdout.splitlines():
        if not line.strip(): continue
        parts=line.split('\x1f')
        if len(parts) < 5:
            # try tab fallback
            parts=line.split('\t')
        out.append(parts)
    return out

at,hot=get_admin_session()

# real lists at run time (exclude trash). Include user-facing Archive list.
lists = psql_rows("""
SELECT l.list_name
  FROM analytics.v_lists l
 WHERE lower(coalesce(l.list_type,'')) <> 'trash'
 ORDER BY l.list_name;
""")
list_names=[r[0] for r in lists if r]
if not any(x.strip().lower()=='archive' for x in list_names):
    list_names.append('Archive')

norm = lambda s: re.sub(r'\s+',' ', re.sub(r'[^a-z0-9]+',' ', str(s or '').lower())).strip()

def is_archive_name(ln):
    return norm(ln) in ('archive','archived')

def sql_comments_for_list(list_name):
    is_arch = is_archive_name(list_name)
    closed_clause = "" if is_arch else "AND NOT vc.is_closed"
    sql = f"""
SELECT c.card_id::text AS card_id,
       COALESCE(c.card_name,'') AS card_title,
       COALESCE(NULLIF(trim(c.display_name),''), NULLIF(trim(c.username),''), 'Unknown') AS author,
       to_char((c.occurred_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD HH24:MI') AS time_ist,
       replace(replace(COALESCE(c.comment_text,''), chr(10), ' '), chr(13), ' ') AS comment_text
  FROM analytics.v_comments_effective c
  JOIN analytics.v_cards vc ON vc.card_id = c.card_id
 WHERE EXISTS (SELECT 1 FROM analytics.v_lists vl WHERE vl.list_id = vc.list_id AND lower(coalesce(vl.list_type,'')) <> 'trash')
   AND lower(trim(vc.list_name)) = lower(trim('{list_name.replace("'","''")}'))
   {closed_clause}
 ORDER BY c.occurred_at DESC NULLS LAST, c.card_id DESC;
"""
    return psql_rows(sql)

phrasings = [
    lambda ln: f'comments on cards in {ln}',
    lambda ln: f'show all comments in {ln}',
    lambda ln: f'commnets on cards in {ln}',
]

failures=[]
passed=0
total=0
print('LIST\tPHRASING\tSQL_COMMENTS\tSQL_CARDS\tBOT_ROWS\tSET_MATCH\tPASS\tCERTIFIED')

for list_name in list_names:
    sql_rows = sql_comments_for_list(list_name)
    sql_total = len(sql_rows)
    sql_card_count = len(set(r[0] for r in sql_rows))
    # shown rows (cap 50)
    shown_sql = sql_rows[:50]
    def flat(x): return str(x or '').replace('\r',' ').replace('\n',' ').strip()
    shown_keys = [(flat(r[0]), flat(r[1]), flat(r[2]), flat(r[3]), flat(r[4])) for r in shown_sql if len(r) >= 5]
    for pfn in phrasings:
        q=pfn(list_name)
        total += 1
        try:
            d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
        except Exception as e:
            failures.append(('ERR', list_name, q, str(e)[:200]))
            print(f'{list_name}\t{q[:45]}\t{sql_total}\t{sql_card_count}\tERR\tno\tno\t-')
            continue
        ans=d.get('answer') or {}; intent=(d.get('intent') or {}); meta=d.get('meta') or {}
        rows=ans.get('rows') or []
        def flat(x): return str(x or '').replace('\r',' ').replace('\n',' ').strip()
        bot_keys = [(flat(r.get('card_id')), flat(r.get('card_title')), flat(r.get('author')), flat(r.get('time_ist')), flat(r.get('comment_text'))) for r in rows]
        # compare shown rows exactly
        set_match = (bot_keys == shown_keys)
        # summary checks
        summary = ans.get('summary') or ''
        summary_ok = True
        if sql_total == 0:
            if 'no comments' not in summary.lower() or list_name.lower() not in summary.lower():
                summary_ok = False
        else:
            if str(sql_total) not in summary or str(sql_card_count) not in summary or list_name.lower() not in summary.lower():
                summary_ok = False
            if sql_total > 50:
                if 'showing' not in summary.lower() or '50' not in summary:
                    summary_ok = False
        # floor wording must not be present (comments not limited by reporting floor)
        floor_bad = ('activity before' in summary.lower() and 'not reported' in summary.lower())
        answer_label = (meta.get('answerLabel') or meta.get('answerKind') or '')
        certified = (meta.get('answerKind') == 'official' or 'Official' in str(answer_label) or meta.get('certified') is True)
        ok = (intent.get('id') == 'LC1') and set_match and summary_ok and certified and (not floor_bad)
        if ok:
            passed += 1
        else:
            failures.append(('MISMATCH', list_name, q, f"intent={intent.get('id')} sql_total={sql_total} sql_cards={sql_card_count} bot_rows={len(rows)} set_match={set_match} summary_ok={summary_ok} floor_bad={floor_bad} certified={certified} summary={summary[:180]}"))
        print(f'{list_name}\t{q[:45]}\t{sql_total}\t{sql_card_count}\t{len(rows)}\t{set_match}\t{"yes" if ok else "no"}\tcertified={certified}')

# unknown list case
q='comments on cards in nosuchlistxyz'
total += 1
d=ask(q, at=at, hot=hot, mode='auto', allow_live_ai=False)
ans=d.get('answer') or {}; intent=d.get('intent') or {}; meta=d.get('meta') or {}
summary=ans.get('summary') or ''
ok = (intent.get('id')=='LC1' and "couldn't find a list" in summary.lower() and 'available lists' in summary.lower())
if ok: passed += 1
else: failures.append(('MISMATCH','UNKNOWN',q,f"intent={intent.get('id')} summary={summary[:180]}"))
print(f'UNKNOWN\t{q[:45]}\t-\t-\t{len(ans.get("rows") or [])}\t-\t{"yes" if ok else "no"}\tcertified={meta.get("certified")}')

# no-comments case: if any list has 0, we already tested it; otherwise assert handler behavior via direct SQL evidence
# (all real lists currently have comments; we report this fact)
zero_lists=[ln for ln in list_names if len(sql_comments_for_list(ln))==0]
print(f'ZERO_COMMENT_LISTS={zero_lists}')

print(f'PASSED={passed} TOTAL={total} FAILED={len(failures)}')
for f in failures[:20]:
    print('FAIL:', f)
sys.exit(0 if not failures else 1)

import json, os, time, urllib.request, urllib.error, subprocess
from harness import load_cfg, get_admin_session, ask as _ask, BASE, CFG, ALLOW_LIVE_AI

def ask(q, at, hot, mode='auto'):
    return _ask(q, at=at, hot=hot, mode=mode, allow_live_ai=ALLOW_LIVE_AI, base=BASE)

# 30 messy natural phrasings. In no-AI mode they must resolve to an acceptable certified intent
# via keyword/normalization (or to ADHOC/clarification only where noted). 
CASES=[
    ("whos workin on stuff now?", {'A13','D4','A3'}),
    ("wat tasks r overdue", {'A5'}),
    ("show me late cards pls", {'A5'}),
    ("cards stuck on hold??", {'A12','A6'}),
    ("what's on hold right now", {'A12'}),
    ("how many ppl we got in planka", {'G3'}),
    ("how many boards do we have", {'G4'}),
    ("total cards active vs archived plz", {'A11'}),
    ("who finished most tasks since 1 Dec 2026", {'B2','B3','R1'}),
    ("tasks completed per person since 1 Dec 2026", {'B2'}),
    ("who did the most since 1 Dec 2026?", {'B2','B3'}),
    ("completed this week?", {'B11','B1'}),
    ("what got done today", {'B11','B1','B2'}),
    ("how many comments since 1 Dec 2026 per person", {'C1'}),
    ("who commented most since 1 Dec 2026", {'C1','C3'}),
    ("daily tasks that got auto moved", {'D6'}),
    ("which cards were auto-moved by daily script", {'D6','B9'}),
    ("cards in doing list", {'L1'}),  # old expected {'A13','A1'}; new L1 (certified list lookup) - owner-directed routing update; returns actual Doing list card-id set/count
    ("who is assigned to what right now", {'D4','A13','A3'}),
    ("unassigned cards please", {'A4'}),
    ("cards with no assignee", {'A4'}),
    ("monthly report", {'R1'}),
    ("quarterly report", {'R2'}),
    ("best performer of the quarter", {'R3'}),
    ("top 3 performers this quarter", {'R3'}),
    ("whats the board summary", {'A2','A1','A11'}),
    ("show me archived cards", {'L1'}),  # old expected {'A7'}; new L1 (user-facing Archive list) - owner-directed; A7 remains aggregate archive count intent
    ("which cards are blocked / on hold", {'A12'}),
    ("tasks finished per person this month", {'R1','B2'}),
    ("per person completions this quarter", {'R2','B2'}),
]

def main():
    at,hot=get_admin_session()
    rows=[]
    ok=0
    for q,allowed in CASES:
        d=ask(q,at,hot,mode='auto')
        intent=((d.get('intent') or {}).get('id'))
        got=intent or ('CLARIFY' if (d.get('answer') or {}).get('columns')==['suggestion'] else 'NONE')
        passed = got in allowed
        # in no-AI mode allow clarification only for truly ambiguous ones; but we expect keyword to catch these
        rows.append((q, got, sorted(allowed), passed, (d.get('intent') or {}).get('resolvedBy')))
        if passed: ok+=1
        print(('PASS' if passed else 'FAIL')+'\t'+got+'\t'+q)
    print(f"\n{ok}/{len(rows)} PASS")
    return 0 if ok==len(rows) else 1

if __name__=='__main__':
    raise SystemExit(main())

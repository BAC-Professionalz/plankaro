'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { naiveUtcToIst, timestamptzToIst, naiveUtcAsTimestamptz } = require('../app/lib/sqltime');

function sh(sql) {
  return execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', 'planka', '-tA', '-c', sql], { encoding: 'utf8' }).trim();
}

let pass = 0, fail = 0;
function ok(name, cond, detail='') {
  if (cond) { pass++; console.log('PASS\t'+name); }
  else { fail++; console.log('FAIL\t'+name+'\t'+detail); }
}

// Guard: AT TIME ZONE 'Asia/Kolkata' is allowed ONLY in app/lib/sqltime.js and sql/v_completion_events_v2.sql.
const NEEDLE = "AT TIME ZONE 'Asia/" + "Kolkata'";
const roots = ['app/lib','app/bin','sql','tests'];
const ALLOW = new Set(['app/lib/sqltime.js', 'sql/v_completion_events_v2.sql', 'tests/tz_guard_test.js']);
const offenders = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name === 'node_modules' || e.name === '__pycache__') continue; walk(p); }
    else if (/\.(js|sql)$/.test(e.name)) {
      const txt = fs.readFileSync(p,'utf8');
      if (txt.includes(NEEDLE)) {
        const norm = p.replace(/\\/g,'/');
        const allowed = [...ALLOW].some(a => norm === a || norm.endsWith('/'+a));
        if (!allowed) offenders.push(p);
      }
    }
  }
}
for (const r of roots) if (fs.existsSync(r)) walk(r);
ok('Asia/Kolkata AT TIME ZONE only in sqltime.js and sql/v_completion_events_v2.sql', offenders.length===0, offenders.join(','));

// Fixed-literal tests through real code path (never now())
ok('naive UTC 2026-11-30 18:29:59 -> IST 2026-11-30 23:59:59',
  sh(`SELECT to_char(${naiveUtcToIst(`'2026-11-30 18:29:59'::timestamp`)} ,'YYYY-MM-DD HH24:MI:SS')`) === '2026-11-30 23:59:59');
ok('naive UTC 2026-11-30 18:30:00 -> IST 2026-12-01 00:00:00',
  sh(`SELECT to_char(${naiveUtcToIst(`'2026-11-30 18:30:00'::timestamp`)} ,'YYYY-MM-DD HH24:MI:SS')`) === '2026-12-01 00:00:00');
ok('floor boundary: 18:29:59Z is 30 Nov IST (before floor)',
  sh(`SELECT ((${naiveUtcAsTimestamptz(`'2026-11-30 18:29:59'::timestamp`)} ) < '2026-11-30T18:30:00Z'::timestamptz)::text`) === 'true');
ok('floor boundary: 18:30:00Z is 1 Dec IST (on/after floor)',
  sh(`SELECT ((${naiveUtcAsTimestamptz(`'2026-11-30 18:30:00'::timestamp`)} ) >= '2026-11-30T18:30:00Z'::timestamptz)::text`) === 'true');

// due_date example (naive UTC stored)
ok('due_date naive UTC -> IST display',
  sh(`SELECT to_char(${naiveUtcToIst(`'2026-09-18 18:29:59'::timestamp`)} ,'YYYY-MM-DD HH24:MI:SS')`) === '2026-09-18 23:59:59');

// created_at example (naive UTC stored) - matches real "testing" card
ok('created_at naive UTC -> IST display (testing card raw)',
  sh(`SELECT to_char(${naiveUtcToIst(`'2026-12-04 11:08:11.037'::timestamp`)} ,'YYYY-MM-DD HH24:MI')`) === '2026-12-04 16:38');

// timestamptz path (move event)
ok('timestamptz move event -> IST display',
  sh(`SELECT to_char(${timestamptzToIst(`'2026-12-07 04:30:59.039+00'::timestamptz`)} ,'YYYY-MM-DD HH24:MI:SS')`) === '2026-12-07 10:00:59');

console.log(`SUMMARY ${pass}/${pass+fail} PASS`);
process.exit(fail?1:0);

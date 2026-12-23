'use strict';
/**
 * Consistency tests (owner-requested): docs/business_rules.md and config.completionRules agree,
 * and key rule-readers exist. These are EXPECTED-TO-FAIL on metric-definition alignment until the
 * completion rebuild lands (marked below). Do NOT use this to change any metric/view/intent.
 */
const fs = require('fs');
const assert = require('assert');

const doc = fs.readFileSync('/opt/planka-insights/docs/business_rules.md','utf8');
const cfg = JSON.parse(fs.readFileSync('/etc/planka-insights/config.json','utf8'));
const rules = cfg.completionRules || {};

let pass=0, fail=0, xfail=0;
function ok(name, cond, detail='') {
  if (cond) { pass++; console.log('PASS\t'+name); }
  else { fail++; console.log('FAIL\t'+name+'\t'+detail); }
}
function expectedFail(name, cond, reason) {
  if (cond) { pass++; console.log('PASS\t'+name+' (was expected-to-fail, now satisfied)'); }
  else { xfail++; console.log('XFAIL\t'+name+'\t'+reason); }
}

// doc/config agreement
ok('doc exists and has version 2026-12-09', /Version:\s*2026-12-09/.test(doc));
ok('config has completionRules.version 2026-12-09', rules.version === '2026-12-09');
ok('doc states reporting floor IST+UTC', doc.includes('2026-12-01 00:00:00 IST') && doc.includes('2026-11-30 18:30:00 UTC'));
ok('config floor matches', rules.reportingFloorIst === '2026-12-01T00:00:00+05:30' && rules.reportingFloorUtc === '2026-11-30T18:30:00Z');
ok('doc lists board lists', ['tasks daily','To Do','Doing','On Hold tasks','Done','Daily-completed-tasks','Archive'].every(x=>doc.includes(x)));
ok('config boardLists match', JSON.stringify(rules.boardLists)===JSON.stringify(['tasks daily','To Do','Doing','On Hold tasks','Done','Daily-completed-tasks','Archive']));
ok('config completedLists/agingSource/archive match doc', JSON.stringify(rules.completedLists)===JSON.stringify(['Done','Daily-completed-tasks']) && JSON.stringify(rules.agingSourceLists)===JSON.stringify(['Done','Daily-completed-tasks']) && JSON.stringify(rules.archiveLists)===JSON.stringify(['Archive']));
ok('config nightly source/dest match doc', rules.nightlySourceList==='tasks daily' && rules.nightlyDestinationList==='Daily-completed-tasks');
ok('config nightly normal time stated IST+UTC', rules.nightlyNormalTimeIst==='20:00:00+05:30' && rules.nightlyNormalTimeUtc==='14:30:00Z');
// CHANGED EXPECTATION (2026-12-10, Part 4): old checked for "finalized later" + PENDING_PART1_AUDIT_NO_TIME_WINDOW_HARDCODE.
// New checks same invariant against authoritative doc/config wording updated in Part 3/Part 4:
// doc/config both say recognition is pending script-signature build (Part 4) and no hard-coded time window.
// Reason: config/doc were aligned to PENDING_SCRIPT_SIGNATURE_BUILD_PART4_NO_TIME_WINDOW_HARDCODE; old test string was stale.
ok('doc says recognition rule pending / no hard-code window', /Recognition rule is pending script-signature build/i.test(doc) && /do not hard-code a time window/i.test(doc));
ok('config marks nightly recognition pending (Part 4 script-signature)', rules.nightlyRecognition === 'PENDING_SCRIPT_SIGNATURE_BUILD_PART4_NO_TIME_WINDOW_HARDCODE');
ok('config countUnattributedMoves default false', rules.countUnattributedMoves === false);
ok('config credit basis assigned_members_full_credit', rules.creditBasis === 'assigned_members_full_credit');
ok('config excludes @local.invalid', rules.exclude && rules.exclude.testAccountEmailLike === '%@local.invalid');
ok('doc mentions unattributed switch name', doc.includes('count_unattributed_moves'));
ok('doc mentions archived completion date unknown not counted', /archived, completion date unknown/.test(doc) && /not counted/.test(doc));
ok('doc mentions reopen keeps first completion', /keeps its first completion/.test(doc) && /never credited twice/.test(doc));
ok('config points to rules doc', rules.rulesDoc === '/opt/planka-insights/docs/business_rules.md');
ok('data guide references rules doc/version', fs.readFileSync('/opt/planka-insights/app/lib/dataguide.js','utf8').includes('business_rules.md v2026-12-09'));

// Pending completion rebuild: metric/view/intent definitions do NOT yet fully match config (expected-to-fail).
const answer = fs.readFileSync('/opt/planka-insights/app/lib/answer.js','utf8');
const catalog = fs.readFileSync('/opt/planka-insights/app/lib/catalog.js','utf8');
const specpath = fs.readFileSync('/opt/planka-insights/app/lib/specpath.js','utf8');
const cols = fs.readFileSync('/opt/planka-insights/app/lib/columns.js','utf8');
expectedFail('answer.js completion definition sourced from config/doc (not hardcoded)', /require\(.+business_rules|completionRules/.test(answer), 'pending completion rebuild: answer.js still has hardcoded completion/credit definitions');
expectedFail('catalog.js completion SQL sourced from config/doc (not hardcoded)', /require\(.+business_rules|completionRules/.test(catalog), 'pending completion rebuild: catalog.js still has hardcoded completion logic/SQL');
expectedFail('specpath.js completion rules sourced from config/doc', /business_rules|completionRules/.test(specpath), 'pending completion rebuild: specpath not yet wired to config rules doc');
expectedFail('columns.js completion rules sourced from config/doc', /business_rules|completionRules/.test(cols), 'pending completion rebuild: columns dictionary not yet wired to config rules doc');

console.log(`SUMMARY ${pass} PASS, ${fail} FAIL, ${xfail} XFAIL (xfail = expected pending completion rebuild)`);
process.exit(fail ? 1 : 0);

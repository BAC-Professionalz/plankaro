#!/usr/bin/env node
'use strict';

/**
 * Golden test runner.
 *
 *   node tests/golden.js                 # use whatever the service is configured to do (AI if on)
 *   node tests/golden.js --keyword       # force the keyword path only
 *   node tests/golden.js --id g14        # single case
 *   node tests/golden.js --verbose       # print every row of every answer
 *
 * Exits non-zero if any intent, filter, or verified number is wrong.
 * Nothing here writes to the database.
 */

const fs = require('fs');
const path = require('path');

const { createPool } = require('../app/lib/db');
const { keywordIntent, aiIntent } = require('../app/lib/intent');
const { executeIntent } = require('../app/lib/answer');
const { loadUsers, loadBoards, loadCoverage } = require('../app/lib/resolve');

const CONFIG_PATH = process.env.PI_CONFIG || '/etc/planka-insights/config.json';
const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'golden.json'), 'utf8')).cases;

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};

const FORCE_KEYWORD = flag('keyword');
const ONLY = value('id');
const VERBOSE = flag('verbose');
// Free tier is rate limited per minute, so pace the run unless told otherwise.
const DELAY = Number(value('delay') ?? (flag('keyword') ? 0 : 2500));

function loadConfig() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (config.ai && config.ai.apiKeyFile) {
    try {
      config.ai.apiKey = fs.readFileSync(config.ai.apiKeyFile, 'utf8').trim();
    } catch {
      config.ai.apiKey = null;
    }
  }
  return config;
}

const near = (a, b) => {
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.051;
};

async function decide(pool, question, config, users, boards, coverage) {
  const aiReady = !FORCE_KEYWORD && config.ai && config.ai.enabled && config.ai.apiKey;

  if (aiReady) {
    try {
      const intent = await aiIntent(question, config.ai, coverage);
      if (intent && intent.intent) return intent;
    } catch (error) {
      return { ...keywordIntent(question, { users, boards }), aiError: error.message };
    }
  }

  return keywordIntent(question, { users, boards });
}

async function main() {
  const config = loadConfig();
  const pool = createPool(config.database);

  const [users, boards, coverage] = await Promise.all([
    loadUsers(pool), loadBoards(pool), loadCoverage(pool),
  ]);

  const mode = FORCE_KEYWORD ? 'keyword only' :
    (config.ai && config.ai.enabled && config.ai.apiKey ? `ai ${config.ai.provider}/${config.ai.model}` : 'keyword only (ai off)');

  console.log(`golden test | ${CASES.length} cases | mode: ${mode}\n`);

  const cases = ONLY ? CASES.filter((c) => c.id === ONLY) : CASES;
  const failures = [];
  let aiCount = 0;
  let kwCount = 0;

  for (const testCase of cases) {
    const intent = await decide(pool, testCase.q, config, users, boards, coverage);
    const result = await executeIntent(pool, intent, { coverage, maxRows: 500 });

    if (intent.resolvedBy === 'ai') aiCount += 1; else kwCount += 1;

    const problems = [];

    if (!result.ok) problems.push(`query failed: ${result.error}`);
    const acceptable = testCase.expect.intentIn
      || (testCase.expect.intent ? [testCase.expect.intent] : null);

    if (acceptable && !acceptable.includes(intent.intent)) {
      problems.push(`intent ${intent.intent} not in [${acceptable.join(', ')}]`);
    }
    if (testCase.expect.from && !String(intent.from || '').startsWith(testCase.expect.from.slice(0, 10))) {
      problems.push(`from ${intent.from} != ${testCase.expect.from}`);
    }
    if (testCase.expect.to && intent.to !== testCase.expect.to) {
      problems.push(`to ${intent.to} != ${testCase.expect.to}`);
    }
    if (testCase.expect.n && Number(intent.n) !== Number(testCase.expect.n)) {
      problems.push(`n ${intent.n} != ${testCase.expect.n}`);
    }
    if (testCase.expect.user && !(result.params && result.params.user)) {
      problems.push(`user not resolved (wanted ${testCase.expect.user})`);
    }

    if (testCase.expect.rows && result.ok) {
      const byName = new Map(result.answer.rows.map((r) => [r.display_name, r]));
      for (const [name, expected] of Object.entries(testCase.expect.rows)) {
        const actual = byName.get(name);
        if (!actual) {
          problems.push(`row missing for ${name}`);
          continue;
        }
        for (const [column, expectedValue] of Object.entries(expected)) {
          if (!near(actual[column], expectedValue)) {
            problems.push(`${name}.${column} ${actual[column]} != ${expectedValue}`);
          }
        }
      }
    }

    const ok = problems.length === 0;
    if (!ok) failures.push({ testCase, problems, intent, result });

    const verdict = ok ? 'PASS' : 'FAIL';
    const by = intent.resolvedBy === 'ai' ? 'ai' : 'kw';
    const rows = result.ok ? result.answer.rowCount : '-';
    console.log(`${verdict} ${testCase.id} [${by}] ${intent.intent || '?'} rows=${rows}  ${testCase.q}`);
    if (!ok) problems.forEach((p) => console.log(`       ↳ ${p}`));
    if (intent.aiError) console.log(`       ↳ ai error: ${intent.aiError}`);

    if (VERBOSE && result.ok) {
      result.answer.rows.slice(0, 12).forEach((r) => console.log(`       ${JSON.stringify(r)}`));
    }

    if (DELAY > 0) await new Promise((resolve) => setTimeout(resolve, DELAY));
  }

  console.log(`\n--- summary ---`);
  console.log(`pass ${cases.length - failures.length}/${cases.length} | resolved by ai ${aiCount}, keyword ${kwCount}`);

  if (failures.length) {
    console.log('\nfailures:');
    failures.forEach((f) => console.log(`  ${f.testCase.id}: ${f.problems.join('; ')}`));
  }

  await pool.end();
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  console.error('runner error:', error.message);
  process.exit(2);
});

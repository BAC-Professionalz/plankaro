#!/usr/bin/env node
'use strict';

/**
 * CLI for testing the brain without HTTP or an admin token.
 * Runs the same intent + query pipeline the service uses.
 *
 *   node bin/ask.js "how many tasks did each person complete in November"
 *   node bin/ask.js --intent B2 --from 2026-11-01 --to 2026-12-01
 */

const fs = require('fs');

const { createPool } = require('../lib/db');
const { keywordIntent, aiIntent } = require('../lib/intent');
const { executeIntent } = require('../lib/answer');
const { loadUsers, loadBoards, loadCoverage } = require('../lib/resolve');
const { byId } = require('../lib/catalog');

const CONFIG_PATH = process.env.PI_CONFIG || '/etc/planka-insights/config.json';

function parseArgs(argv) {
  const args = { flags: {}, rest: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.flags[key] = next;
        i += 1;
      } else {
        args.flags[key] = true;
      }
    } else {
      args.rest.push(item);
    }
  }

  return args;
}

async function main() {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

  if (config.ai && config.ai.apiKeyFile) {
    try {
      config.ai.apiKey = fs.readFileSync(config.ai.apiKeyFile, 'utf8').trim();
    } catch {
      config.ai.apiKey = null;
    }
  }

  const { flags, rest } = parseArgs(process.argv.slice(2));
  const question = rest.join(' ').trim();
  const pool = createPool(config.database);

  try {
    const coverage = await loadCoverage(pool);

    let intent;

    if (flags.intent) {
      if (!byId.has(flags.intent)) throw new Error(`unknown intent ${flags.intent}`);
      intent = {
        intent: flags.intent,
        from: flags.from || null,
        to: flags.to || null,
        board: flags.board || null,
        user: flags.user || null,
        n: flags.n ? Number(flags.n) : null,
        text: flags.text || null,
        confidence: 1,
        resolvedBy: 'cli',
      };
    } else {
      if (!question) throw new Error('no question given');

      intent = null;
      let fallbackReason = 'ai_disabled';

      if (config.ai && config.ai.enabled && config.ai.apiKey) {
        try {
          intent = await aiIntent(question, config.ai, coverage);
        } catch (error) {
          fallbackReason = `ai_error: ${error.message}`;
          console.error('ai failed:', error.message);
        }
      }

      if (!intent || !intent.intent) {
        const [users, boards] = await Promise.all([loadUsers(pool), loadBoards(pool)]);
        intent = keywordIntent(question, { users, boards });
        intent.fallback = true;
        intent.fallbackReason = fallbackReason;
      }
    }

    const result = await executeIntent(pool, intent, { coverage, maxRows: 500 });

    console.log(JSON.stringify({ question, intent, ...result }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error('error:', error.message);
  process.exit(1);
});

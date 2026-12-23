#!/usr/bin/env node
'use strict';

/**
 * Generate docs/columns.json and docs/columns.md from app/lib/columns.js.
 * Run: node bin/dump_columns.js [outDir]
 */

const fs = require('fs');
const path = require('path');
const { dictionaryJSON } = require('../app/lib/columns');

const outDir = process.argv[2] || path.join(__dirname, '..', 'docs');
fs.mkdirSync(outDir, { recursive: true });

const dict = dictionaryJSON();
fs.writeFileSync(path.join(outDir, 'columns.json'), JSON.stringify(dict, null, 2) + '\n');

const lines = [
  '# Column dictionary',
  '',
  'This is the only schema the model sees. The deterministic compiler validates',
  'every column, operator and aggregate against this file before any SQL runs.',
  '',
  'Definitions enforced in code:',
  '',
  '- `is_open` = not closed **and** list is not trash **and** list name is not an archive/internal archive list.',
  '- `is_archived` = the card sits in a list whose name matches `archive`/`archived`.',
  '- `is_trash` = list type is `trash`.',
  '- `is_overdue` = due date set, not completed, due date in the past.',
  '- `age_days` = now − `effective_created_at` (Trello creation date for imported cards).',
  '- `completed_at` = last move into `Done`/`Daily-completed-tasks` (1 Dec 2026 floor).',
  '- The compiler excludes trash and archived cards from every card-scoped source by default.',
  '- The compiler always applies the 1 Dec 2026 IST reporting floor to activity sources.',
  '',
];

for (const src of dict.sources) {
  lines.push(`## ${src.name}`);
  lines.push('');
  lines.push(`View: \`${src.view}\`${src.activity ? ' (activity, floor enforced)' : ''}`);
  lines.push('');
  lines.push('| Column | Type | Operators | Aggregates | Meaning | Example |');
  lines.push('|---|---|---|---|---|---|');
  for (const c of src.columns) {
    const aggs = (c.aggs || []).join(', ') || '—';
    lines.push(`| \`${c.name}\` | ${c.type} | ${c.ops.join(', ')} | ${aggs} | ${c.meaning} | \`${JSON.stringify(c.example)}\` |`);
  }
  lines.push('');
}

fs.writeFileSync(path.join(outDir, 'columns.md'), lines.join('\n'));
console.log(`wrote ${path.join(outDir, 'columns.json')} and columns.md`);

'use strict';
// Completion rules reference: config.completionRules / docs/business_rules.md (v2 completionSource).

/**
 * Query-spec path: natural question -> JSON spec (model) -> deterministic SQL
 * (compiler) -> read-only result.
 *
 * The model only ever sees: the question, the last 5 turns (question + spec,
 * never results), the column dictionary, curated examples, and today's date.
 * It never sees query results, card text or comment text, and it never writes
 * SQL.
 */

const fs = require('fs');
const path = require('path');

const { dictionaryText, SOURCE_NAMES } = require('./columns');
const { validateSpec, SpecError } = require('./spec');
const { compileSpec, describeResult, FLOOR_DEFAULT } = require('./compiler');
const { complete } = require('./providers');

const ANSWER_LABEL = 'Generated from your data';

const SYSTEM_PROMPT = `You translate one question about a Planka board into a JSON query spec.
You never write SQL and you never answer the question.
Output ONLY a single JSON object. No markdown, no prose, no code fences.

Schema of the spec:
{
  "source": one of ${SOURCE_NAMES.join(' | ')},
  "select": [{"agg":"count|count_distinct|avg|min|max|sum","col":"<column>","as":"<alias>"}],
  "filters": [{"col":"<column>","op":"=|!=|<|>|<=|>=|in|is_null|not_null|like","val":<value>}],
  "group_by": ["<column>"],
  "order_by": [{"col":"<column or alias>","dir":"asc|desc"}],
  "limit": <1-200>,
  "time_range": {"col":"<datetime column>","from":"<ISO>","to":"<ISO>"},
  "interpretation": "<one short sentence saying what you filtered/grouped>"
}

Hard rules:
- Use ONLY columns in the dictionary below. Unknown columns are rejected.
- "like" is case-insensitive and fuzzy; use it for every person or card name.
- Prefer count(card_id) for card counts. When the source is assignments or completions the compiler counts distinct cards automatically.
- "open" cards: source cards or assignments, filters [{"col":"is_open","op":"=","val":true}] (trash/archive lists are excluded automatically by definition).
- "overdue": cards + is_open=true + is_overdue=true.
- "nobody assigned"/"unassigned": cards + assigned_count = 0.
- "never commented": cards + comment_count = 0.
- People: assignments.display_name or comments.display_name with op "like".
- Completions: source completions; group by display_name for per-person counts.
- Events (moves, creates, comments): source events.
- Checklists/subtasks: source checklists.
- Times are ISO 8601 UTC. Today's IST date is given; convert "today"/"yesterday"/"this week" to UTC ranges.
- If the question asks for "the most"/"the highest"/"top" one thing, order desc and set limit 1. "top 5" means limit 5.
- Activity before 2026-12-01 IST is not reportable; never produce a range before it.
- Include "conditions": list every condition in the question as {"text":"<condition>","mapped":"<filter/group/time_range column>","status":"mapped"|"unsupported"}. Mark unsupported when the dictionary cannot express it.
- If the question cannot be answered with the dictionary, return:
  {"refuse":true,"interpretation":"<why>"}
- If the question is ambiguous, return:
  {"clarify":true,"interpretation":"<one short clarifying question>","suggestions":["...","..."]}
`;

function istNow(now = new Date()) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  return `${date} ${time} IST`;
}

function loadExamples() {
  const candidates = [
    process.env.PI_EXAMPLES,
    path.join(__dirname, '..', '..', 'tests', 'examples.json'),
    path.join(__dirname, '..', 'tests', 'examples.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    } catch { /* try next */ }
  }
  return [];
}

function examplesBlock(examples) {
  return examples.slice(0, 15).map((ex, i) => {
    return `Example ${i + 1}\nQ: ${ex.question}\nA: ${JSON.stringify(ex.spec)}`;
  }).join('\n\n');
}

function historyBlock(history) {
  if (!Array.isArray(history) || !history.length) return '';
  return history.slice(-5).map((h, i) => {
    const spec = h.spec ? JSON.stringify(h.spec).slice(0, 800) : '(none)';
    return `${i + 1}. Q: ${String(h.q || '').slice(0, 200)}\n   spec: ${spec}`;
  }).join('\n');
}

function extractJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first === -1 || last === -1 || last < first) throw new Error('no_json_object');
  return JSON.parse(s.slice(first, last + 1));
}

function buildPrompt({ question, history, now, examples }) {
  const parts = [`Today in Asia/Kolkata: ${istNow(now)}`, `Question: ${question}`];
  const hb = historyBlock(history);
  if (hb) parts.push(`Previous turns (question + spec only, no results):\n${hb}`);
  parts.push(`COLUMN DICTIONARY (the only schema you may use):\n${dictionaryText()}`);
  const ex = examplesBlock(examples);
  if (ex) parts.push(`Examples:\n${ex}`);
  return parts.join('\n\n');
}

/**
 * Ask the model for a spec. Retries once with the validation error.
 * @returns {{kind:'spec'|'refuse'|'clarify', spec?:object, interpretation?:string, suggestions?:string[], provider?:string, model?:string}}
 */
async function generateSpec({ question, history = [], ai, now = new Date(), examples }) {
  const bank = examples || loadExamples();
  const basePrompt = buildPrompt({ question, history, now, examples: bank });

  let lastError = null;
  let prompt = basePrompt;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await complete(ai, { system: SYSTEM_PROMPT, prompt, timeoutMs: ai.timeoutMs || 15000 });
    let parsed;
    try {
      parsed = extractJson(res.text);
    } catch (e) {
      lastError = `invalid_json:${e.message}`;
      prompt = `${basePrompt}\n\nYour previous output was not valid JSON. Return only one JSON object.`;
      continue;
    }

    if (parsed && parsed.refuse === true) {
      return { kind: 'refuse', interpretation: String(parsed.interpretation || 'This cannot be answered from the available data.'), provider: res.provider, model: res.model };
    }
    if (parsed && parsed.clarify === true) {
      const suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions.slice(0, 3).map(String) : [];
      return { kind: 'clarify', interpretation: String(parsed.interpretation || 'Please clarify the question.'), suggestions, provider: res.provider, model: res.model };
    }

    try {
      const spec = validateSpec(parsed);
      return { kind: 'spec', spec, provider: res.provider, model: res.model };
    } catch (e) {
      lastError = e instanceof SpecError ? `${e.message}` : String(e.message || e);
      prompt = `${basePrompt}\n\nYour previous JSON was rejected: ${lastError}. Fix it and return only the JSON object.`;
    }
  }
  const err = new Error(`spec_generation_failed:${lastError || 'unknown'}`);
  throw err;
}

const ALLOWED_VIEW = /\banalytics\.v_bi_[a-z_]+\b/gi;

function assertCompiledSql(sql) {
  const s = String(sql || '').trim();
  if (!/^select\b/i.test(s)) throw new Error('compiled_sql_not_select');
  if (/;/.test(s)) throw new Error('compiled_sql_semicolon');
  if (/--|\/\*/.test(s)) throw new Error('compiled_sql_comment');
  const refs = s.match(/\b[a-z_][\w$]*\.[a-zA-Z_][\w$]*\b/gi) || [];
  for (const ref of refs) {
    const [schema] = ref.split('.');
    if (schema.toLowerCase() === 'analytics') {
      if (!ALLOWED_VIEW.test(ref) || !/analytics\.v_bi_/i.test(ref)) throw new Error(`compiled_sql_bad_view:${ref}`);
    } else if (!/^t\./i.test(ref)) {
      throw new Error(`compiled_sql_bad_ref:${ref}`);
    }
    ALLOWED_VIEW.lastIndex = 0;
  }
  return s;
}

/**
 * Compile and run a validated spec read-only.
 */
async function runSpec(pool, spec, { floorIso = FLOOR_DEFAULT, maxRows = 200 } = {}) {
  const compiled = compileSpec(spec, { floorIso });
  const safe = assertCompiledSql(compiled.sql);
  const limited = `SELECT * FROM (\n${safe}\n) AS _spec LIMIT ${Math.min(Math.max(1, maxRows), 200)}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '8000ms'");
    const result = await client.query(limited, compiled.params);
    await client.query('ROLLBACK');
    const rows = result.rows.map((r) => {
      const out = {};
      for (const f of result.fields) {
        const v = r[f.name];
        if (typeof v === 'string' && [20, 21, 23, 700, 701, 1700].includes(f.dataTypeID)) {
          const n = Number(v);
          out[f.name] = (Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) ? n : v;
        } else out[f.name] = v;
      }
      return out;
    });
    return {
      columns: result.fields.map((f) => f.name),
      rows,
      rowCount: rows.length,
      sql: safe,
      params: compiled.params,
      floorApplied: compiled.floorApplied,
    };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

/** Shape the spec-path result exactly like the existing /insights/ask payload. */
function shapeSpecAnswer({ spec, result, interpretation, provider, model }) {
  const understood = `I understood: ${interpretation || spec.interpretation}`;
  return {
    answerKind: 'generated',
    answerLabel: ANSWER_LABEL,
    understoodAs: understood,
    summary: describeResult(spec, result.rows),
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rowCount,
    sql: result.sql,
    provider,
    model,
  };
}

module.exports = {
  generateSpec,
  runSpec,
  shapeSpecAnswer,
  buildPrompt,
  extractJson,
  assertCompiledSql,
  ANSWER_LABEL,
  SYSTEM_PROMPT,
  loadExamples,
};

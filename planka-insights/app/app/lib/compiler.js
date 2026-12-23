'use strict';

/**
 * Deterministic SQL compiler for validated query specs.
 *
 * The model never writes SQL. It fills in a JSON spec; this module turns that
 * spec into parameterised SQL against the analytics BI views, always applying:
 *   - the 1 Dec 2026 reporting floor for activity sources,
 *   - the trash / archive exclusion for card-scoped sources,
 *   - distinct-card counting when a join can duplicate cards,
 *   - a hard row limit.
 */

const { SOURCES, CARD_SCOPED_SOURCES, columnMeta } = require('./columns');

const FLOOR_DEFAULT = '2026-11-30T18:30:00.000Z';
const MAX_LIMIT = 200;

function qIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/.test(name)) throw new Error(`bad_identifier:${name}`);
  return `"${name}"`;
}

function arrayCast(type) {
  if (type === 'int') return 'int[]';
  if (type === 'timestamptz') return 'timestamptz[]';
  return 'text[]';
}

function isoDay(v) {
  return String(v).slice(0, 10);
}

/**
 * @param {object} spec validated spec (see spec.js)
 * @param {{floorIso?:string}} opts
 * @returns {{sql:string, params:Array, description:string, floorApplied:string|null}}
 */
function compileSpec(spec, opts = {}) {
  const floorIso = opts.floorIso || FLOOR_DEFAULT;
  const source = spec.source;
  const meta = SOURCES[source];
  if (!meta) throw new Error(`unknown_source:${source}`);

  const params = [];
  const bind = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  // ---- SELECT
  const selectParts = [];
  const aliasExpr = new Map();
  const colExpr = new Map();
  const rawCols = [];

  for (const item of spec.select) {
    let expr;
    if (!item.agg) {
      expr = `t.${qIdent(item.col)}`;
      rawCols.push(item.col);
    } else {
      const agg = item.agg;
      const countingCards = ['assignments', 'completions'].includes(source)
        && (agg === 'count' || (agg === 'count_distinct' && item.col === 'card_id'));
      if (countingCards) {
        expr = 'count(DISTINCT t.card_id)';
      } else if (agg === 'count') {
        expr = item.col === '*' ? 'count(*)' : `count(t.${qIdent(item.col)})`;
      } else if (agg === 'count_distinct') {
        expr = `count(DISTINCT t.${qIdent(item.col)})`;
      } else {
        expr = `${agg}(t.${qIdent(item.col)})`;
      }
    }
    const alias = item.as || (item.agg ? `${item.agg}_${item.col === '*' ? 'all' : item.col}` : item.col);
    selectParts.push(`${expr} AS ${qIdent(alias)}`);
    aliasExpr.set(alias.toLowerCase(), expr);
    if (item.col !== '*') colExpr.set(item.col, expr);
  }

  // ---- WHERE
  const where = [];
  const filteredCols = new Set(spec.filters.map((f) => f.col));

  if (CARD_SCOPED_SOURCES.includes(source)) {
    if (!filteredCols.has('is_trash') && !filteredCols.has('is_archived')) {
      where.push('t.is_trash = false');
      where.push('t.is_archived = false');
    }
  }

  for (const f of spec.filters) {
    const col = `t.${qIdent(f.col)}`;
    switch (f.op) {
      case 'is_null':
        where.push(`${col} IS NULL`);
        break;
      case 'not_null':
        where.push(`${col} IS NOT NULL`);
        break;
      case 'in': {
        const type = (columnMeta(source, f.col) || {}).type || 'text';
        where.push(`${col} = ANY(${bind(f.val)}::${arrayCast(type)})`);
        break;
      }
      case 'like': {
        const raw = String(f.val || '').trim();
        const pattern = raw.includes('%') ? raw : `%${raw}%`;
        where.push(`${col} ILIKE ${bind(pattern)}`);
        break;
      }
      case '=':
      case '!=':
      case '<':
      case '>':
      case '<=':
      case '>=':
        where.push(`${col} ${f.op} ${bind(f.val)}`);
        break;
      default:
        throw new Error(`unsupported_op:${f.op}`);
    }
  }

  // ---- time range + reporting floor
  let floorApplied = null;
  if (spec.time_range) {
    const col = `t.${qIdent(spec.time_range.col)}`;
    let from = spec.time_range.from;
    if (meta.activity) {
      // Activity is never reportable before 1 Dec 2026.
      if (!from || isoDay(from) < isoDay(floorIso)) from = floorIso;
    }
    if (from) where.push(`${col} >= ${bind(from)}`);
    if (spec.time_range.to) {
      where.push(`${col} <= ${bind(spec.time_range.to)}`);
    }
    if (meta.activity) floorApplied = from || floorIso;
  } else if (meta.activity) {
    where.push(`t.occurred_at >= ${bind(floorIso)}`);
    floorApplied = floorIso;
  }

  // ---- GROUP BY
  const hasAgg = spec.select.some((s) => s.agg);
  let groupCols = [];
  if (hasAgg) {
    groupCols = [...(spec.group_by || []), ...rawCols];
  }
  groupCols = [...new Set(groupCols)];
  const groupBy = groupCols.map((c) => `t.${qIdent(c)}`);

  // ---- ORDER BY
  const orderBy = [];
  for (const o of spec.order_by || []) {
    const key = o.col.toLowerCase();
    let expr;
    if (aliasExpr.has(key)) expr = qIdent(o.col);
    else if (colExpr.has(o.col)) expr = colExpr.get(o.col);
    else expr = `t.${qIdent(o.col)}`;
    orderBy.push(`${expr} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`);
  }

  const limit = Math.min(Math.max(1, Number(spec.limit) || MAX_LIMIT), MAX_LIMIT);

  let sql = `SELECT ${selectParts.join(', ')}\nFROM ${meta.view} t`;
  if (where.length) sql += `\nWHERE ${where.join('\n  AND ')}`;
  if (groupBy.length) sql += `\nGROUP BY ${groupBy.join(', ')}`;
  if (orderBy.length) sql += `\nORDER BY ${orderBy.join(', ')}`;
  sql += `\nLIMIT ${limit}`;

  const aggLabel = spec.select.map((s) => s.as).join(', ');
  return {
    sql,
    params,
    description: `${spec.source} → ${aggLabel}${groupBy.length ? ` grouped by ${spec.group_by.join(', ')}` : ''}`,
    floorApplied,
  };
}

/** Human headline for a result set. Never invents data. */
function describeResult(spec, rows) {
  if (!Array.isArray(rows) || !rows.length) return 'No matching records.';
  if (rows.length === 1 && spec.select.length === 1) {
    const alias = spec.select[0].as;
    const v = rows[0][alias];
    if (v === null || v === undefined) return `${alias}: no value.`;
    return `${alias}: ${v}`;
  }
  // Grouped result (one label + one metric): show the values, not "N rows".
  if (spec.select.length === 2) {
    const raw = spec.select.find((s) => !s.agg);
    const metric = spec.select.find((s) => s.agg);
    if (raw && metric) {
      const fmt = (v) => (v === null || v === undefined ? '(none)' : v);
      const parts = rows.slice(0, 10).map((r) => `${fmt(r[raw.as])}: ${fmt(r[metric.as])}`);
      const more = rows.length > 10 ? ` (+${rows.length - 10} more)` : '';
      return parts.join('; ') + more;
    }
  }
  return `${rows.length} row${rows.length === 1 ? '' : 's'} returned.`;
}

module.exports = { compileSpec, describeResult, FLOOR_DEFAULT, MAX_LIMIT };

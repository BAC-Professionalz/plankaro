'use strict';

/**
 * Query-spec validation. The model returns JSON; this module is the gate.
 * Unknown fields, columns, operators, aggregates or oversized limits are
 * rejected before the compiler builds any SQL.
 */

const {
  SOURCES, AGGREGATES, OPERATORS, hasColumn, columnMeta,
} = require('./columns');

const TOP_FIELDS = new Set([
  'source', 'select', 'filters', 'group_by', 'order_by', 'limit', 'time_range', 'interpretation',
]);
const SELECT_FIELDS = new Set(['agg', 'col', 'as']);
const FILTER_FIELDS = new Set(['col', 'op', 'val']);
const ORDER_FIELDS = new Set(['col', 'dir']);
const TIME_FIELDS = new Set(['col', 'from', 'to']);

class SpecError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'SpecError';
    this.detail = detail || null;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertKeys(obj, allowed, where) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new SpecError(`unknown_field:${where}.${k}`);
  }
}

function checkCol(source, col, where) {
  if (!hasColumn(source, col)) throw new SpecError(`unknown_column:${where}.${col}`);
  return columnMeta(source, col);
}

function checkIso(v, where) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)) {
    throw new SpecError(`bad_datetime:${where}`);
  }
  return v;
}

function checkValue(meta, op, val, where) {
  if (op === 'is_null' || op === 'not_null') return;
  if (val === undefined || val === null) throw new SpecError(`missing_value:${where}`);

  if (op === 'in') {
    if (!Array.isArray(val) || !val.length) throw new SpecError(`bad_in_list:${where}`);
    if (val.length > 100) throw new SpecError(`in_list_too_long:${where}`);
    return;
  }
  if (op === 'like') {
    if (typeof val !== 'string' || !val.trim()) throw new SpecError(`bad_like_value:${where}`);
    if (val.length > 120) throw new SpecError(`like_value_too_long:${where}`);
    return;
  }
  if (meta.type === 'bool') {
    if (typeof val !== 'boolean') throw new SpecError(`expected_boolean:${where}`);
    return;
  }
  if (meta.type === 'int') {
    const n = Number(val);
    if (!Number.isFinite(n)) throw new SpecError(`expected_number:${where}`);
    return;
  }
  if (meta.type === 'timestamptz') {
    checkIso(String(val), where);
    return;
  }
  if (typeof val !== 'string' && typeof val !== 'number') throw new SpecError(`bad_value:${where}`);
}

/**
 * Validate and normalise a spec. Returns a frozen copy with defaults filled in.
 * @throws {SpecError}
 */
function validateSpec(raw) {
  if (!isPlainObject(raw)) throw new SpecError('spec_must_be_object');
  assertKeys(raw, TOP_FIELDS, 'spec');

  const source = String(raw.source || '');
  if (!SOURCES[source]) throw new SpecError(`unknown_source:${source || '(missing)'}`);

  if (!Array.isArray(raw.select) || raw.select.length < 1 || raw.select.length > 8) {
    throw new SpecError('select_must_be_1_to_8_items');
  }
  const select = raw.select.map((item, i) => {
    if (!isPlainObject(item)) throw new SpecError(`bad_select_item:${i}`);
    assertKeys(item, SELECT_FIELDS, `select[${i}]`);
    const aggRaw = item.agg === undefined || item.agg === null ? '' : String(item.agg).toLowerCase();
    const agg = aggRaw || null;
    const col = String(item.col || '');

    if (agg === null) {
      // Raw column selection (listing rows). Only real dictionary columns.
      if (!col || col === '*') throw new SpecError(`raw_select_requires_column:select[${i}]`);
      checkCol(source, col, `select[${i}]`);
      const alias = item.as === undefined ? null : String(item.as);
      if (alias !== null && !/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/.test(alias)) throw new SpecError(`bad_alias:${alias}`);
      return { agg: null, col, as: alias || col };
    }

    if (!AGGREGATES.includes(agg)) throw new SpecError(`unknown_agg:select[${i}]`);
    if (col !== '*') {
      const meta = checkCol(source, col, `select[${i}]`);
      const allowed = meta.aggs || [];
      if (!['count', 'count_distinct'].includes(agg) && !allowed.includes(agg)) {
        throw new SpecError(`agg_not_allowed:${agg}:${col}`);
      }
    } else if (agg !== 'count') {
      throw new SpecError(`wildcard_only_for_count:select[${i}]`);
    }
    const as = item.as === undefined ? null : String(item.as);
    if (as !== null && !/^[a-zA-Z_][a-zA-Z0-9_]{0,40}$/.test(as)) throw new SpecError(`bad_alias:${as}`);
    return { agg, col, as: as || (col === '*' ? 'count' : `${agg}_${col}`) };
  });

  // Mixing raw columns with aggregates needs a group-by; the compiler adds the
  // raw columns automatically, so nothing is required here.
  const hasAgg = select.some((s) => s.agg);
  if (!hasAgg && raw.group_by !== undefined) {
    throw new SpecError('group_by_without_aggregate');
  }

  const filters = (raw.filters === undefined ? [] : raw.filters);
  if (!Array.isArray(filters) || filters.length > 12) throw new SpecError('bad_filters');
  const normFilters = filters.map((f, i) => {
    if (!isPlainObject(f)) throw new SpecError(`bad_filter:${i}`);
    assertKeys(f, FILTER_FIELDS, `filters[${i}]`);
    const col = String(f.col || '');
    const meta = checkCol(source, col, `filters[${i}]`);
    const op = String(f.op || '');
    if (!OPERATORS.includes(op)) throw new SpecError(`unknown_op:${op}`);
    if (!meta.ops.includes(op)) throw new SpecError(`op_not_allowed:${op}:${col}`);
    checkValue(meta, op, f.val, `filters[${i}]`);
    return { col, op, val: f.val };
  });

  const groupBy = (raw.group_by === undefined ? [] : raw.group_by);
  if (!Array.isArray(groupBy) || groupBy.length > 8) throw new SpecError('bad_group_by');
  const normGroup = groupBy.map((col, i) => {
    const c = String(col || '');
    checkCol(source, c, `group_by[${i}]`);
    return c;
  });

  const orderBy = (raw.order_by === undefined ? [] : raw.order_by);
  if (!Array.isArray(orderBy) || orderBy.length > 4) throw new SpecError('bad_order_by');
  const normOrder = orderBy.map((o, i) => {
    if (!isPlainObject(o)) throw new SpecError(`bad_order_item:${i}`);
    assertKeys(o, ORDER_FIELDS, `order_by[${i}]`);
    const col = String(o.col || '');
    if (col !== '*' && !hasColumn(source, col)) throw new SpecError(`unknown_order_column:${col}`);
    const dir = String(o.dir || 'asc').toLowerCase();
    if (!['asc', 'desc'].includes(dir)) throw new SpecError(`bad_order_dir:${dir}`);
    return { col, dir };
  });

  let limit = 200;
  if (raw.limit !== undefined) {
    const n = Number(raw.limit);
    if (!Number.isInteger(n) || n < 1 || n > 200) throw new SpecError('bad_limit');
    limit = n;
  }

  let timeRange = null;
  if (raw.time_range !== undefined && raw.time_range !== null) {
    if (!isPlainObject(raw.time_range)) throw new SpecError('bad_time_range');
    assertKeys(raw.time_range, TIME_FIELDS, 'time_range');
    const col = String(raw.time_range.col || '');
    const meta = checkCol(source, col, 'time_range');
    if (meta.type !== 'timestamptz') throw new SpecError(`time_range_must_be_datetime:${col}`);
    const from = raw.time_range.from === undefined ? null : checkIso(String(raw.time_range.from), 'time_range.from');
    const to = raw.time_range.to === undefined ? null : checkIso(String(raw.time_range.to), 'time_range.to');
    if (!from && !to) throw new SpecError('time_range_empty');
    if (from && to && String(from).slice(0, 10) > String(to).slice(0, 10)) throw new SpecError('time_range_inverted');
    timeRange = { col, from, to };
  }

  if (typeof raw.interpretation !== 'string' || !raw.interpretation.trim()) {
    throw new SpecError('missing_interpretation');
  }
  const interpretation = raw.interpretation.trim().slice(0, 300);

  const conditions = Array.isArray(raw.conditions)
    ? raw.conditions.slice(0, 12).map((c) => {
        if (!isPlainObject(c)) throw new SpecError('bad_condition');
        const text = typeof c.text === 'string' ? c.text.trim().slice(0, 160) : '';
        const mapped = typeof c.mapped === 'string' ? c.mapped.trim().slice(0, 160) : '';
        const status = ['mapped', 'unsupported'].includes(c.status) ? c.status : 'mapped';
        if (!text) throw new SpecError('bad_condition_text');
        return { text, mapped, status };
      })
    : null;

  return { source, select, filters: normFilters, group_by: normGroup, order_by: normOrder, limit, time_range: timeRange, conditions, interpretation };
}

module.exports = { validateSpec, SpecError };

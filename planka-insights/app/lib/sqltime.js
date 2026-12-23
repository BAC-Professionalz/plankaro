'use strict';

/**
 * Canonical SQL time helpers. Keep ALL SQL timezone conversions here.
 *
 * Planka stores many timestamps as timestamp WITHOUT time zone but the values
 * are UTC (confirmed by Part 1 audit). Converting such a naive UTC value to
 * IST requires: (col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata'.
 * Applying AT TIME ZONE 'Asia/Kolkata' directly to a naive timestamp treats it
 * as IST local time and shifts the wrong way (-11h display bug).
 *
 * For timestamptz columns (analytics.v_events.occurred_at, effective_created_at,
 * v_completion_events.occurred_at, v_bi_cards.completed_at/effective_created_at)
 * use timestamptzToIst().
 */
const IST_ZONE = 'Asia/Kolkata';

function naiveUtcToIst(expr) {
  return "((" + expr + ") AT TIME ZONE 'UTC') AT TIME ZONE '" + IST_ZONE + "'";
}

function timestamptzToIst(expr) {
  return "((" + expr + ") AT TIME ZONE '" + IST_ZONE + "')";
}

/** Naive-UTC timestamp compared as timestamptz (session-tz independent). */
function naiveUtcAsTimestamptz(expr) {
  return "((" + expr + ") AT TIME ZONE 'UTC')";
}

module.exports = { IST_ZONE, naiveUtcToIst, timestamptzToIst, naiveUtcAsTimestamptz };

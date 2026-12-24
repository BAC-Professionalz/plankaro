'use strict';

/**
 * Period handling. Relative periods are interpreted in Asia/Kolkata (IST)
 * because users are in India, then converted to UTC half-open ranges [from,to).
 * Planka stores timestamps in UTC.
 */

const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3,
  april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sep: 9, sept: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

const iso = (date) => date.toISOString();

function partsInTz(now, tz = TZ) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = fmt.formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function tzMidnightUtc(year, month, day, tz = TZ) {
  // IST has no DST; fixed offset is safe and simple. For other tz, fallback.
  if (tz === 'Asia/Kolkata') return new Date(Date.UTC(year, month - 1, day) - IST_OFFSET_MS);
  // Generic fallback: approximate by probing. Good enough for non-IST if ever used.
  const guess = new Date(Date.UTC(year, month - 1, day));
  const p = partsInTz(guess, tz);
  const want = Date.UTC(year, month - 1, day);
  const got = Date.UTC(p.year, p.month - 1, p.day);
  return new Date(guess.getTime() + (want - got));
}

function dayStart(now, tz = TZ) {
  const p = partsInTz(now, tz);
  return tzMidnightUtc(p.year, p.month, p.day, tz);
}

function monthRange(year, month, tz = TZ) {
  const from = tzMidnightUtc(year, month, 1, tz);
  const nextMonth = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  const to = tzMidnightUtc(nextMonth.year, nextMonth.month, 1, tz);
  return { from: iso(from), to: iso(to) };
}

function quarterOf(now = new Date(), tz = TZ) {
  const p = partsInTz(now, tz);
  return { year: p.year, quarter: Math.floor((p.month - 1) / 3) + 1 };
}

function quarterRange(year, quarter, tz = TZ) {
  const q = Math.min(4, Math.max(1, Number(quarter) || 1));
  const from = tzMidnightUtc(year, (q - 1) * 3 + 1, 1, tz);
  const to = tzMidnightUtc(year, q * 3 + 1, 1, tz);
  return { from: iso(from), to: iso(to) };
}

function currentMonthRange(now = new Date(), tz = TZ) {
  const p = partsInTz(now, tz);
  return monthRange(p.year, p.month, tz);
}

function currentQuarterRange(now = new Date(), tz = TZ) {
  const q = quarterOf(now, tz);
  return quarterRange(q.year, q.quarter, tz);
}

function resolvePeriod(name, now = new Date(), tz = TZ) {
  const key = String(name || '').toLowerCase().replace(/[\s-]+/g, '_');

  switch (key) {
    case 'today': {
      const from = dayStart(now, tz);
      const p = partsInTz(now, tz);
      const to = tzMidnightUtc(p.year, p.month, p.day + 1, tz);
      return { from: iso(from), to: iso(to) };
    }
    case 'yesterday': {
      const p = partsInTz(now, tz);
      const to = tzMidnightUtc(p.year, p.month, p.day, tz);
      const from = tzMidnightUtc(p.year, p.month, p.day - 1, tz);
      return { from: iso(from), to: iso(to) };
    }
    case 'this_week': {
      const p = partsInTz(now, tz);
      const start = tzMidnightUtc(p.year, p.month, p.day, tz);
      const dow = (start.getUTCDay() + 6) % 7; // Monday=0 based on UTC day is wrong for IST boundary; compute from IST date
      // Better: use IST calendar day of week
      const istDay = new Date(start.getTime() + IST_OFFSET_MS).getUTCDay();
      const dowIst = (istDay + 6) % 7;
      const from = new Date(start.getTime() - dowIst * 86400000);
      const to = new Date(from.getTime() + 7 * 86400000);
      return { from: iso(from), to: iso(to) };
    }
    case 'last_week': {
      const thisWeek = resolvePeriod('this_week', now, tz);
      const to = new Date(thisWeek.from);
      const from = new Date(to.getTime() - 7 * 86400000);
      return { from: iso(from), to: iso(to) };
    }
    case 'this_month': {
      const p = partsInTz(now, tz);
      return monthRange(p.year, p.month, tz);
    }
    case 'last_month': {
      const p = partsInTz(now, tz);
      const prev = p.month === 1 ? { year: p.year - 1, month: 12 } : { year: p.year, month: p.month - 1 };
      return monthRange(prev.year, prev.month, tz);
    }
    case 'this_quarter': {
      const p = partsInTz(now, tz);
      const q = Math.floor((p.month - 1) / 3);
      const from = tzMidnightUtc(p.year, q * 3 + 1, 1, tz);
      const to = tzMidnightUtc(p.year, q * 3 + 4, 1, tz);
      return { from: iso(from), to: iso(to) };
    }
    case 'last_quarter': {
      const p = partsInTz(now, tz);
      const q = Math.floor((p.month - 1) / 3) - 1;
      const year = q < 0 ? p.year - 1 : p.year;
      const qq = ((q % 4) + 4) % 4;
      const from = tzMidnightUtc(year, qq * 3 + 1, 1, tz);
      const to = tzMidnightUtc(year, qq * 3 + 4, 1, tz);
      return { from: iso(from), to: iso(to) };
    }
    case 'this_year': {
      const p = partsInTz(now, tz);
      return { from: iso(tzMidnightUtc(p.year, 1, 1, tz)), to: iso(tzMidnightUtc(p.year + 1, 1, 1, tz)) };
    }
    case 'last_year': {
      const p = partsInTz(now, tz);
      return { from: iso(tzMidnightUtc(p.year - 1, 1, 1, tz)), to: iso(tzMidnightUtc(p.year, 1, 1, tz)) };
    }
    case 'all':
    case 'all_time':
    case '':
      return { from: null, to: null };
    default:
      return null;
  }
}

function parsePeriodMention(text, now = new Date(), tz = TZ) {
  const lower = String(text || '').toLowerCase();

  const rel = /(?:last|past)\s+(\d{1,3})\s+days?/.exec(lower);
  if (rel) {
    const days = Math.min(365, Math.max(1, Number(rel[1])));
    const p = partsInTz(now, tz);
    const to = tzMidnightUtc(p.year, p.month, p.day + 1, tz);
    const from = new Date(to.getTime() - days * 86400000);
    return { from: iso(from), to: iso(to) };
  }

  const quarter = /\bq([1-4])\b(?:\s*(\d{4}))?/.exec(lower);
  if (quarter) {
    const q = Number(quarter[1]);
    const p = partsInTz(now, tz);
    const year = quarter[2] ? Number(quarter[2]) : p.year;
    return {
      from: iso(tzMidnightUtc(year, (q - 1) * 3 + 1, 1, tz)),
      to: iso(tzMidnightUtc(year, q * 3 + 1, 1, tz)),
    };
  }

  const explicit = /(\d{4})-(\d{2})-(\d{2})\s*(?:to|until|\.\.)\s*(\d{4})-(\d{2})-(\d{2})/.exec(lower);
  if (explicit) {
    return {
      from: iso(tzMidnightUtc(+explicit[1], +explicit[2], +explicit[3], tz)),
      to: iso(tzMidnightUtc(+explicit[4], +explicit[5], +explicit[6] + 1, tz)),
    };
  }

  const monthWord = new RegExp(`\\b(${Object.keys(MONTHS).join('|')})\\b(?:\\s+(\\d{4}))?`).exec(lower);
  if (monthWord) {
    const month = MONTHS[monthWord[1]];
    const p = partsInTz(now, tz);
    const year = monthWord[2] ? Number(monthWord[2]) : p.year;
    return monthRange(year, month, tz);
  }

  for (const word of ['today', 'yesterday', 'this week', 'last week', 'this month', 'last month', 'this quarter', 'last quarter', 'this year', 'last year']) {
    if (lower.includes(word)) return resolvePeriod(word, now, tz);
  }

  return null;
}

function sanitiseRange(from, to, now = new Date()) {
  const parse = (value) => {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  let f = parse(from);
  let t = parse(to);
  if (f && t && f >= t) return null;
  if (t && t > now) t = new Date(now.getTime());
  if (f && f.getUTCFullYear() < 2000) return null;
  return { from: f ? iso(f) : null, to: t ? iso(t) : null };
}

module.exports = {
  resolvePeriod, parsePeriodMention, sanitiseRange, MONTHS, TZ,
  quarterOf, quarterRange, currentMonthRange, currentQuarterRange,
};

'use strict';

/**
 * Hard reporting floor.
 *
 * One value (config.cutoffTrelloToPlanka) is shared by the intent router, the
 * certified SQL, the ad-hoc SQL validator and the AI prompts. Activity before
 * this instant is never reported; current-state answers still describe today's
 * board (including cards imported from Trello).
 */

const FLOOR_DEFAULT = '2026-12-01T00:00:00+05:30';

// Intents whose answer is derived from historical events (created/completed/
// moved/commented/assigned/checklist activity) over a period.
const ACTIVITY_INTENTS = new Set([
  // completions
  'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11',
  // comments
  'C1', 'C2', 'C3', 'C4', 'C5', 'C6',
  // creation / assignment
  'D1', 'D2', 'D3', 'D5', 'D7',
  // checklists
  'E1', 'E2', 'E3', 'E4',
  // free-form reports
  'F1', 'F2', 'F3', 'F4',
  // performance reports
  'R1', 'R2', 'R3',
]);

// Intents that describe the current board; no historical activity range.
const CURRENT_STATE_INTENTS = new Set([
  'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'A13',
  'D4', 'D6', 'G1', 'G2', 'G3', 'G4', 'G5', 'T1',
]);

const ACTIVITY_QUESTION_RE =
  /(complet|finish|done\b|created|added|made|new\s+cards?|moved|move\b|comment|assign|activity|worked\s+on|checklist|closed)/i;

function getFloor(config) {
  const raw = config && (config.cutoffTrelloToPlanka || config.reportingFloor)
    ? String(config.cutoffTrelloToPlanka || config.reportingFloor)
    : FLOOR_DEFAULT;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date(FLOOR_DEFAULT) : d;
}

function floorIso(config) {
  return getFloor(config).toISOString();
}

function floorLabel(config) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
    }).format(getFloor(config));
  } catch {
    return '1 Dec 2026';
  }
}

function isActivityIntent(id) {
  return ACTIVITY_INTENTS.has(String(id || ''));
}

function isCurrentStateIntent(id) {
  return CURRENT_STATE_INTENTS.has(String(id || ''));
}

function isActivityQuestion(question) {
  return ACTIVITY_QUESTION_RE.test(String(question || ''));
}

/**
 * Classify a requested [from, to) range against the floor.
 *  - 'pre'      : entirely before the floor (must be refused)
 *  - 'straddle' : starts before the floor and ends after it / is open-ended
 *  - 'post'     : starts on/after the floor
 *  - 'none'     : no period given (caller decides the default)
 */
function classifyRange(from, to, floor) {
  const f = from ? new Date(from) : null;
  const t = to ? new Date(to) : null;
  const fMs = f && !Number.isNaN(f.getTime()) ? f.getTime() : null;
  const tMs = t && !Number.isNaN(t.getTime()) ? t.getTime() : null;
  const floorMs = floor.getTime();

  if (tMs !== null && tMs <= floorMs) return 'pre';
  if (fMs !== null && fMs < floorMs) return 'straddle';
  if (fMs === null && tMs !== null) return 'straddle'; // open start before floor
  if (fMs === null && tMs === null) return 'none';
  return 'post';
}

function refusalText(config) {
  return `Reporting starts on ${floorLabel(config)}. I can't answer about earlier periods.`;
}

module.exports = {
  FLOOR_DEFAULT,
  ACTIVITY_INTENTS,
  CURRENT_STATE_INTENTS,
  getFloor,
  floorIso,
  floorLabel,
  isActivityIntent,
  isCurrentStateIntent,
  isActivityQuestion,
  classifyRange,
  refusalText,
};

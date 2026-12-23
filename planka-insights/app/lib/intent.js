'use strict';

const { catalog } = require('./catalog');
const { parsePeriodMention, resolvePeriod, sanitiseRange } = require('./period');
const { FLOOR_DEFAULT, floorLabel, floorIso: floorIsoFor } = require('./floor');
const { dataGuide } = require('./dataguide');

const REPORTING_FLOOR_ISO = FLOOR_DEFAULT;
const REPORTING_FLOOR_LABEL = floorLabel({ cutoffTrelloToPlanka: FLOOR_DEFAULT });

// --------------------------------------------------------------- keyword mode
// Deterministic, offline, zero cost. It is the default and the fallback.

// Ordered most-specific first: the first rule that matches wins.
const RULES = [
  // ---- about the data / people
  { id: 'G1', re: /(how far back|coverage|how old|data start|earliest|history (from|start))/i },
  { id: 'G2', re: /(reconcil|data quality|how reliable|accuracy|duplicates?\b)/i },
  { id: 'G5', re: /(how many projects|projects? (are|in) planka|list projects|all projects)/i },
  { id: 'G4', re: /(how many boards|boards? (are|in) planka|list boards|all boards)/i },
  { id: 'G3', re: /(how many (users|people|ppl|members|folks)|users? (are|in) planka|team members?|who (are|is) (in|on) planka|list users|all users|active users|planka users)/i },

  // ---- board comparison must beat "month by month"
  { id: 'F3', re: /(compare boards|board comparison|boards side by side|compare (the )?boards?)/i },

  // ---- cycle time / reopened
  { id: 'B8', re: /(cycle time|doing to done|how long (does|do) .* take|average time)/i },
  { id: 'B7', re: /(reopened|re-open|moved back out)/i },

  // ---- checklists (before the generic "most" rules)
  { id: 'E4', re: /(outstanding|checklist.*(still open|left|open|remaining)|still open.*(checklist|items?))/i },
  { id: 'E3', re: /(who completed (the )?most checklist|top checklist|most checklist items)/i },
  { id: 'E2', re: /(checklist (rate|progress|percent|completion (rate|percent))|how complete)/i },
  { id: 'E1', re: /(checklist items?|subtasks?|todo items?|to-do items?)/i },

  // ---- comments
  { id: 'C3', re: /(who commented (the )?most|top commenter|most comments by)/i },
  { id: 'C4', re: /(comment text|show .*comments?$|what did .* comment|comments? (with|including) (the )?text)/i },
  { id: 'C5', re: /(which cards .*comment|comments? per card|most commented card)/i },
  { id: 'C6', re: /(comment trend|comments? (per|each) month)/i },
  { id: 'C2', re: /(different cards .*comment|distinct cards .*comment|how many cards did .* comment)/i },
  { id: 'C1', re: /(how many comments|comments? (per|by) (person|user)|comment[/ -]?activity (count )?(per|by) (person|user)|(per|by) (person|user).*comment[/ -]?activity)/i },

  // ---- creation and assignment (before the completion "most" rules)
  { id: 'D7', re: /(cards? (created|added|made|new)(\s+.*)?(today|this week|last week|this month|since|yesterday)|((created|added|new) cards?).*(today|this week|last week|since|yesterday)|how many (new )?cards? (were )?(created|added) (today|this week|since|yesterday)|\b(which|what|show|list)\b.*\bcards?\b.*\b(created|added|made)\b.*\b(today|yesterday|this week|last week|this month)\b|\bcards?\b.*\b(created|added|made)\b.*\b(today|yesterday|this week|last week|this month)\b)/i },
  { id: 'D2', re: /(top creator)/i },
  { id: 'D1', re: /(who created (the )?most(?!\s+recently)|created per (person|user)|who created how many|how many cards? did .* create|cards? created by (each|every|all)\b)/i },
  { id: 'D3', re: /(cards? created (per|each) month|creation trend|how many cards were created each)/i },
  { id: 'D5', re: /(assignment changes?|assign(ed|ments?)? (and|or) unassign|how many times .*assign)/i },
  { id: 'D6', re: /(daily tasks?.*auto[- ]?mov|auto[- ]?mov(ed|es)?.*daily tasks?|daily .*auto[- ]?mov|which daily tasks got auto[- ]?mov|auto[- ]?moved? by daily script|daily script)/i },
  { id: 'D9', re: /(first|1st|oldest|earliest).*(latest|newest|most recent|last)|(latest|newest|most recent|last).*(first|1st|oldest|earliest)|oldest and newest|newest and oldest|first and latest|latest and first|which .* (first|1st).* which .* latest/i },
  { id: 'F4', re: /(latest|most recent|recent|last)\s+(update|activity|change|movement|event)s?\b.*(board|planka)?|\b(last|latest)\s+board\s+update\b|last activity on the board/i },
  { id: 'D8', re: /(latest|newest|most recent|last created|recently created|just created)\b.*\b(card|task|ticket)\b|\b(card|task|ticket)\b.*(latest|newest|most recent|last created|recently created|just created)\b/i },
  { id: 'A4', re: /(nobody (is )?assigned|no one (is )?assigned|cards? (that|with) nobody|unassigned cards?)/i },
  { id: 'T1', re: /\bwho(?:'s| is)?\s+(?:working|assigned)\s+(?:on|to)\s+(?:the\s+)?(?:[a-z0-9][\w .'-]{1,60}?\s+)?(?:card|ticket|task|issue|item)\b/i },
  { id: 'T1', re: /^(?!(?:show|list|get|give|see|view|all|any|my|the|recent|latest|what|which|how|who|when|where|why|is|are|do|does|did|can|could|tell|find|search)\b)(.{3,120}?)\s+(?:comments?|comment\s+history)\s*\??$/i },
  { id: 'D4', re: /(who is assigned|assigned to|assignments? (right now|currently))/i },

  // ---- certified performance reports (must beat generic completion rules)
  { id: 'R3', re: /(mvp|best performer|top performer)\b.*(quarter|month|this month|this quarter|last month|last quarter)?|top\s*(3|three)\b.*(complet|task|performer|perform)|who (completed|finished) the most (this|last) quarter/i },
  { id: 'R2', re: /(quarterly (performance )?report|per[- ]user completion(s)? (this|last|for the) quarter|tasks? completed per (user|person) (this|last) quarter|completion(s)? (per|by) (user|person).*(this|last) quarter|quarter.*monthly breakdown|monthly breakdown.*quarter)/i },
  { id: 'R1', re: /(monthly (performance )?report|tasks? completed per (user|person) this month|completed per (user|person) this month|per[- ]user completion(s)? (this|for the) month|who completed (the )?most (this|last) month)/i },

  // ---- explicit card lookup (must beat completion keywords like "done/completed" in card titles)
  { id: 'T1', re: /\b(tell me about|details? (?:of|for|about)|status of|what'?s the status of|comments?\s+(?:on|for|about|of|from|in)|history (?:of|for)|movement history|ticket details|card details|ticket lookup|lookup ticket|card lookup|lookup card|show (?:me )?(?:the )?ticket)\b/i },

  // ---- completed work
  { id: 'B10', re: /(mover and assignee|both mover|both assigned|who moved and who was assigned)/i },
  { id: 'B9', re: /(who moved .* to done|moved (cards? )?to done|moved by|moved cards? by|who moved cards?)/i },
  { id: 'B3', re: /(who (completed|finished|did|got) (the )?most|top (completer|performer)|most (tasks|cards|work|done) (in|by|this|last)|best performer)/i },
  { id: 'B6', re: /(completed into|which list .*completed|done or daily)/i },
  { id: 'B5', re: /(month by month|per month per|month.*who|who.*month)/i },
  { id: 'B4', re: /(completion trend|completed (per|each) month|trend.*complet)/i },
  { id: 'B11', re: /(how many|how much|total|count).*(tasks?|cards?|work items?).*(done|completed|finished)|(tasks?|cards?|work items?).*(done|completed|finished).*(how many|how much|total|count)|^(how many|how much) (tasks?|cards?) (are |were )?(done|completed|finished)\??$|total (tasks?|cards?) (done|completed|finished)|(how many|how much) (tasks?|cards?) (done|completed|finished)/i },
  { id: 'B2', re: /(per person|each person|by (person|user|assignee)|everyone).*(complet|done|finish)|(complet|done|finish).*(per person|each person|by (person|user|assignee)|everyone)/i },
  { id: 'B1', re: /how many (tasks?|cards?) (were |was )?(completed|done|finished)(?!.*(per person|each person|by each|by person|by user|everyone|assigned to|by assignee))/i },
  { id: 'B2', re: /(how many (tasks?|cards?) (did|were) (each|everyone|people)|completed per (person|user)|completions? by (person|user)|tasks? completed by each|completed .* by (assignee|assigned))/i },
  { id: 'B1', re: /(which cards (were )?completed|list .*completed|completed cards?|cards? completed|tasks? (?:completed|complete|done|finished)(?:\b|$)|(?:completed|complete|done|finished) (?:tasks?|cards?)|completed (yesterday|today|this week|last week|last month|this month|in )|what got done|what was done|got done (today|yesterday|this week))/i },

  // ---- ticket lookup (Phase 7) - before generic find-card
  { id: 'T1', re: /(ticket lookup|lookup ticket|card lookup|lookup card|show (me )?(the )?ticket|ticket details|card details|details of|comments? (?:on|for|about|of|from|in)|what (?:did|was) (?:people |someone |anyone )?(?:say|said|comment|commented) (?:on|about|for|in)|history (of|for) (card|ticket)?|movement history|tell me about|what'?s the status of|status of)/i },

  // ---- current state
  { id: 'A5', re: /\boverdue\b|past (its|their) due|\blate\b|\boverdue tasks?\b|running late/i },
  { id: 'A11', re: /(active\s+(cards?\s+)?vs\s+archived|archived\s+vs\s+active|total\s+active|how many.*active.*archived|how many cards.*total.*archived|total.*cards.*archived|how many.*archived.*total|total.*and.*archived)/i },
  { id: 'A7', re: /\barchive[ds]?\b/i },
  { id: 'A4', re: /(unassigned|not assigned|nobody (is )?assigned|no assignee|without (an )?assignee|no one assigned|nobody picked up|not picked up)/i },
  { id: 'A12', re: /(on hold|on-hold|hold tasks|cards? on hold|what is on hold|stuck on hold|blocked on hold)/i },
  { id: 'A6', re: /(stuck|sitting in|in a list (for|longer)|longer than \d+ days?|more than \d+ days?)/i },
  { id: 'A8', re: /(no activity|quiet|inactive|untouched|stale)/i },
  { id: 'A1', re: /(in each list|per list|each list|cards in (the )?lists?|list breakdown|how many .*cards?.* (in|per) (each )?list)/i },
  { id: 'A3', re: /(open cards? (does|do|per|each)|how many open cards|open cards? (each|per) person)/i },
  { id: 'D8', re: /(latest|newest|most recent|last created|recently created|just created)\b.*\b(card|task|ticket)\b|\b(card|task|ticket)\b.*(latest|newest|most recent|last created|recently created|just created)\b|^(only the latest|latest one|just the latest|show the latest|latest card|newest card|latest task|newest task)$/i },
  { id: 'D4', re: /(who is working on (which|what) tasks?|who('?s| is) working on what|working on which task|working on what tasks?|what tasks? .* working on|who is assigned to what)/i },
  { id: 'A13', re: /(what is each person working on now|working on now\b|workin(?:g)? on\s+(?:stuff|things|what)\b|what .* working on right now|currently working on now|what is \w+ working on(?: now| right now)?\b|(cards?|tasks?) (currently )?in doing|currently in doing|in doing (right now|now)|who(?:'?s| is) doing what|what(?:'?s| is) everyone doing|what are people working on|who is doing which)/i },
  { id: 'D4', re: /(currently working on|working on what|working on which)/i },
  { id: 'A9', re: /(workload|busy|busiest|load per)/i },
  { id: 'A10', re: /(find (the )?card|search|where is the card|look up)/i },
  { id: 'A11', re: /(how many cards in total|total cards|cards? total|total number of cards|how many cards are there|active (cards? )?vs archived|archived vs active|total active)/i },
  { id: 'A12', re: /(on hold|on-hold|hold tasks|cards? on hold|what is on hold)/i },
  { id: 'A2', re: /(board summary|summary of (the|every|all) board|overview|snapshot|status update)/i },

  // ---- reports ("every board" before the generic "report for")
  { id: 'F2', re: /(full report for (every|all)|report for (every|all) boards?|every board)/i },
  { id: 'F4', re: /(timeline|everything .* did|activity (log|history) for|what happened|what went on|what('?s| is) going on|what('?s| is) happening|catch me up|any updates|what changed|what('?s| is) new)/i },
  { id: 'F1', re: /(full report|report for|summary for|everything about|monthly report)/i },
];

const COMPLETION_INTENTS = new Set(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11']);

/** Every string a person might type to mean this row: the full value, and its first word. */
function needlesFor(item, fields) {
  const out = [];

  for (const field of fields) {
    const value = item[field];
    if (!value) continue;

    const full = String(value).toLowerCase().trim();
    if (full.length >= 3) out.push(full);

    // "Ashish AK" -> "ashish", so someone can just type the first name.
    // Four characters minimum keeps short usernames from matching common words.
    const first = full.split(/\s+/)[0];
    if (first.length >= 4 && first !== full) out.push(first);
  }

  return out;
}

function findNamed(question, items, fields) {
  const lower = question.toLowerCase();
  let best = null;

  for (const item of items) {
    for (const needle of needlesFor(item, fields)) {
      if (lower.includes(needle)) {
        if (!best || needle.length > best.length) best = { item, length: needle.length };
      }
    }
  }

  return best ? best.item : null;
}

// The keyword brain is regex-based, so a single transposed letter used to send
// a simple comment question ("commnets on ...") to the expensive AI fallback,
// which then failed with a generic clarification. Normalise the handful of
// common misspellings that actually show up in chat before matching.
const COMMENT_TYPO_FORMS = new Set([
  'coment', 'coments', 'commnet', 'commnets', 'comemnt', 'comemnts',
  'commment', 'commments', 'commet', 'commets', 'comnent', 'comnents',
  'cmment', 'cmments', 'cooment', 'cooments', 'commeent', 'commeents',
  'commentt', 'commentts', 'comnet', 'comnets', 'comentt', 'comentts',
  'commentes', 'commente',
]);

const DUPLICATE_TYPO_FORMS = new Set([
  'dupicat', 'dupicats', 'dupicate', 'dupicates', 'duplicat', 'duplicats',
  'duplicte', 'duplictes', 'dupliactes', 'duplciates', 'dulicates',
  'dupliicates', 'duplicattes', 'duplicatess',
]);

function normalizeTypos(question) {
  let out = String(question || '');
  // Common glued chat form: "give mecommnets..." / "show mecomments..."
  out = out.replace(/\b(me)(c[omentcs]+)\b/gi, (m, me, rest) => {
    const r = rest.toLowerCase();
    if (/^c[omentsc]{3,}s?$/.test(r) && (r.includes('com') || r.includes('cmn') || r.includes('co'))) return me + ' ' + (r.endsWith('s') ? 'comments' : 'comment');
    return m;
  });
  // Common typos
  out = out.replace(/\bwhoich\b/gi, 'which');
  out = out.replace(/\bwhcih\b/gi, 'which');
  out = out.replace(/\brealted\b/gi, 'related');
  out = out.replace(/\breleated\b/gi, 'related');
  return out.replace(/\b[a-z]+\b/gi, (word) => {
    const lower = word.toLowerCase();
    if (COMMENT_TYPO_FORMS.has(lower)) {
      return lower.endsWith('s') ? 'comments' : 'comment';
    }
    if (DUPLICATE_TYPO_FORMS.has(lower)) {
      return lower.endsWith('s') ? 'duplicates' : 'duplicate';
    }
    // Fuzzy catch for comment typos not in the short list (e.g. commenst, cmooments)
    if (/^c[om]{1,3}e*n+t+s?$/.test(lower) && lower !== 'comment' && lower !== 'comments') {
      return lower.endsWith('s') ? 'comments' : 'comment';
    }
    return word;
  });
}

// Strip the generic noun people append to a lookup ("... card", "... ticket")
// so the ILIKE lookup matches the real card name.
function cleanSearchTextInfo(raw) {
  let text = String(raw || '').trim();
  text = text.replace(/^["']+|["']+$/g, '').trim();
  text = text.replace(/[.,;:!?]+$/g, '').trim();
  // Strip trailing conversational/question clauses.
  text = text.replace(/\s+(?:or|and)\s+(?:is\s+it|is\s+that|are\s+they|what(?:'s| is)\s+(?:the\s+)?(?:status|progress|update)|who(?:'s| is)?\s+(?:working|assigned)|can you|could you|please).*/i, '').trim();
  text = text.replace(/\s+(?:is\s+it\s+done|is\s+that\s+done|is\s+it\s+completed|done\s+or\s+not|status|progress|update|any\s+updates?)\s*$/i, '').trim();
  let beforeLabelStrip = text;
  // Strip trailing filler words/pleasantries repeatedly.
  for (let i = 0; i < 3; i++) {
    const before = text;
    text = text.replace(/\s+(?:please|pls|plz|thanks|thank you|now|here)\s*$/i, '').trim();
    // Strip trailing card/ticket/task only when it's clearly a label (not the title itself).
    // "task" is ambiguous (real titles like "Pending task") so keep if stripping leaves <2 words.
    // card/ticket/item/issue are more often filler labels, allow strip to 1 word.
    const m = text.match(/^(.*)\s+(card|ticket|task|item|issue)s?$/i);
    if (m) {
      const stripped = m[1].trim();
      const label = m[2].toLowerCase();
      const wc = stripped.split(/\s+/).filter(Boolean).length;
      const canStrip = (label === 'task') ? (wc >= 2) : (wc >= 1);
      if (canStrip && stripped) {
        beforeLabelStrip = text; // keep text before this label removal
        text = stripped;
      }
    }
    if (text === before) break;
  }
  text = text.replace(/^the\s+/i, '').trim();
  beforeLabelStrip = beforeLabelStrip.replace(/^the\s+/i, '').trim();
  return { text, beforeLabelStrip };
}
function cleanSearchText(raw) {
  return cleanSearchTextInfo(raw).text;
}

function keywordIntent(question, entities = {}) {
  const users = entities.users || [];
  const boards = entities.boards || [];
  const q = normalizeTypos(question);

  let id = null;
  let matched = null;
  var __l1List = null;

  // L1/LC1: list-name extraction helpers
  const isCommentQ = /\b(?:comment|comments|commented|said|say|wrote|write)\b/i.test(q);
  const pickListName = (m) => {
    if (!m) return null;
    let t = String(m[1]||'').trim();
    t = t.replace(/[?.,!]+$/g,'').trim();
    t = t.replace(/\s+(?:list|column)$/i,'').trim();
    t = t.replace(/^(?:the\s+)/i,'').trim();
    return t || null;
  };
  // LC1: comments across ONE list (keyword, before AI). Must not hijack single-card T1.
  if (!id && isCommentQ) {
    const explicitCardsIn = q.match(/\b(?:comments?|commnets?)\b\s+(?:on|for|in)\s+(?:all\s+)?(?:cards?|crads|cars|tasks?|taks|taskes|items?|tickets?)\s+(?:in|on)\s+(.+?)(?:\s*\?*)$/i);
    const m2 = q.match(/\b(?:show|list|give|get|see|view)\s+(?:me\s+)?(?:all\s+)?(?:the\s+)?(?:comments?|commnets?)\s+(?:in|on|for)\s+(.+?)(?:\s*\?*)$/i);
    const m3 = q.match(/\b(?:all\s+)?(?:comments?|commnets?)\s+in\s+(.+?)(?:\s*\?*)$/i);
    const lc1 = explicitCardsIn || m2 || m3;
    const listName = pickListName(lc1);
    const isA1 = /\b(in each list|per list|each list|every list|by list)\b/i.test(q);
    const norm = (v) => String(v||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
    const listNames = (entities.lists || []).map(x => {
      if (x && typeof x === 'object') return norm(String(x.list_name || x.listName || x.name || x.title || ''));
      return norm(String(x || ''));
    }).filter(Boolean);
    const nln = norm(listName);
    // Alias normalization: accept common short names that exactly mean a known list.
    const aliasToList = (v) => {
      const x = norm(v);
      if (!x) return '';
      if (x === 'on hold' || x === 'onhold' || x === 'hold') return norm('On Hold tasks');
      if (x === 'daily completed' || x === 'daily completed tasks') return norm('Daily-completed-tasks');
      if (x === 'tasks daily' || x === 'task daily') return norm('tasks daily');
      if (x === 'todo') return norm('To Do');
      return x;
    };
    const nlnAlias = aliasToList(nln);
    const knownListFallback = new Set(['to do','doing','on hold tasks','tasks daily','done','daily completed tasks','archive','on hold','daily-completed-tasks']);
    const exactListMatch = !!(nln && (
      listNames.some(ln => ln === nln || ln === nlnAlias || aliasToList(ln) === nln || aliasToList(ln) === nlnAlias)
      || knownListFallback.has(nln) || knownListFallback.has(nlnAlias)
    ));
    // (b) explicit "cards/tasks/items in <list>" with the list name at the end.
    // The form itself is explicit; accept when a list name was captured.
    const explicitCardsInForm = !!(explicitCardsIn && nln);
    // Rule: LC1 only if (a) target exactly equals a list name/alias, OR
    // (b) question explicitly says "cards/tasks/items in <list>" with list name at the end.
    // Everything else goes to single-card lookup (T1).
    if (listName && !isA1 && (exactListMatch || explicitCardsInForm)) {
      id = 'LC1';
      matched = 'LC1-list-comments';
      __l1List = listName;
    }
  }

  // T1 (named-card who/status/details) before AI. Keep "working on what/which/list" behaviors.
  if (!id) {
    const norm = (v) => String(v||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+/g,' ');
    const listNames = (entities.lists || []).map(x => { if (x && typeof x === 'object') return norm(String(x.list_name || x.listName || x.name || x.title || '')); return norm(String(x || '')); }).filter(Boolean);
    const m = q.match(/^(?:who(?:'s| is)?\s+(?:working on|assigned to|has)|(?:status of|details of|detail of))\s+(.+?)(?:\s*\?*)$/i);
    if (m) {
      let target = String(m[1]||'').trim();
      target = target.replace(/\s+(?:and\s+show\s+comments?|with\s+comments?|show\s+comments?)\s*$/i,'').trim();
      target = target.replace(/[?.,!]+$/g,'').trim();
      const nt = norm(target);
      const generic = /^(what|which|which tasks?|which cards?|stuff|things|anything|nothing|something|tasks?|cards?|all|everyone|anyone|now|today|this|that|it)$/i.test(nt)
        || /^(what|which)\b/i.test(nt)
        || /\b(on what|on which|on now)\b/i.test(nt);
      const isListName = !!(nt && listNames.some(ln => ln === nt || ln === nt.replace(/\s+list$/,'') || nt.replace(/\s+list$/,'') === ln));
      if (nt && !generic && !isListName) {
        id = 'T1';
        matched = 'T1-named-card-person';
        // stash extracted text for T1
        var __t1Text = target;
      }
    }
  }

  // L1: list/count cards in a specific list (keyword, before AI). Must not hijack comment/T1 questions.
  const l1LooksLike = (/\b(?:name\s+of\s+all|list\s+all|show\s+(?:all\s+)?|give\s+(?:me\s+)?(?:all\s+)?|how\s+many)\b.*\b(?:cards?|crads|cars|tasks?|taks|taskes|items?|tickets?)\b/i.test(q)
    || /\b(?:cards?|crads|cars|tasks?|taks|taskes|items?|tickets?)\b\s+(?:are\s+|is\s+)?(?:in|on)\b/i.test(q)
    || /\bwhat(?:'s| is)?\s+in\s+\S+/i.test(q));
  if (!isCommentQ && l1LooksLike) {
    let listName = null;
    const mIn = q.match(/\b(?:cards?|crads|cars|tasks?|taks|taskes|items?|tickets?)\b\s+(?:are\s+|is\s+)?(?:in|on)\s+(.+?)(?:\s*\?*)$/i);
    const mIn2 = q.match(/\bwhat(?:'s| is)?\s+in\s+(.+?)(?:\s*\?*)$/i);
    const pick = (m) => {
      if (!m) return null;
      let t = String(m[1]||'').trim();
      t = t.replace(/[?.,!]+$/g,'').trim();
      t = t.replace(/\s+(?:list|column)$/i,'').trim();
      t = t.replace(/^(?:the\s+)/i,'').trim();
      return t || null;
    };
    listName = pick(mIn) || pick(mIn2);
    const isA1 = /\b(in each list|per list|each list|every list|by list)\b/i.test(q);
    const badList = /^(progress|there|here|it|that|this|general|total|summary|planka|board|the board)$/i.test(String(listName||'').trim());
    // Guard: "what is in ..." should only be L1 when it names a list-like target (not "what is in progress"?)
    if (listName && !isA1 && !badList) {
      id = 'L1';
      matched = 'L1-list-cards';
      __l1List = listName;
    }
  }
  // Direct archive-list requests (user-facing Archive list)
  if (!id && !isCommentQ) {
    const arch = q.trim().match(/^(?:show\s+(?:me\s+)?|list\s+(?:all\s+)?|name\s+of\s+all\s+|what(?:'s| is)?\s+)?(?:all\s+)?(?:the\s+)?(archived\s+cards?|archive\s+cards?|cards?\s+in\s+archive|tasks?\s+in\s+archive)(?:\s+list)?\s*\??$/i);
    if (arch) {
      id = 'L1';
      matched = 'L1-archive';
      __l1List = 'Archive';
    }
  }

  if (!id) {
    for (const rule of RULES) {
      if (rule.re.test(q)) {
        id = rule.id;
        matched = rule.re.source;
        break;
      }
    }
  }

  if (!id) {
    return {
      intent: null,
      from: null,
      to: null,
      board: findNamed(q, boards, ['board_name', 'project_name'])?.board_name || null,
      user: findNamed(q, users, ['display_name', 'username']) ? (findNamed(q, users, ['display_name', 'username']).username || findNamed(q, users, ['display_name', 'username']).display_name) : null,
      n: null,
      text: null,
      confidence: 0,
      resolvedBy: 'keyword',
      fallbackReason: 'no_confident_match',
    };
  }

  const period = parsePeriodMention(q);
  const user = findNamed(q, users, ['display_name', 'username']);
  const board = findNamed(q, boards, ['board_name', 'project_name']);

  const threshold = /(\d{1,3})\s*days?/i.exec(q);
  const searchText = /(?:find|search for|look up|where is|ticket lookup|lookup ticket|card lookup|lookup card|ticket details|card details|details (?:of|for)|comment(?:s)?(?:\s+text)?\s+(?:on|for|about|of|from|in)|what (?:did|was) (?:people|someone|anyone|they|he|she)?\s*(?:say|said|comment|commented|write|wrote)\s+(?:on|about|for|in)|history (?:of|for)(?:\s+(?:card|ticket))?|tell me about|what'?s the status of|status of|who(?:'s| is)?\s+(?:working|assigned)\s+(?:on|to))\s+(?!what\b|which\b|whose\b|how\b|everyone\b|all\b|anything\b|something\b|tasks\b|cards\b)(?:the\s+)?(?:card\s+|ticket\s+|task\s+)?["']?([^"'?]{3,80})/i.exec(q);
  const searchTextInfo = searchText ? cleanSearchTextInfo(searchText[1]) : null;
  let extractedText = searchTextInfo ? searchTextInfo.text : null;
  let extractedTextFull = searchTextInfo ? searchTextInfo.beforeLabelStrip : null;

  // "<card name> comments" / "<card name> comment history"
  if (!extractedText && id === 'T1') {
    const tail = /^(?!(?:show|list|get|give|see|view|all|any|my|the|recent|latest|what|which|how|who|when|where|why|is|are|do|does|did|can|could|tell|find|search)\b)(.{3,120}?)\s+(?:comments?|comment\s+history)\s*\??$/i.exec(q.trim());
    if (tail) { const info = cleanSearchTextInfo(tail[1]); extractedText = info.text; extractedTextFull = info.beforeLabelStrip; }
  }

  // Explicit card-lookup phrasing fallback (handles names starting with task/card like "task done")
  if (id === 'T1') {
    const m = q.trim().match(/^(?:please\s+)?(?:tell me about|details?\s+(?:of|for|about)|status of|what'?s the status of|history\s+(?:of|for)(?:\s+(?:card|ticket))?|show\s+(?:me\s+)?(?:the\s+)?(?:ticket|card)|ticket lookup|lookup ticket|card lookup|lookup card|ticket details|card details)\s+(.{2,120})$/i);
    if (m) {
      const info = cleanSearchTextInfo(m[1]);
      const cand = info.text;
      if (cand && !/^(this|that|it|same one|that one|this one)$/i.test(cand)) {
        // Prefer fallback when searchText over-stripped a prefix (e.g. consumed "task" from "task done")
        if (!extractedText || (extractedText.split(/\s+/).length < cand.split(/\s+/).length && cand.toLowerCase().includes(extractedText.toLowerCase()))) {
          extractedText = cand;
          extractedTextFull = info.beforeLabelStrip;
        }
      }
    }
  }

  // Bare card-name question like "PBX SG migration from centos to ubuntu"
  // will be handled by server-side fallback; keep text null here.

  // Pronoun references ("this card", "that one") must be resolved from
  // conversation context by the server, not searched literally.
  if (extractedText && /^(this|that|it|same|same one|that one|this one)(?:\s+(?:card|ticket|task|issue|item))?$/i.test(extractedText)) {
    extractedText = null;
    extractedTextFull = null;
  }

  // Salvage: "PBX SG migration give me comments on this card" -> card name is
  // the prefix before the command. Also "comments for <card> please".
  if (!extractedText && id === 'T1') {
    const beforeCmd = q.trim().match(/^(.{3,120}?)[, ]+(?:give me|show me|can you|could you|please|tell me|i want|i need)\b.*\b(?:comments?|details|status|history|info|information)\b/i);
    if (beforeCmd) {
      const info = cleanSearchTextInfo(beforeCmd[1]);
      const cand = info.text;
      if (cand && !/^(this|that|it|same|please|hey|hi|ok|okay)$/i.test(cand)) { extractedText = cand; extractedTextFull = info.beforeLabelStrip; }
    }
  }

  const l1List = (typeof __l1List !== 'undefined' && __l1List) ? __l1List : null;
  const t1Text = (typeof __t1Text !== 'undefined' && __t1Text) ? __t1Text : null;
  const finalText = ((id === 'L1' || id === 'LC1') && l1List) ? l1List : ((id === 'T1' && t1Text) ? t1Text : extractedText);
  const finalTextFull = (id === 'T1' && !t1Text) ? (extractedTextFull || null) : null;
  return {
    intent: id,
    from: period ? period.from : null,
    to: period ? period.to : null,
    board: board ? board.board_name : null,
    user: user ? (user.username || user.display_name) : null,
    n: threshold ? Math.min(365, Math.max(1, Number(threshold[1]))) : null,
    text: finalText,
    textFull: (finalTextFull && finalTextFull !== finalText) ? finalTextFull : null,
    list: l1List,
    confidence: matched === 'default' ? 0.35 : 0.7,
    resolvedBy: 'keyword',
  };
}

// ------------------------------------------------------------------- AI mode
// The model may only return an intent id plus filters. It never sees data and
// never writes SQL.

function buildPrompt(question, coverage, now, history = [], floorIso = REPORTING_FLOOR_ISO) {
  const lines = catalog.map((q) => `${q.id} | ${q.title} | e.g. "${q.example}"`).join('\n');

  const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit' }).format(now);
  const istTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour:'2-digit', minute:'2-digit', hour12:false }).format(now);
  const hist = (history || []).slice(-5).map((h,i)=>{
    const sum = h.summary ? ` | answer="${String(h.summary).slice(0,120)}"` : '';
    const rows = Array.isArray(h.rowsSample) && h.rowsSample.length ? ` | rows=${JSON.stringify(h.rowsSample).slice(0,220)}` : '';
    return `- turn ${i+1}: Q="${h.q}" => intent=${h.intent||'none'}${h.user?`, user=${h.user}`:''}${h.from||h.to?`, period=${h.from||''}..${h.to||''}`:''}${sum}${rows}`;
  }).join('\n');
  const histBlock = hist ? `\nRecent conversation (use for follow-ups like "what about Shubham?" / "only this week" / "same for overdue" / "rank these last 4" / "only the latest one"):\n${hist}\n` : '';
  return `You translate ONE question about a Planka kanban board into a JSON request.

Allowed intents (choose exactly one id, or null if nothing fits):
${lines}

Rules:
- Output JSON only. No prose, no SQL, no explanation.
- Dates are ISO 8601 in UTC, half-open range [from, to).
- Today is ${istDate} in Asia/Kolkata (IST, UTC+05:30); current IST time is ${istTime}. Interpret relative dates like "today", "yesterday", "this week", "last month" in Asia/Kolkata, then convert to UTC.
- Known data coverage: ${coverage.start || 'unknown'} to ${coverage.end || 'now'} (historical export) plus live data after that.
- "user" only when one person is clearly named, as a name or username.
- "board" only when a board is clearly named.
- "n" is a day threshold and only applies to A6 and A8.
- "text" is a card name fragment and only applies to A10.
- If the question is a plain "how many tasks did X complete in November", use B2.
- Never invent numbers.
- Always choose the closest intent. Only use null if the question has nothing to do with work on the board.
- Understand casual human language, typos, and rephrasings (e.g. "whats going on", "who's doing what", "gimme latest card", "tasks done?" , "what got finished today"). Map to the closest intent.
- If the user refers to previous results ("these/those/that one/rank them/only the latest from those"), use the conversation context to resolve the intent/filters.
- Reporting floor: ${REPORTING_FLOOR_LABEL} (${floorIso}). Activity (created/completed/moved/commented/assigned) before this instant is NOT reportable. If the question is entirely before it, still choose the closest intent and the requested range; the server will decline. If a range straddles it, return the requested range; the server will clamp it.

Report phrasings:
- "monthly report", "tasks completed per user this month", "per-user completions this month" -> R1
- "quarterly report", "tasks completed per user this quarter" -> R2
- "best performer of the quarter", "top 3 by completed cards", "MVP this quarter", "best performer this quarter", "top performer this quarter" -> R3

Common phrasings:
- "what happened", "what changed", "anything going on", "catch me up" -> F4
- "how much work got done", "how many did we get through", "tasks completed by each user/person" -> B2 (assigned credit, default)
- "who carried the team", "the star", "top completer" -> B3 (assigned credit, monthly/general)
- "MVP", "best performer", "top performer" (especially this quarter/month) -> R3
- "who moved cards to Done", "moved by" -> B9 (mover view)
- "busiest", "overloaded", "most on their plate" -> A3
- "how many users in planka", "list team members" -> G3
- "how many boards/projects" -> G4/G5
- "how many cards in total", "total cards" -> A11
- "cards on hold", "what is on hold" -> A12
- "which user is currently working on which task", "who is assigned to what task right now" -> D4
- "what is each person working on now", "working on now" -> A13
- "workload", "busy", "busiest", "load per person" -> A9
- "yesterday who completed how many tasks" -> B2 with yesterday date range
- "what's left", "what are we waiting on", "backlog" -> A1
- "falling behind", "late", "slipping" -> A5

${histBlock}Current question: ${question}

${dataGuide({ floorIso, floorLabel: REPORTING_FLOOR_LABEL })}

Return exactly this shape:
{"intent":"<id>","from":"<iso|null>","to":"<iso|null>","board":"<name|null>","user":"<name|null>","n":null,"text":null,"confidence":0.0}`;
}

async function callProvider(config, prompt, model = config.model) {
  const provider = String(config.provider || '').toLowerCase();
  const apiKey = config.apiKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs || 20000);

  // 429 = quota for this minute, 5xx = model busy. Both are worth retrying.
  const failure = async (response, label) => {
    let retryAfterMs = null;

    try {
      const body = await response.json();
      const details = body?.error?.details || [];
      const retry = details.find((d) => String(d['@type'] || '').includes('RetryInfo'));
      const seconds = retry?.retryDelay ? parseFloat(retry.retryDelay) : null;
      if (Number.isFinite(seconds)) retryAfterMs = Math.round(seconds * 1000);

      const quota = details.find((d) => String(d['@type'] || '').includes('QuotaFailure'));
      if (quota?.violations?.[0]?.quotaId) {
        label = `${label} ${quota.violations[0].quotaId}`;
      }
    } catch {
      /* body was not JSON; the status code is still enough */
    }

    const error = new Error(`${label} ${response.status}`);
    error.status = response.status;
    error.retryAfterMs = retryAfterMs;
    return error;
  };

  try {
    if (provider === 'gemini' || provider === 'google') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
      });
      if (!response.ok) throw await failure(response, 'gemini');
      const body = await response.json();
      const text = body?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        const error = new Error('gemini returned no text');
        error.status = 502;
        throw error;
      }
      return text;
    }

    if (provider === 'groq' || provider === 'openai' || provider === 'openrouter') {
      const base = {
        groq: 'https://api.groq.com/openai/v1',
        openai: 'https://api.openai.com/v1',
        openrouter: 'https://openrouter.ai/api/v1',
      }[provider];

      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'You return only JSON. You never write SQL.' },
            { role: 'user', content: prompt },
          ],
        }),
      });
      if (!response.ok) throw await failure(response, provider);
      const body = await response.json();
      const text = body?.choices?.[0]?.message?.content;
      if (!text) {
        const error = new Error(`${provider} returned no text`);
        error.status = 502;
        throw error;
      }
      return text;
    }

    if (provider === 'anthropic') {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 300,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!response.ok) throw await failure(response, 'anthropic');
      const body = await response.json();
      const text = body?.content?.[0]?.text;
      if (!text) {
        const error = new Error('anthropic returned no text');
        error.status = 502;
        throw error;
      }
      return text;
    }

    throw new Error(`unsupported provider: ${provider}`);
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normaliseIntent(parsed, now) {
  const id = parsed.intent && catalog.some((q) => q.id === parsed.intent) ? parsed.intent : null;
  const range = sanitiseRange(parsed.from, parsed.to, now);

  return {
    intent: id,
    from: range ? range.from : null,
    to: range ? range.to : null,
    board: typeof parsed.board === 'string' && parsed.board.trim() ? parsed.board.trim() : null,
    user: typeof parsed.user === 'string' && parsed.user.trim() ? parsed.user.trim() : null,
    n: Number.isFinite(parsed.n) ? Math.min(365, Math.max(1, parsed.n)) : null,
    text: typeof parsed.text === 'string' && parsed.text.trim() ? parsed.text.trim() : null,
    confidence: Number.isFinite(parsed.confidence) ? parsed.confidence : 0.5,
    resolvedBy: 'ai',
  };
}

/**
 * One retry per model, then a second model if configured. The free tier
 * returns 429 on bursts and 503 when a model is saturated; both clear quickly.
 * A 401/402/403 (bad key, no credit) is thrown straight away — retrying a
 * billing problem only adds latency.
 */
async function aiIntent(question, config, coverage, now = new Date(), history = [], floorIso = REPORTING_FLOOR_ISO) {
  const models = [config.model]
    .concat(Array.isArray(config.fallbackModels) ? config.fallbackModels : [])
    .filter(Boolean);

  const maxRetries = Number.isInteger(config.maxRetries) ? config.maxRetries : 1;
  const prompt = buildPrompt(question, coverage, now, history, floorIso);

  let lastError = null;

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const raw = await callProvider(config, prompt, model);
        return normaliseIntent(parseModelJson(raw), now);
      } catch (error) {
        lastError = error;
        // 429: do not retry more than once (and do not burn calls).
        if (error.status === 429) {
          if (attempt >= 1) break; // at most 1 retry for 429
          await sleep(Math.min(error.retryAfterMs || 2000, 8000));
          continue;
        }
        const retryable = error.status === undefined || error.status >= 500;
        if (!retryable) throw error;
        if (attempt === maxRetries) break;
        await sleep(Math.min(1500 * (attempt + 1), 8000));
      }
    }
  }

  throw lastError || new Error('ai unavailable');
}

function parseModelJson(raw) {
  const text = String(raw || '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('no JSON object in model output');
  return JSON.parse(text.slice(start, end + 1));
}

async function aiAdhocSql(question, config, schemaText, now = new Date(), floorIso = REPORTING_FLOOR_ISO, context = '') {
  const provider = (config.provider || 'gemini').toLowerCase();
  const apiKey = config.apiKey;
  const model = config.model;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs || 15000, 20000));
  const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit' }).format(now);
  const istTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour:'2-digit', minute:'2-digit', hour12:false }).format(now);
  const prompt = `You write ONE read-only PostgreSQL SELECT query for a Planka analytics database.
Today in Asia/Kolkata (IST, UTC+05:30): ${istDate} ${istTime}. Current UTC: ${now.toISOString()}.
Rules:
- Output SQL only. No markdown, no explanation.
- SELECT or WITH ... SELECT only. Single statement. No semicolon.
- Use only tables/views in schema analytics.
- Prefer clear column aliases. Limit rows to 200 unless the user asks for fewer.
- "Age of a card" means now() - effective_created_at (real age). For imported Trello cards use effective_created_at/trello_created_at and label/source as "Trello creation date" (age_basis). Do NOT use v_cards.created_at for imported-card age (it is import time); if trello_created_at is missing say "age since import, not real age".
- "Open cards" means NOT is_closed AND in active/non-trash list (join analytics.v_lists l on l.list_id=c.list_id and l.list_type <> 'trash') AND lower(list_name) NOT IN ('archive','archived'). Exclude Archive and internal archive lists unless the user explicitly asked for archived.
- "Never had a comment" / "no comments" means no matching row in analytics.v_comments_effective (or v_comments) for that card.
- "Tasks/cards done/completed" means CARD completions (moved to Done/Daily-completed-tasks). ONLY use v_tasks when the user explicitly asks about checklist tasks/subtasks.
- CRITICAL: "tasks/cards assigned to X" / "how many tasks assigned to ..." means CARD ASSIGNMENTS. NEVER use analytics.v_tasks for this. Use analytics.v_card_members m JOIN analytics.v_cards c ON c.card_id=m.card_id JOIN analytics.v_users u ON u.id=m.user_id WHERE NOT c.is_closed AND lower(coalesce(c.list_name,'')) NOT IN ('archive','archived') AND (...person filter...). v_tasks = checklist subtasks only (usually no assignees).
- v_tasks = checklist/subtasks only; assignee fields may be NULL. Do NOT use v_tasks for card assignments unless user explicitly says checklist/subtask.
- "Completed tasks/cards per person since X" (CARD COMPLETIONS) => SELECT u.display_name AS assigned_to, COUNT(DISTINCT COALESCE(e.card_id::text,e.card_ext_id)) AS tasks_completed FROM analytics.v_completion_events e JOIN analytics.v_card_members m ON m.card_id=e.card_id JOIN analytics.v_users u ON u.id=m.user_id WHERE e.occurred_at >= GREATEST('<floor_or_requested_start>'::timestamptz,'${floorIso}'::timestamptz) [AND e.occurred_at < '<end>'::timestamptz] GROUP BY u.display_name ORDER BY tasks_completed DESC, u.display_name LIMIT 200;
- "How many cards/tasks assigned to X and Y" (CARD ASSIGNMENTS, NOT checklist tasks) => SELECT u.display_name AS person, COUNT(DISTINCT m.card_id) AS cards_assigned FROM analytics.v_card_members m JOIN analytics.v_cards c ON c.card_id=m.card_id JOIN analytics.v_users u ON u.id=m.user_id WHERE NOT c.is_closed AND lower(coalesce(c.list_name,'')) NOT IN ('archive','archived') AND (u.display_name ILIKE '%ashish%' OR u.display_name ILIKE '%anirudh%') GROUP BY u.display_name ORDER BY cards_assigned DESC;
- For person-name matching use ILIKE '%name%' (partial). Never use exact = for names unless full exact name given.
- When question names people ("ashish and anirudh"), include both (OR) unless explicitly asking for common/shared cards (AND). Return per-person rows (GROUP BY person) when counting.
- "Last/latest N cards/tasks" => ORDER BY effective_created_at DESC NULLS LAST LIMIT N (or requested N). "Oldest/first N" => ORDER BY effective_created_at ASC NULLS LAST LIMIT N.
- "Created today + latest one" => filter created today in IST range AND ORDER BY effective_created_at DESC NULLS LAST LIMIT 1.
- If the question is a follow-up like "rank these last 4 according to time" and context lists those cards, return those specific cards ordered by the requested time field.
- Interpret relative dates like "today"/"yesterday" in Asia/Kolkata, then convert to UTC timestamps/ranges for comparisons.
- REPORTING FLOOR: activity (created/completed/moved/commented/assigned) before ${floorIso} (${REPORTING_FLOOR_LABEL}) is NOT reportable.
  * If the question is entirely about activity before the floor, return exactly: SELECT 'Reporting starts on 1 Dec 2026. I cannot answer about earlier periods.' AS message;
  * Every query that reads analytics.v_events, analytics.v_completion_events, analytics.v_comments_effective, analytics.v_checklist_events or analytics.trello_action MUST include an explicit filter on that view's event timestamp, e.g. "occurred_at >= '${floorIso}'". Queries without it are rejected server-side.
  * If a requested range starts before the floor, answer only from the floor (e.g. GREATEST(requested_start, '${floorIso}')) and keep an explicit ">= '${floorIso}'" filter.
- If the question is not answerable from this schema, return: SELECT 'Cannot answer from available Planka analytics data' AS message;

${dataGuide({ floorIso, floorLabel: REPORTING_FLOOR_LABEL })}

Schema:
${schemaText}

${context ? `Conversation context (most recent first; use only if the question refers to "these/those/that/it/previous/rank these/last N from above"):\n${context}\n` : ''}
Question: ${question}`;
  try {
    let text = '';
    if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, { method:'POST', signal: controller.signal, headers:{'content-type':'application/json'},
        body: JSON.stringify({ contents:[{role:'user',parts:[{text:prompt}]}], generationConfig:{ temperature:0 } }) });
      if (!response.ok) throw new Error(`gemini_${response.status}`);
      const body = await response.json();
      text = body?.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('') || '';
    } else if (provider === 'groq' || provider === 'openai' || provider === 'openrouter') {
      const base = { groq:'https://api.groq.com/openai/v1', openai:'https://api.openai.com/v1', openrouter:'https://openrouter.ai/api/v1' }[provider];
      const response = await fetch(`${base}/chat/completions`, { method:'POST', signal: controller.signal,
        headers:{'content-type':'application/json', authorization:`Bearer ${apiKey}`},
        body: JSON.stringify({ model, temperature:0, messages:[{role:'system',content:'Return only SQL. No markdown.'},{role:'user',content:prompt}] }) });
      if (!response.ok) throw new Error(`${provider}_${response.status}`);
      const body = await response.json();
      text = body?.choices?.[0]?.message?.content || '';
    } else if (provider === 'anthropic') {
      const response = await fetch('https://api.anthropic.com/v1/messages', { method:'POST', signal: controller.signal,
        headers:{'content-type':'application/json','x-api-key':apiKey,'anthropic-version':'2023-06-01'},
        body: JSON.stringify({ model, max_tokens:800, temperature:0, messages:[{role:'user',content:prompt}] }) });
      if (!response.ok) throw new Error(`anthropic_${response.status}`);
      const body = await response.json();
      text = body?.content?.[0]?.text || '';
    } else {
      throw new Error(`unsupported provider: ${provider}`);
    }
    text = String(text).trim().replace(/^```sql\s*/i,'').replace(/^```\s*/i,'').replace(/```$/,'').trim();
    if (!text) throw new Error('empty_sql');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function aiChat(question, config, context = '') {
  const provider = String(config.provider || 'groq').toLowerCase();
  const apiKey = config.apiKey;
  const model = config.model;
  if (!apiKey) throw new Error('ai_not_configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs || 15000, 20000));
  const system = `You are a friendly, helpful assistant inside Planka Insights.
- Answer the user's question naturally and directly.
- You can answer general knowledge questions to the best of your ability.
- If the question is about Planka/boards/cards/people/work, you may mention they can ask you to look it up (e.g. "who is working on...", "comments on <card>", "monthly report").
- Be concise, clear, and conversational. No markdown tables unless useful. No made-up Planka data.`;
  const userMsg = context
    ? `Recent conversation context (for reference only):\n${context}\n\nUser question: ${question}`
    : question;
  try {
    let text = '';
    if (provider === 'gemini' || provider === 'google') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, { method:'POST', signal: controller.signal, headers:{'content-type':'application/json'},
        body: JSON.stringify({ contents:[{role:'user',parts:[{text: userMsg}]}], systemInstruction:{parts:[{text:system}]}, generationConfig:{ temperature:0.4, maxOutputTokens: 500 } }) });
      if (!response.ok) throw new Error(`gemini_${response.status}`);
      const body = await response.json();
      text = body?.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('') || '';
    } else if (provider === 'groq' || provider === 'openai' || provider === 'openrouter') {
      const base = { groq:'https://api.groq.com/openai/v1', openai:'https://api.openai.com/v1', openrouter:'https://openrouter.ai/api/v1' }[provider];
      const response = await fetch(`${base}/chat/completions`, { method:'POST', signal: controller.signal,
        headers:{ 'content-type':'application/json', 'authorization':`Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature:0.4, max_tokens:500, messages:[{role:'system',content:system},{role:'user',content:userMsg}] }) });
      if (!response.ok) throw new Error(`${provider}_${response.status}`);
      const body = await response.json();
      text = body?.choices?.[0]?.message?.content || '';
    } else if (provider === 'anthropic') {
      const response = await fetch('https://api.anthropic.com/v1/messages', { method:'POST', signal: controller.signal,
        headers:{'content-type':'application/json','x-api-key':apiKey,'anthropic-version':'2023-06-01'},
        body: JSON.stringify({ model, max_tokens:500, temperature:0.4, system, messages:[{role:'user',content:userMsg}] }) });
      if (!response.ok) throw new Error(`anthropic_${response.status}`);
      const body = await response.json();
      text = body?.content?.[0]?.text || '';
    } else {
      throw new Error(`unsupported provider: ${provider}`);
    }
    text = String(text || '').trim();
    if (!text) throw new Error('empty_chat_response');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { keywordIntent, aiIntent, aiAdhocSql, aiChat, COMPLETION_INTENTS, resolvePeriod, normalizeTypos };

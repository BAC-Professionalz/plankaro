'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Append-only audit trail. Records who asked what and which query ran.
 * Never records the API key, the Planka token, or the DB password.
 */
function writeAudit(dir, entry) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'audit.jsonl');
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch (error) {
    console.error('audit write failed:', error.message);
  }
}

module.exports = { writeAudit };

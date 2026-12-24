'use strict';

const { Pool } = require('pg');

function createPool(dbConfig) {
  const pool = new Pool({
    host: dbConfig.host || '127.0.0.1',
    port: dbConfig.port || 5432,
    database: dbConfig.database || 'planka',
    user: dbConfig.user,
    password: dbConfig.password,
    max: 2, // keep under planka_ro rolconnlimit=5; leave room for tests/admin psql
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    application_name: 'planka-insights',
  });

  pool.on('error', (error) => {
    // never crash the sidecar because an idle client died
    console.error('pg idle client error:', error.message);
  });

  return pool;
}

const PARAM_RE = /\$(\d+)/g;

// pg returns bigint/numeric as strings; counts are small, so present them as numbers
const NUMERIC_TYPES = new Set([20, 21, 23, 700, 701, 790, 1700]);

function coerce(value, dataTypeID) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'string' || !NUMERIC_TYPES.has(dataTypeID)) return value;
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : value;
}

// Postgres must be able to infer a type for every parameter we send. Some
// queries use only $3, or none at all, so the unused ones would raise
// "could not determine data type of parameter $1". Declaring all six once, in
// a one-row cross join, types them without changing the query's output.
const PARAM_TYPES =
  'SELECT $1::timestamptz, $2::timestamptz, $3::bigint, $4::bigint, $5::int, $6::text';

async function runQuery(pool, sql, values) {
  const statement =
    `SELECT _q.* FROM ( ${sql.trim().replace(/;\s*$/, '')} ) AS _q ` +
    `CROSS JOIN ( ${PARAM_TYPES} ) AS _p`;

  const result = await pool.query(statement, values.slice(0, 6));
  const types = result.fields.map((field) => field.dataTypeID);

  const rows = result.rows.map((row) => {
    const out = {};
    for (let i = 0; i < result.fields.length; i += 1) {
      const name = result.fields[i].name;
      out[name] = coerce(row[name], types[i]);
    }
    return out;
  });

  return {
    columns: result.fields.map((field) => field.name),
    rows,
  };
}

module.exports = { createPool, runQuery };

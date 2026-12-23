'use strict';

const crypto = require('crypto');

const cache = new Map();
const TTL_MS = 30000;

function jwtPayload(token) {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function jwtSubject(token) {
  const data = jwtPayload(token);
  if (!data) return null;
  // Planka signs { iat, exp, sub } — see create-jwt-token.js. Its own verifier
  // renames sub to subject, which is easy to misread.
  const subject = data.sub ?? data.subject;
  return subject ? String(subject) : null;
}

/** Claim names only, for diagnostics. Never the values. */
function jwtClaimNames(token) {
  const data = jwtPayload(token);
  return data ? Object.keys(data) : ['(unparsable)'];
}

/**
 * Ask Planka itself whether this token is valid and what role it carries.
 *
 * Planka issues a session as a pair: the Bearer access token plus an
 * `httpOnlyToken` cookie. resolve-access-token rejects a session that carries
 * an httpOnlyToken unless both are presented, so the cookie is forwarded too.
 * Neither value is ever stored or logged.
 *
 * Always returns { user, reason, detail } so a refusal can be explained without
 * guessing. reason is a short code, safe to show to the signed-in admin.
 */
async function authenticate(token, config, cookieHeader) {
  if (!token) return { user: null, reason: 'no_token' };

  const cookieMatch = /(?:^|;\s*)httpOnlyToken=([^;]+)/.exec(cookieHeader || '');
  const httpOnlyToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : null;

  const key = crypto
    .createHash('sha256')
    .update(`${token}|${httpOnlyToken || ''}`)
    .digest('hex');

  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) {
    return { user: hit.user, reason: null };
  }

  const subject = jwtSubject(token);
  if (!subject) {
    return {
      user: null,
      reason: 'no_subject_claim',
      detail: { claims: jwtClaimNames(token) },
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const headers = { authorization: `Bearer ${token}` };
    if (httpOnlyToken) headers.cookie = `httpOnlyToken=${encodeURIComponent(httpOnlyToken)}`;

    const response = await fetch(
      `${config.plankaUrl}/api/users/${encodeURIComponent(subject)}`,
      { headers, signal: controller.signal },
    );

    if (!response.ok) {
      console.error(
        '[auth] planka rejected the request',
        JSON.stringify({
          plankaStatus: response.status,
          hasCookie: Boolean(httpOnlyToken),
          cookieLength: httpOnlyToken ? httpOnlyToken.length : 0,
          claims: jwtClaimNames(token),
        }),
      );

      return {
        user: null,
        reason: `planka_${response.status}`,
        detail: { hasCookie: Boolean(httpOnlyToken) },
      };
    }

    const body = await response.json();
    const item = body && (body.item || body);
    if (!item || String(item.id) !== subject) {
      console.error(
        '[auth] planka answered but the user did not match',
        JSON.stringify({
          idMatches: Boolean(item && String(item.id) === subject),
          bodyKeys: body ? Object.keys(body) : [],
        }),
      );
      return { user: null, reason: 'user_mismatch' };
    }

    const user = {
      id: String(item.id),
      name: item.name,
      username: item.username,
      role: item.role,
    };

    cache.set(key, { user, expires: Date.now() + TTL_MS });
    if (cache.size > 500) {
      const now = Date.now();
      for (const [k, v] of cache) if (v.expires < now) cache.delete(k);
    }

    return { user, reason: null };
  } catch (error) {
    return {
      user: null,
      reason: 'planka_unreachable',
      detail: { message: error && error.message },
    };
  } finally {
    clearTimeout(timer);
  }
}

function isAdmin(user) {
  return Boolean(user && user.role === 'admin');
}

module.exports = { authenticate, isAdmin, jwtSubject };

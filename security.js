// Small security helpers (Node built-ins only): sign-in attempt limits,
// signed recording links, and response headers.
const crypto = require('crypto');

const WINDOW_MS = 10 * 60 * 1000;  // failed sign-ins are remembered this long
const MAX_DISTINCT_FAILURES = 10;  // different wrong passwords per address per window

const failures = new Map();  // address -> Map(passwordHash -> time first seen)
const knownGood = new Map(); // address -> Set(passwordHash) that signed in from there
const hashKey = crypto.randomBytes(32);
const linkKey = crypto.randomBytes(32); // links expire anyway, so a restart invalidating them is fine

const fingerprint = (s) => crypto.createHmac('sha256', hashKey).update(String(s)).digest('base64');

/**
 * The visitor's address. Proxy headers are only believed when we know a proxy
 * is in front (Render, TRUST_PROXY=1, or a local tunnel); otherwise anyone
 * could send a made-up header and dodge the limit.
 */
function clientIp(req) {
  const direct = (req.socket && req.socket.remoteAddress) || 'unknown';
  const local = direct === '127.0.0.1' || direct === '::1' || direct === '::ffff:127.0.0.1';
  let ip = direct;
  if (process.env.RENDER || process.env.TRUST_PROXY === '1' || local) {
    const cf = req.headers['cf-connecting-ip'];
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    ip = String(cf || xff[xff.length - 1] || direct).trim();
  }
  // One IPv6 customer usually holds a whole /64, so count it as one address.
  if (ip.includes(':') && !ip.includes('.')) {
    const [head, tail = ''] = ip.split('::');
    const a = head ? head.split(':') : [];
    const b = tail ? tail.split(':') : [];
    const full = ip.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
    ip = full.slice(0, 4).join(':') + '::/64';
  }
  return ip;
}

/**
 * Call for every password check. `valid` is whether the password matched.
 * Returns 'ok', 'wrong' or 'blocked'.
 * - Only *different* wrong passwords count, so a device that keeps retrying a
 *   stale password can't lock the building out.
 * - A password that already worked from this address keeps working during a
 *   block, so signed-in staff and kiosks aren't cut off by someone guessing.
 */
function attempt(ip, password, valid) {
  if (!password) return 'wrong';
  const now = Date.now();
  const fp = fingerprint(password);
  let seen = failures.get(ip);
  if (seen) {
    for (const [k, t] of seen) if (now - t > WINDOW_MS) seen.delete(k);
    if (!seen.size) { failures.delete(ip); seen = null; }
  }
  if (seen && seen.size >= MAX_DISTINCT_FAILURES && !(valid && knownGood.get(ip)?.has(fp))) return 'blocked';
  if (valid) {
    let good = knownGood.get(ip);
    if (!good) knownGood.set(ip, (good = new Set()));
    good.add(fp);
    if (good.size > 50) good.delete(good.values().next().value);
    return 'ok';
  }
  if (!seen) failures.set(ip, (seen = new Map()));
  if (!seen.has(fp)) {
    seen.set(fp, now);
    if (seen.size === MAX_DISTINCT_FAILURES) console.warn(`[security] sign-in blocked for 10 minutes after repeated wrong passwords from ${ip}`);
  }
  return 'wrong';
}

const queues = new Map(); // address -> { tail, waiting }

/**
 * Runs a slow password check under the limit. `verify` resolves to the matching
 * account (or anything truthy) and is not run at all for a blocked address.
 * Checks from one address run one at a time, so firing many guesses at once
 * can't slip past the count. Returns { result: 'ok' | 'wrong' | 'blocked', match }.
 */
async function check(ip, password, verify) {
  if (!password) return { result: 'wrong', match: null };
  const fp = fingerprint(password);
  const known = () => knownGood.get(ip)?.has(fp);
  const run = async () => {
    const seen = failures.get(ip);
    const recent = seen ? [...seen.values()].filter((t) => Date.now() - t <= WINDOW_MS).length : 0;
    if (recent >= MAX_DISTINCT_FAILURES && !known()) return { result: 'blocked', match: null };
    const match = await verify();
    const result = attempt(ip, password, !!match);
    return { result, match: result === 'ok' ? match : null };
  };
  if (known()) return run(); // signed-in staff never wait behind someone else's guesses
  let q = queues.get(ip);
  if (!q) queues.set(ip, (q = { tail: Promise.resolve(), waiting: 0 }));
  if (q.waiting >= 30) return { result: 'blocked', match: null };
  q.waiting += 1;
  const mine = q.tail.then(run);
  q.tail = mine.catch(() => {});
  try { return await mine; } finally { if ((q.waiting -= 1) === 0) queues.delete(ip); }
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, seen] of failures) if ([...seen.values()].every((t) => now - t > WINDOW_MS)) failures.delete(ip);
}, WINDOW_MS).unref();

const sign = (filename, exp) => crypto.createHmac('sha256', linkKey).update(`${filename}|${exp}`).digest('base64url');

/** A playback link that works for between one and two `ttlSeconds`. Stable within a period, so polling still gets 304s. */
function signedRecordingUrl(filename, ttlSeconds) {
  const exp = (Math.floor(Date.now() / 1000 / ttlSeconds) + 2) * ttlSeconds;
  return `/api/recordings/file/${encodeURIComponent(filename)}?exp=${exp}&sig=${sign(filename, exp)}`;
}

function validRecordingLink(filename, params) {
  const exp = Number(params.get('exp'));
  const given = Buffer.from(String(params.get('sig') || ''));
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const want = Buffer.from(sign(filename, exp));
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function setSecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; object-src 'none'; base-uri 'self'");
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').startsWith('https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
}

/** False for URLs that would throw further down (bad %-encoding and the like). */
function urlIsReadable(url) {
  try { decodeURIComponent(new URL(url, 'http://x').pathname); decodeURIComponent(String(url).split('?')[0]); return true; } catch { return false; }
}

module.exports = { clientIp, attempt, check, signedRecordingUrl, validRecordingLink, setSecurityHeaders, urlIsReadable };

// Password hashing with Node's built-in scrypt. A stored value looks like
// scrypt$<cost>$<salt>$<hash>. Sign-in is password-only (no username), so all
// accounts of one install share a random salt: a sign-in then costs one scrypt
// run however many accounts there are, not one per account.
const crypto = require('crypto');

const COST = 16384; // scrypt N (about 16 MB and a few tens of ms per try)
const KEY_LEN = 32;
const MAX_LENGTH = 200;
const MIN_NEW_LENGTH = 8; // applies to newly set passwords only

const cacheKey = crypto.randomBytes(32);
const cache = new Map(); // fingerprint -> derived key, successful sign-ins only (the admin page sends its password on every request)

const derive = (password, salt, cost) => new Promise((resolve, reject) => {
  crypto.scrypt(String(password), Buffer.from(salt, 'base64'), KEY_LEN, { N: cost }, (err, key) => (err ? reject(err) : resolve(key)));
});

function parse(stored) {
  const [kind, cost, salt, hash] = String(stored || '').split('$');
  return kind === 'scrypt' && hash ? { cost: Number(cost), salt, hash: Buffer.from(hash, 'base64') } : null;
}

/** Hashes a password, reusing the install's salt if any record already has one. */
async function hash(password, ...lists) {
  const existing = lists.flat().map((r) => parse(r.passwordHash)).find(Boolean);
  const salt = existing ? existing.salt : crypto.randomBytes(16).toString('base64');
  return `scrypt$${COST}$${salt}$${(await derive(password, salt, COST)).toString('base64')}`;
}

/** The first record in `list` whose password this is, or null. Compares in constant time. */
async function find(list, password) {
  if (!password || password.length > MAX_LENGTH) return null;
  const derived = new Map();
  for (const record of list) {
    const p = parse(record.passwordHash);
    if (!p) continue;
    const id = `${p.cost}$${p.salt}`;
    const fp = crypto.createHmac('sha256', cacheKey).update(`${id}$${password}`).digest('base64');
    let key = derived.get(id) || cache.get(fp);
    if (!key) key = await derive(password, p.salt, p.cost);
    derived.set(id, key);
    if (key.length === p.hash.length && crypto.timingSafeEqual(key, p.hash)) {
      cache.set(fp, key);
      if (cache.size > 500) cache.delete(cache.keys().next().value);
      return record;
    }
  }
  return null;
}

/** An account record as it may be sent to a browser: no password or hash. */
const publicRecord = ({ password, passwordHash, ...rest }) => rest;

module.exports = { hash, find, publicRecord, MIN_NEW_LENGTH };

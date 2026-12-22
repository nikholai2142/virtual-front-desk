'use strict';
/**
 * Virtual Front Desk — signaling server.
 *
 * Zero external dependencies: a hand-rolled RFC 6455 WebSocket server on top
 * of Node's built-in http module, plus a tiny static file server for
 * /public. This exists only to (a) let guest and agent browsers find each
 * other and (b) relay WebRTC signaling messages (SDP offers/answers, ICE
 * candidates) between them. The actual audio/video never touches this
 * server — it flows peer-to-peer (or via TURN) once the call is connected.
 */

const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const chat = require('./chat');
const turn = require('./turn');
const r2 = require('./r2');
const push = require('./push');
const security = require('./security');
const passwords = require('./passwords');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---- Agent accounts (demo auth) --------------------------------------
// Replace with real auth (SSO / PMS integration) before production use.
// Mutable (not const) because the admin dashboard can add/remove agents at
// runtime. The source of truth is Upstash Redis (see store.js) when it's
// configured — changes there survive a restart AND a fresh Render deploy.
// agents.json is only the seed for a brand-new Redis database and a local
// fallback when Redis isn't set up (e.g. running on your own machine).
const AGENTS_FILE = path.join(__dirname, 'agents.json');
function readLocalAgentsFile() {
  try {
    return JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8'));
  } catch {
    return [
      { id: crypto.randomUUID(), name: 'Alex', password: 'alex1234' },
      { id: crypto.randomUUID(), name: 'Sam', password: 'sam5678' },
    ];
  }
}
let AGENTS = readLocalAgentsFile(); // replaced with the real Redis-backed list during startup, see main() below

/**
 * Backward-compatible migration for agent records saved before this app
 * switched from numeric-only PINs to alphanumeric passwords. Older records
 * (local agents.json from a previous deploy, or an older list already sitting
 * in Redis) look like { pin, name } with no `id`. This upgrades them in
 * place to { id, name, password } without discarding anyone's existing
 * credential, so a deploy of this change doesn't lock any agent out.
 */
function migrateAgentRecords(agents) {
  let changed = false;
  const migrated = agents.map((a) => {
    const next = { ...a };
    if (!next.id) { next.id = crypto.randomUUID(); changed = true; }
    if (next.password === undefined && next.pin !== undefined) {
      next.password = next.pin;
      changed = true;
    }
    if ('pin' in next) { delete next.pin; changed = true; }
    // Agents created before multi-language support default to the base
    // language — this runs at startup (see main()), so an agent who could
    // take every call before this feature existed still can afterward,
    // rather than silently going quiet because nothing is tagged.
    if (!Array.isArray(next.languages) || !next.languages.length) {
      next.languages = [DEFAULT_LANGUAGE];
      changed = true;
    }
    return next;
  });
  return { agents: migrated, changed };
}

// ---- Agent avatars -----------------------------------------------------
// Shown on the kiosk's call card when an agent's camera is off (see
// public/avatar.js, which renders these specs — keep the option lists in sync).
const AVATAR_HAIR = ['short', 'swept', 'long', 'curly', 'bun', 'buzz', 'bald'];
const AVATAR_EYES = ['none', 'round', 'square', 'shades'];
const AVATAR_HEADS = ['none', 'headset', 'cap', 'beanie', 'songkok', 'hijab', 'santa', 'antlers', 'party'];
const AVATAR_FACIALS = ['none', 'stache', 'beard'];
const AVATAR_PRESETS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
const MAX_AVATAR_PHOTO_CHARS = 200000;
/** Returns a cleaned avatar spec, or null if the input isn't a valid one. Never trusts the client's shape. */
function sanitizeAvatar(a) {
  if (!a || typeof a !== 'object') return null;
  const hex = (v, fallback) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);
  const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
  if (a.type === 'preset') return AVATAR_PRESETS.includes(a.id) ? { type: 'preset', id: a.id } : null;
  if (a.type === 'initial') return { type: 'initial', bg: hex(a.bg, '#6c72ff') };
  if (a.type === 'photo') {
    if (typeof a.data !== 'string' || a.data.length > MAX_AVATAR_PHOTO_CHARS) return null;
    return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a.data) ? { type: 'photo', data: a.data } : null;
  }
  if (a.type === 'custom') {
    const skin = Number.isInteger(a.skin) && a.skin >= 0 && a.skin <= 5 ? a.skin : 2;
    return {
      type: 'custom',
      hair: pick(a.hair, AVATAR_HAIR, 'short'),
      hairColor: hex(a.hairColor, '#111111'),
      skin,
      eye: pick(a.eye, AVATAR_EYES, 'none'),
      head: pick(a.head, AVATAR_HEADS, 'none'),
      headColor: hex(a.headColor, '#111111'),
      facial: pick(a.facial, AVATAR_FACIALS, 'none'),
      shirt: hex(a.shirt, '#ffab15'),
      bg: hex(a.bg, '#6c72ff'),
    };
  }
  return null;
}

/** Saves the current AGENTS array. Returns true only if it actually reached persistent storage. */
async function saveAgents() {
  try {
    fs.writeFileSync(AGENTS_FILE, JSON.stringify(AGENTS, null, 2));
  } catch (err) {
    // Non-fatal either way — this local file is a convenience, not the
    // source of truth, once Redis is configured.
    console.error('Could not write agents.json locally (non-fatal):', err.message);
  }
  return store.persistAgents(AGENTS);
}

// ---- Kiosk accounts (demo auth) --------------------------------------
// Each physical kiosk device signs in with one of these (name + password)
// instead of just picking a free-text label the way it used to — see
// kioskSessions below for the single-active-session enforcement this
// enables. Same seed/fallback/Redis pattern as AGENTS above.
const KIOSKS_FILE = path.join(__dirname, 'kiosks.json');
function readLocalKiosksFile() {
  try {
    return JSON.parse(fs.readFileSync(KIOSKS_FILE, 'utf8'));
  } catch {
    return [{ id: crypto.randomUUID(), name: 'Lobby', password: 'lobby1234' }];
  }
}
let KIOSKS = readLocalKiosksFile(); // replaced with the real Redis-backed list during startup, see main() below

/**
 * Backward-compatible migration for kiosk records saved before branding
 * moved from a per-kiosk override to kiosk groups (see "Kiosk groups"
 * below). Older records may carry a `branding` object of their own and
 * have no `groupId` at all. Per-kiosk branding wasn't carried forward into
 * groups — an admin recreates the look as a group and assigns kiosks to it
 * — so this just drops the stale field and makes sure `groupId` exists
 * (defaulting to none, i.e. the site-wide default look) rather than
 * leaving dead data sitting in every kiosk record.
 */
function migrateKioskRecords(kiosks) {
  let changed = false;
  const migrated = kiosks.map((k) => {
    const next = { ...k };
    if ('branding' in next) { delete next.branding; changed = true; }
    if (!('groupId' in next)) { next.groupId = null; changed = true; }
    return next;
  });
  return { kiosks: migrated, changed };
}

/** Saves the current KIOSKS array. Returns true only if it actually reached persistent storage. */
async function saveKiosks() {
  try {
    fs.writeFileSync(KIOSKS_FILE, JSON.stringify(KIOSKS, null, 2));
  } catch (err) {
    console.error('Could not write kiosks.json locally (non-fatal):', err.message);
  }
  return store.persistKiosks(KIOSKS);
}

// ---- Kiosk groups (logo, background photo, accent color) ---------------
// A kiosk account can belong to one group, which is where branding that
// overrides the global kiosk.css look actually lives — see the admin
// dashboard's Kiosk Groups panel. Grouping (rather than branding each kiosk
// individually) means every kiosk at, say, one property or on one floor
// gets the same look from a single place, and updating the group updates
// all of them at once. Same seed/fallback/Redis pattern as KIOSKS above.
const KIOSK_GROUPS_FILE = path.join(__dirname, 'kiosk-groups.json');
function readLocalKioskGroupsFile() {
  try {
    return JSON.parse(fs.readFileSync(KIOSK_GROUPS_FILE, 'utf8'));
  } catch {
    return [];
  }
}
let KIOSK_GROUPS = readLocalKioskGroupsFile(); // replaced with the real Redis-backed list during startup, see main() below

/** Saves the current KIOSK_GROUPS array. Returns true only if it actually reached persistent storage. */
async function saveKioskGroups() {
  try {
    fs.writeFileSync(KIOSK_GROUPS_FILE, JSON.stringify(KIOSK_GROUPS, null, 2));
  } catch (err) {
    console.error('Could not write kiosk-groups.json locally (non-fatal):', err.message);
  }
  return store.persistKioskGroups(KIOSK_GROUPS);
}

/** The branding a signed-in kiosk should use right now: its group's, or {} (the site-wide default look) if it has none. */
function brandingForKiosk(kiosk) {
  if (!kiosk || !kiosk.groupId) return {};
  const group = KIOSK_GROUPS.find((g) => g.id === kiosk.groupId);
  return (group && group.branding) || {};
}

// Uploaded branding images: local disk under public/ when R2 isn't
// configured (served by the existing static file server, serveStatic,
// below, with no extra routing needed — the same way the global
// public/branding/ assets already are), or R2 when it is (same reasoning
// as recordings — see r2.js and the README's "Call recordings" section:
// local disk doesn't survive a redeploy/restart on most hosts). Either way
// the served URL keeps the same /branding/groups/<id>/<file> shape;
// serveStatic tries local disk first and falls back to a redirect to R2 if
// R2 is configured and the file isn't sitting on local disk right now, so
// nothing else (the kiosk client, the admin dashboard) needs to know which
// backend actually holds a given image.
const KIOSK_GROUP_BRANDING_DIR = path.join(PUBLIC_DIR, 'branding', 'groups');
const MAX_BRANDING_UPLOAD_BYTES = 8 * 1024 * 1024; // JSON body cap — covers base64 overhead on a ~5MB image
const MAX_BRANDING_IMAGE_BYTES = 5 * 1024 * 1024; // decoded image size cap, per file
const BRANDING_URL_TTL_SECONDS = 300; // short-lived — reminted on every serveStatic fallback, never stored
const BRANDING_IMAGE_EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
};

/** Decodes a `data:image/...;base64,...` string, validating its type and size. Throws with a message safe to show the admin. */
function decodeBrandingImage(dataUrl, { allowSvg }) {
  const match = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([a-zA-Z0-9+/=\s]+)$/.exec(dataUrl || '');
  if (!match) throw new Error('That doesn\'t look like an image file.');
  const mime = match[1].toLowerCase();
  const ext = BRANDING_IMAGE_EXT_BY_MIME[mime];
  if (!ext || (mime === 'image/svg+xml' && !allowSvg)) {
    throw new Error(allowSvg ? 'Use a PNG, JPEG, WEBP, or SVG image.' : 'Use a PNG, JPEG, or WEBP image.');
  }
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > MAX_BRANDING_IMAGE_BYTES) throw new Error('Image is too large (max 5MB).');
  return { buf, ext, mime };
}

// Every extension a branding image could have been saved under (across
// re-uploads that change format, e.g. png -> jpg) — used to sweep away
// leftovers on re-upload/removal/group-deletion so an old file never keeps
// being served alongside — or instead of — a newer one.
const BRANDING_IMAGE_EXTS = ['.png', '.jpg', '.webp', '.svg'];

/** Best-effort delete of every possible `<baseName>.*` R2 object for a
 *  kiosk group — a no-op when R2 isn't configured. Mirrors
 *  clearBrandingFile's local-disk sweep, just against R2 instead (R2 has
 *  no directory listing needed here since the extension set is small and
 *  fixed, and deleteObject() already swallows a 404 for one that was never
 *  uploaded). */
async function clearBrandingObjectsR2(groupId, baseName) {
  if (!r2.configured) return;
  await Promise.all(
    BRANDING_IMAGE_EXTS.map((ext) => r2.deleteObject(`branding/groups/${groupId}/${baseName}${ext}`))
  );
}

/** Persists one branding image (logo or background) for a kiosk group — to
 *  R2 when configured, local disk otherwise — and returns the URL to store
 *  on branding.<baseName>Url. Sweeps both backends first: a group could
 *  have a leftover on local disk from before R2 was configured (or vice
 *  versa) or under a different extension from a previous upload, and
 *  either would otherwise keep being served alongside — or instead of —
 *  this new one. */
async function saveBrandingImage(id, groupDir, baseName, buf, ext, mime) {
  clearBrandingFile(groupDir, baseName);
  await clearBrandingObjectsR2(id, baseName);
  if (r2.configured) {
    try {
      await r2.putObject(`branding/groups/${id}/${baseName}${ext}`, buf, mime);
      return `/branding/groups/${id}/${baseName}${ext}?v=${Date.now()}`;
    } catch (err) {
      // Same resilience as recordings' R2 upload (see finalizeRecording):
      // don't fail the admin's upload over a transient R2 hiccup — save it
      // to local disk instead and say so, rather than losing it outright.
      console.error(`[branding] R2 upload failed for group ${id}'s ${baseName}, saving to local disk instead (won't survive a restart — see README):`, err.message);
    }
  }
  fs.mkdirSync(groupDir, { recursive: true });
  fs.writeFileSync(path.join(groupDir, `${baseName}${ext}`), buf);
  return `/branding/groups/${id}/${baseName}${ext}?v=${Date.now()}`;
}

/** Removes one branding image override from whichever backend(s) might hold it. */
async function removeBrandingImage(groupDir, id, baseName) {
  clearBrandingFile(groupDir, baseName);
  await clearBrandingObjectsR2(id, baseName);
}

/** Deletes any existing `<baseName>.*` file in `dir` — run before writing a
 *  fresh upload so re-uploading in a different format (e.g. png → jpg)
 *  doesn't leave the old file behind, still being served alongside it. */
function clearBrandingFile(dir, baseName) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const entry of entries) {
    if (entry.startsWith(`${baseName}.`)) {
      try { fs.unlinkSync(path.join(dir, entry)); } catch { /* ignore */ }
    }
  }
}

// ---- Languages -----------------------------------------------------------
// WORLD_LANGUAGES is the full ISO 639-1 catalog (~180 languages) — every
// language the admin dashboard *could* turn on, not what any one property
// actually uses. Which subset is actually offered for tagging agents and
// picked by guests is admin-editable at runtime (CONFIG.enabledLanguages,
// managed from Configuration > Languages, POST /api/admin/languages) rather
// than a fixed list baked into this file, so growing or shrinking the active
// set no longer needs a code change or redeploy.
const WORLD_LANGUAGES = [
  { code: 'aa', label: 'Afar' }, { code: 'ab', label: 'Abkhazian' }, { code: 'af', label: 'Afrikaans' },
  { code: 'ak', label: 'Akan' }, { code: 'am', label: 'Amharic' }, { code: 'an', label: 'Aragonese' },
  { code: 'ar', label: 'Arabic' }, { code: 'as', label: 'Assamese' }, { code: 'av', label: 'Avaric' },
  { code: 'ay', label: 'Aymara' }, { code: 'az', label: 'Azerbaijani' }, { code: 'ba', label: 'Bashkir' },
  { code: 'be', label: 'Belarusian' }, { code: 'bg', label: 'Bulgarian' }, { code: 'bh', label: 'Bihari' },
  { code: 'bi', label: 'Bislama' }, { code: 'bm', label: 'Bambara' }, { code: 'bn', label: 'Bengali' },
  { code: 'bo', label: 'Tibetan' }, { code: 'br', label: 'Breton' }, { code: 'bs', label: 'Bosnian' },
  { code: 'ca', label: 'Catalan' }, { code: 'ce', label: 'Chechen' }, { code: 'ch', label: 'Chamorro' },
  { code: 'co', label: 'Corsican' }, { code: 'cr', label: 'Cree' }, { code: 'cs', label: 'Czech' },
  { code: 'cu', label: 'Church Slavic' }, { code: 'cv', label: 'Chuvash' }, { code: 'cy', label: 'Welsh' },
  { code: 'da', label: 'Danish' }, { code: 'de', label: 'German' }, { code: 'dv', label: 'Divehi' },
  { code: 'dz', label: 'Dzongkha' }, { code: 'ee', label: 'Ewe' }, { code: 'el', label: 'Greek' },
  { code: 'en', label: 'English' }, { code: 'eo', label: 'Esperanto' }, { code: 'es', label: 'Spanish' },
  { code: 'et', label: 'Estonian' }, { code: 'eu', label: 'Basque' }, { code: 'fa', label: 'Persian' },
  { code: 'ff', label: 'Fulah' }, { code: 'fi', label: 'Finnish' }, { code: 'fj', label: 'Fijian' },
  { code: 'fo', label: 'Faroese' }, { code: 'fr', label: 'French' }, { code: 'fy', label: 'Western Frisian' },
  { code: 'ga', label: 'Irish' }, { code: 'gd', label: 'Scottish Gaelic' }, { code: 'gl', label: 'Galician' },
  { code: 'gn', label: 'Guarani' }, { code: 'gu', label: 'Gujarati' }, { code: 'gv', label: 'Manx' },
  { code: 'ha', label: 'Hausa' }, { code: 'he', label: 'Hebrew' }, { code: 'hi', label: 'Hindi' },
  { code: 'ho', label: 'Hiri Motu' }, { code: 'hr', label: 'Croatian' }, { code: 'ht', label: 'Haitian Creole' },
  { code: 'hu', label: 'Hungarian' }, { code: 'hy', label: 'Armenian' }, { code: 'hz', label: 'Herero' },
  { code: 'ia', label: 'Interlingua' }, { code: 'id', label: 'Indonesian' }, { code: 'ie', label: 'Interlingue' },
  { code: 'ig', label: 'Igbo' }, { code: 'ii', label: 'Sichuan Yi' }, { code: 'ik', label: 'Inupiaq' },
  { code: 'io', label: 'Ido' }, { code: 'is', label: 'Icelandic' }, { code: 'it', label: 'Italian' },
  { code: 'iu', label: 'Inuktitut' }, { code: 'ja', label: 'Japanese' }, { code: 'jv', label: 'Javanese' },
  { code: 'ka', label: 'Georgian' }, { code: 'kg', label: 'Kongo' }, { code: 'ki', label: 'Kikuyu' },
  { code: 'kj', label: 'Kuanyama' }, { code: 'kk', label: 'Kazakh' }, { code: 'kl', label: 'Kalaallisut' },
  { code: 'km', label: 'Khmer' }, { code: 'kn', label: 'Kannada' }, { code: 'ko', label: 'Korean' },
  { code: 'kr', label: 'Kanuri' }, { code: 'ks', label: 'Kashmiri' }, { code: 'ku', label: 'Kurdish' },
  { code: 'kv', label: 'Komi' }, { code: 'kw', label: 'Cornish' }, { code: 'ky', label: 'Kyrgyz' },
  { code: 'la', label: 'Latin' }, { code: 'lb', label: 'Luxembourgish' }, { code: 'lg', label: 'Ganda' },
  { code: 'li', label: 'Limburgish' }, { code: 'ln', label: 'Lingala' }, { code: 'lo', label: 'Lao' },
  { code: 'lt', label: 'Lithuanian' }, { code: 'lu', label: 'Luba-Katanga' }, { code: 'lv', label: 'Latvian' },
  { code: 'mg', label: 'Malagasy' }, { code: 'mh', label: 'Marshallese' }, { code: 'mi', label: 'Maori' },
  { code: 'mk', label: 'Macedonian' }, { code: 'ml', label: 'Malayalam' }, { code: 'mn', label: 'Mongolian' },
  { code: 'mr', label: 'Marathi' }, { code: 'ms', label: 'Malay' }, { code: 'mt', label: 'Maltese' },
  { code: 'my', label: 'Burmese' }, { code: 'na', label: 'Nauru' }, { code: 'nb', label: 'Norwegian Bokmål' },
  { code: 'nd', label: 'North Ndebele' }, { code: 'ne', label: 'Nepali' }, { code: 'ng', label: 'Ndonga' },
  { code: 'nl', label: 'Dutch' }, { code: 'nn', label: 'Norwegian Nynorsk' }, { code: 'no', label: 'Norwegian' },
  { code: 'nr', label: 'South Ndebele' }, { code: 'nv', label: 'Navajo' }, { code: 'ny', label: 'Chichewa' },
  { code: 'oc', label: 'Occitan' }, { code: 'oj', label: 'Ojibwe' }, { code: 'om', label: 'Oromo' },
  { code: 'or', label: 'Odia' }, { code: 'os', label: 'Ossetian' }, { code: 'pa', label: 'Punjabi' },
  { code: 'pi', label: 'Pali' }, { code: 'pl', label: 'Polish' }, { code: 'ps', label: 'Pashto' },
  { code: 'pt', label: 'Portuguese' }, { code: 'qu', label: 'Quechua' }, { code: 'rm', label: 'Romansh' },
  { code: 'rn', label: 'Kirundi' }, { code: 'ro', label: 'Romanian' }, { code: 'ru', label: 'Russian' },
  { code: 'rw', label: 'Kinyarwanda' }, { code: 'sa', label: 'Sanskrit' }, { code: 'sc', label: 'Sardinian' },
  { code: 'sd', label: 'Sindhi' }, { code: 'se', label: 'Northern Sami' }, { code: 'sg', label: 'Sango' },
  { code: 'si', label: 'Sinhala' }, { code: 'sk', label: 'Slovak' }, { code: 'sl', label: 'Slovenian' },
  { code: 'sm', label: 'Samoan' }, { code: 'sn', label: 'Shona' }, { code: 'so', label: 'Somali' },
  { code: 'sq', label: 'Albanian' }, { code: 'sr', label: 'Serbian' }, { code: 'ss', label: 'Swati' },
  { code: 'st', label: 'Southern Sotho' }, { code: 'su', label: 'Sundanese' }, { code: 'sv', label: 'Swedish' },
  { code: 'sw', label: 'Swahili' }, { code: 'ta', label: 'Tamil' }, { code: 'te', label: 'Telugu' },
  { code: 'tg', label: 'Tajik' }, { code: 'th', label: 'Thai' }, { code: 'ti', label: 'Tigrinya' },
  { code: 'tk', label: 'Turkmen' }, { code: 'tl', label: 'Tagalog' }, { code: 'tn', label: 'Tswana' },
  { code: 'to', label: 'Tongan' }, { code: 'tr', label: 'Turkish' }, { code: 'ts', label: 'Tsonga' },
  { code: 'tt', label: 'Tatar' }, { code: 'tw', label: 'Twi' }, { code: 'ty', label: 'Tahitian' },
  { code: 'ug', label: 'Uyghur' }, { code: 'uk', label: 'Ukrainian' }, { code: 'ur', label: 'Urdu' },
  { code: 'uz', label: 'Uzbek' }, { code: 've', label: 'Venda' }, { code: 'vi', label: 'Vietnamese' },
  { code: 'vo', label: 'Volapük' }, { code: 'wa', label: 'Walloon' }, { code: 'wo', label: 'Wolof' },
  { code: 'xh', label: 'Xhosa' }, { code: 'yi', label: 'Yiddish' }, { code: 'yo', label: 'Yoruba' },
  { code: 'za', label: 'Zhuang' }, { code: 'zh', label: 'Chinese (Mandarin)' }, { code: 'zu', label: 'Zulu' },
];
const WORLD_LANGUAGE_CODES = new Set(WORLD_LANGUAGES.map((l) => l.code));
const WORLD_LANGUAGE_LABEL = new Map(WORLD_LANGUAGES.map((l) => [l.code, l.label]));
const DEFAULT_LANGUAGE = 'en';
// What a brand-new install starts out with enabled — the same 12 this
// project shipped with before the world catalog existed. Just a starting
// point: the admin can enable/disable anything from here on (see
// CONFIG.enabledLanguages, below, and the Configuration > Languages panel).
const DEFAULT_ENABLED_LANGUAGES = ['en', 'es', 'fr', 'de', 'zh', 'ja', 'ko', 'ar', 'pt', 'ru', 'it', 'hi'];

/** The set of language codes an admin currently has switched on — always includes the default, so the picker/tagging UI can never end up with zero usable options. */
function enabledLanguageCodes() {
  const stored = Array.isArray(CONFIG.enabledLanguages) ? CONFIG.enabledLanguages : DEFAULT_ENABLED_LANGUAGES;
  const codes = new Set(stored.filter((c) => WORLD_LANGUAGE_CODES.has(c)));
  codes.add(DEFAULT_LANGUAGE);
  return codes;
}
/** {code,label} entries for just the currently-enabled languages, in WORLD_LANGUAGES order. This is what kiosk.js/agent.js/admin.js's agent-tagging UI see as "the" language list. */
function supportedLanguages() {
  const codes = enabledLanguageCodes();
  return WORLD_LANGUAGES.filter((l) => codes.has(l.code));
}
function languageLabel(code) {
  return WORLD_LANGUAGE_LABEL.get(code) || code;
}
/** Filters+dedupes a client-supplied language list down to only currently-enabled codes. */
function normalizeLanguages(input) {
  if (!Array.isArray(input)) return [];
  const codes = enabledLanguageCodes();
  return [...new Set(input.filter((c) => codes.has(c)))];
}

// ---- Admin dashboard auth ---------------------------------------------
// Named admin accounts (id, name, password), same demo-grade approach and
// shape as AGENTS — swap for real auth before this handles anything that
// matters. Every admin account has identical full access; there are no
// separate roles. Auth is just "does this request's X-Admin-Password
// header match ANY admin account's password" (no sessions/cookies — see
// handleAdminApi below); which account matched is only used to know who's
// who (e.g. so an admin can't remove their own account out from under
// themselves — see the DELETE endpoint below).
const ADMINS_FILE = path.join(__dirname, 'admins.json');
// Tracks whether admins.json already existed on disk (as opposed to this
// being a brand-new install, or the first boot after upgrading from the
// old single shared admin password) — main() below uses this to decide
// whether the one-time migration from that old scheme needs to run, so an
// existing deploy's admin isn't locked out by the upgrade.
let adminsFileExisted = true;
function readLocalAdminsFile() {
  try {
    return JSON.parse(fs.readFileSync(ADMINS_FILE, 'utf8'));
  } catch {
    adminsFileExisted = false;
    return [{ id: crypto.randomUUID(), name: 'Admin', password: 'letmein' }];
  }
}
let ADMINS = readLocalAdminsFile(); // replaced with the real Redis-backed list (and migrated from any pre-existing single admin password) during startup, see main() below

/** Saves the current ADMINS array. Returns true only if it actually reached persistent storage. */
async function saveAdmins() {
  try {
    fs.writeFileSync(ADMINS_FILE, JSON.stringify(ADMINS, null, 2));
  } catch (err) {
    console.error('Could not write admins.json locally (non-fatal):', err.message);
  }
  return store.persistAdmins(ADMINS);
}

/** The admin account that signed this request — always set once past the auth check in handleAdminApi. */
function currentAdmin(req) {
  return req.admin;
}

// ---- Passwords are stored only as hashes (see passwords.js) ------------
const hashPassword = (pw) => passwords.hash(pw, AGENTS, KIOSKS, ADMINS);
async function setPassword(record, pw) {
  record.passwordHash = await hashPassword(pw);
  delete record.password;
}
const publicList = (list) => list.map(passwords.publicRecord);
const publicKiosks = () => KIOSKS.map((k) => ({ ...passwords.publicRecord(k), sessionActive: kioskSessions.has(k.id) }));

/**
 * Hashes any record that still has a plain `password`: older data, the default
 * accounts, or a password typed into the stored data by hand to recover access.
 */
async function hashStoredPasswords(list) {
  let changed = 0;
  for (const record of list) {
    if (record.password === undefined) continue;
    await setPassword(record, String(record.password));
    changed += 1;
  }
  return changed;
}

/**
 * Reads the OLD single shared admin password (admin.json's `.password`
 * field), from before named admin accounts existed. Used only by the
 * one-time migration in main() below — every other admin.json read/write
 * in this file now goes through ADMINS/admins.json instead.
 */
function readLegacyAdminPassword() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'admin.json'), 'utf8')).password;
  } catch {
    return 'letmein';
  }
}

// ---- App config (video call configuration) -----------------------------
// Currently just the max hold duration, but this is the one place to add
// more admin-tunable video-call settings later. Same seed/fallback pattern
// as the admin password: a local config.json is the seed for a brand-new
// Redis database and the fallback when Redis isn't configured.
const CONFIG_FILE = path.join(__dirname, 'config.json');
// ---- Rich text (consent notice, footer pop-ups) -------------------------
// The admin editor produces simple HTML. This keeps only a fixed set of tags
// and a few safe style properties, so whatever is stored can be shown on the
// kiosk. (The kiosk and editor filter it again in public/richtext.js.)
const RT_TAGS = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'span', 'div', 'blockquote']);
const RT_DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'title', 'head']);
const RT_FONT_STACKS = {
  'arial': "Arial, Helvetica, sans-serif", 'georgia': 'Georgia, serif', 'times new roman': "'Times New Roman', Times, serif",
  'verdana': 'Verdana, Geneva, sans-serif', 'trebuchet ms': "'Trebuchet MS', sans-serif", 'tahoma': 'Tahoma, Geneva, sans-serif',
  'courier new': "'Courier New', monospace",
};
const RT_SIZE_KEYWORDS = { 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 };
function rtCleanStyle(text) {
  const out = [];
  String(text || '').split(';').forEach((decl) => {
    const i = decl.indexOf(':');
    if (i < 0) return;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).trim();
    if (prop === 'color') {
      if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(val)) out.push('color: ' + val);
      else {
        const m = val.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*[\d.]+\s*)?\)$/i);
        if (m) out.push(`color: rgb(${Math.min(255, +m[1])}, ${Math.min(255, +m[2])}, ${Math.min(255, +m[3])})`);
      }
    } else if (prop === 'font-size') {
      const v = val.toLowerCase();
      if (RT_SIZE_KEYWORDS[v]) out.push(`font-size: ${RT_SIZE_KEYWORDS[v]}px`);
      else { const m = v.match(/^(\d+(?:\.\d+)?)px$/); if (m && Math.round(+m[1]) >= 8 && Math.round(+m[1]) <= 96) out.push(`font-size: ${Math.round(+m[1])}px`); }
    } else if (prop === 'font-family') {
      const first = val.split(',')[0].replace(/["']/g, '').trim().toLowerCase();
      if (RT_FONT_STACKS[first]) out.push('font-family: ' + RT_FONT_STACKS[first]);
    } else if (prop === 'text-align' && /^(left|center|right|justify)$/i.test(val)) out.push('text-align: ' + val.toLowerCase());
    else if (prop === 'font-weight' && /^(bold|700|800|900)$/i.test(val)) out.push('font-weight: bold');
    else if (prop === 'font-style' && /^italic$/i.test(val)) out.push('font-style: italic');
    else if (prop === 'text-decoration' && /^underline$/i.test(val)) out.push('text-decoration: underline');
  });
  return out.join('; ');
}
function rtLooksLikeHtml(t) { return /<\/?[a-zA-Z][^>]*>/.test(String(t || '')); }
function rtIsEmpty(html) { return !String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, ''); }
/** Whitelist-based HTML cleaner (no DOM on the server, so a small tokenizer). Plain text with no tags is returned unchanged. */
function sanitizeRichText(input) {
  const src = String(input || '');
  if (!rtLooksLikeHtml(src)) return src;
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|<|[^<]+/g;
  let out = '';
  let skipDepth = 0, skipTag = null;
  let m;
  while ((m = re.exec(src))) {
    const tok = m[0];
    if (tok.startsWith('<!--')) continue;
    if (m[2] === undefined) { // text (or a stray "<")
      if (skipDepth) continue;
      out += tok === '<' ? '&lt;' : tok.replace(/>/g, '&gt;');
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (skipDepth) {
      if (tag === skipTag) skipDepth += closing ? -1 : 1;
      continue;
    }
    if (RT_DROP.has(tag)) { if (!closing) { skipDepth = 1; skipTag = tag; } continue; }
    if (tag === 'font') { // old-style tags from some browsers -> a span with safe styles
      if (closing) { out += '</span>'; continue; }
      const attrs = m[3];
      const get = (n) => { const a = attrs.match(new RegExp('\\b' + n + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i')); return a ? (a[1] ?? a[2] ?? a[3] ?? '') : ''; };
      const decls = [];
      if (get('face')) decls.push('font-family: ' + get('face'));
      if (get('color')) decls.push('color: ' + get('color'));
      const sz = { 1: 10, 2: 13, 3: 16, 4: 18, 5: 24, 6: 32, 7: 48 }[get('size')];
      if (sz) decls.push('font-size: ' + sz + 'px');
      const st = rtCleanStyle(decls.join('; '));
      out += st ? `<span style="${st}">` : '<span>';
      continue;
    }
    if (!RT_TAGS.has(tag)) continue; // unknown tag: drop the tag, keep its contents
    if (closing) { if (tag !== 'br') out += `</${tag}>`; continue; }
    if (tag === 'br') { out += '<br>'; continue; }
    const sm = m[3].match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const st = sm ? rtCleanStyle(sm[1] ?? sm[2]) : '';
    out += st ? `<${tag} style="${st}">` : `<${tag}>`;
  }
  return out;
}

const DEFAULT_CONSENT_BODY = "Please be informed that all video-call sessions conducted through this kiosk are automatically recorded, including video and audio, for service quality assurance, security, training and dispute resolution purposes.\n\nBy proceeding, you consent to the activation of the kiosk's camera and microphone, the recording of your video-call session, and the collection and processing of your personal information.\n\nAll recordings and personal information will be securely maintained, accessible only to authorised personnel and retained in accordance with our data retention policy and the Personal Data Protection Act 2010 (Malaysia).\n\nYou may terminate the video call at any time.\n\nBy selecting **“I Agree & Continue”**, you acknowledge that you have read, understood and consented to the above Privacy Notice and our Privacy Policy.\n\nIf you do not consent, please select “Decline” and seek assistance through an alternative customer service channel.";
const DEFAULT_CONFIG = { maxHoldSeconds: 300, enabledLanguages: DEFAULT_ENABLED_LANGUAGES, logoSizePx: 72, recordingQuality: 'standard', recordingRetentionDays: 30, agentsCanPlayRecordings: false, consentEnabled: true, footerEnabled: true, footerTagline: 'Your privacy, security and comfort are important to us.', footerPrivacyLabel: 'Privacy Policy', footerPrivacyBody: '', footerTermsLabel: 'Terms & Conditions of Use', footerTermsBody: '', footerCopyright: '\u00a9 {year} All rights reserved.', consentTitle: 'Privacy Notice & Consent', consentIntro: 'Your privacy is important to us.', consentBody: DEFAULT_CONSENT_BODY, consentAgreeLabel: 'I Agree & Continue', consentDeclineLabel: 'Decline', kioskChatPresets: ['I have a question', 'I need something for my room'], kioskChatProvider: 'builtin', kioskChatScriptUrl: 'https://tools.roomie.my/webchat/1575/webchat.js' }; // 5 minutes hold, 72px logo (the original hardcoded kiosk.css value)
const MIN_HOLD_SECONDS = 10;
const MAX_HOLD_SECONDS = 3600; // 1 hour — generous ceiling, not a recommendation
const MIN_LOGO_SIZE_PX = 24;
const MAX_LOGO_SIZE_PX = 320;
const RECORDING_QUALITIES = ['high', 'standard', 'low', 'audio'];
const MAX_RECORDING_RETENTION_DAYS = 3650;
function readLocalConfigFile() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
let CONFIG = readLocalConfigFile(); // replaced with the real Redis-backed value during startup, see main() below

/** Saves the current app config. Returns true only if it actually reached persistent storage. */
async function saveConfig() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(CONFIG, null, 2));
  } catch (err) {
    console.error('Could not write config.json locally (non-fatal):', err.message);
  }
  return store.persistConfig(CONFIG);
}

const MAX_WAIT_WARN_MS = 60 * 1000; // client shows a "still connecting" notice
// Only applies when Redis isn't configured — call history is then purely
// in-memory (same as before), so it's capped to avoid unbounded growth.
// With Redis configured, history is persisted and effectively unlimited
// (store.js has its own much higher safety cap).
const LOCAL_ONLY_CALL_LOG_LIMIT = 200;

// ======================================================================
// Minimal WebSocket server (RFC 6455), no dependencies.
// ======================================================================

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WSConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.alive = true;
    // Heartbeat bookkeeping for the keepalive interval below (separate from
    // `alive`, which just means "hasn't been torn down yet"). Starts true so
    // a brand-new connection isn't terminated before its first ping cycle.
    // See the interval's own comment for why this exists at all.
    this.heartbeatOk = true;
    this.onMessage = null;
    this.onClose = null;
    this.connectedAt = Date.now();
    // Why this connection ended — first reason recorded wins. Read by the
    // kiosk onClose handler to log each drop.
    this.closeReason = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => { this._noteClose('socket closed without a close frame (network dropped / tab killed / proxy cut it)'); this._close(); });
    socket.on('error', (err) => { this._noteClose('socket error: ' + ((err && (err.code || err.message)) || 'unknown')); this._close(); });
    // The socket is upgraded from an http.Server connection, which leaves
    // it in half-open mode: when the remote side sends FIN we get 'end',
    // but the socket won't finish its own side (and so never emits
    // 'close') until we explicitly end it too. Without this, a guest
    // closing a tab or losing network never gets cleaned up server-side.
    socket.on('end', () => { this._noteClose('remote side ended the connection without a close frame (network dropped / tab killed / proxy cut it)'); this._close(); this.socket.destroy(); });
  }

  _noteClose(reason) {
    if (!this.closeReason) this.closeReason = reason;
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      this._parseFrames();
    } catch (err) {
      console.error('WS frame parse error, closing this connection:', err);
      this._noteClose('frame parse error: ' + (err && err.message));
      this._close();
      try { this.socket.destroy(); } catch { /* already gone */ }
    }
  }

  _parseFrames() {
    // Loop: there may be several frames queued up in the buffer.
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const hi = this.buffer.readUInt32BE(offset);
        const lo = this.buffer.readUInt32BE(offset + 4);
        payloadLen = hi * 2 ** 32 + lo;
        offset += 8;
      }

      let maskKey = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.buffer.length < offset + payloadLen) return; // wait for more data

      let payload = this.buffer.subarray(offset, offset + payloadLen);
      if (masked) {
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
        payload = unmasked;
      }

      this.buffer = this.buffer.subarray(offset + payloadLen);
      this._handleFrame(opcode, fin, payload);
    }
  }

  _handleFrame(opcode, fin, payload) {
    if (opcode === 0x8) { // close
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : null;
      const text = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this._noteClose('client sent a close frame (code ' + (code === null ? 'none' : code) + (text ? ', "' + text + '"' : '') + ') — page reload/navigation, tab closed, or the browser dropped the socket');
      this._sendRaw(0x8, Buffer.alloc(0));
      this.socket.end();
      return;
    }
    if (opcode === 0x9) { // ping -> pong
      this._sendRaw(0xa, payload);
      return;
    }
    if (opcode === 0xa) { // pong — proof this connection is still actually alive, see the keepalive interval below
      this.heartbeatOk = true;
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      this._fragments = [payload];
      this._fragOpcode = opcode;
    } else if (opcode === 0x0) {
      if (this._fragments) this._fragments.push(payload);
    }

    if (fin && this._fragments) {
      const full = Buffer.concat(this._fragments);
      this._fragments = null;
      if (this.onMessage) {
        try {
          this.onMessage(full.toString('utf8'));
        } catch (err) {
          console.error('message handler error', err);
        }
      }
    }
  }

  _close() {
    if (!this.alive) return;
    this.alive = false;
    if (this.onClose) this.onClose();
  }

  _sendRaw(opcode, payload) {
    if (!this.alive) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
      header.writeUInt32BE(len % 2 ** 32, 6);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this._close();
    }
  }

  send(obj) {
    this._sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  ping() {
    this._sendRaw(0x9, Buffer.alloc(0));
  }

  close(reason) {
    this._noteClose(reason || 'server closed the connection');
    this._sendRaw(0x8, Buffer.alloc(0));
    this.socket.end();
  }

  /**
   * Forcibly tears down a connection the keepalive interval has decided is
   * dead (missed a pong). Unlike close(), this doesn't bother with a
   * graceful close-frame handshake — a connection that isn't answering pings
   * isn't going to answer that either — it just runs the same cleanup a
   * real socket 'close'/'error' would (via _close(), which fires onClose())
   * and drops the underlying TCP socket immediately.
   */
  terminate(reason) {
    this._noteClose(reason || 'terminated by server');
    this._close();
    try { this.socket.destroy(); } catch { /* already gone */ }
  }
}

function acceptWebSocket(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', '',
  ].join('\r\n');
  socket.write(headers);
  return new WSConnection(socket);
}

// ======================================================================
// Static file server
// ======================================================================

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // .jpg/.jpeg/.webp: added for the kiosk's branding/background.* image —
  // see public/kiosk.css and the README's "Customizing the kiosk's
  // branding" section. Without a matching Content-Type here, a browser
  // won't reliably treat the file as a usable CSS background image.
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function serveStatic(req, res) {
  let reqPath = decodeURIComponent(req.url.split('?')[0]);
  if (reqPath === '/') reqPath = '/kiosk.html';
  if (reqPath === '/agent') reqPath = '/agent.html';
  if (reqPath === '/admin') reqPath = '/admin.html';
  if (reqPath === '/login') reqPath = '/login.html';
  if (reqPath === '/sw.js') { /* service worker: served from the root so it can control /agent */ }
  const filePath = path.normalize(path.join(PUBLIC_DIR, reqPath));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // Uploaded kiosk-group branding images (logo/background) are stored
      // on R2 instead of local disk when R2 is configured — see
      // saveBrandingImage — because local disk doesn't survive a
      // redeploy/restart on most hosts. So a branding path missing here
      // doesn't necessarily mean it doesn't exist at all: mint a
      // short-lived redirect to R2 before giving up with a 404. (The
      // site-wide default assets under public/branding/ — logo.svg,
      // background.jpg — are checked-in files, never uploads, so this only
      // ever applies to the /branding/groups/ subpath.)
      if (r2.configured && reqPath.startsWith('/branding/groups/')) {
        try {
          const redirectUrl = r2.getPresignedUrl(reqPath.slice(1), BRANDING_URL_TTL_SECONDS);
          res.writeHead(302, { Location: redirectUrl });
          res.end();
          return;
        } catch (redirectErr) {
          console.error('[branding] could not mint an R2 URL for', reqPath, '—', redirectErr.message);
          // fall through to the plain 404 below
        }
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    // Bandwidth savers (the host's free tier is metered): conditional requests
    // (a reload of an unchanged file costs ~200 bytes), compression for text,
    // and a day of caching for images, which rarely change.
    fs.stat(filePath, (statErr, st) => {
      const etag = statErr ? null : `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      const isImage = /^\.(png|jpg|jpeg|webp|ico|svg)$/.test(ext) && reqPath.startsWith('/branding/');
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': isImage ? 'public, max-age=86400' : 'no-cache',
        Vary: 'Accept-Encoding',
      };
      if (etag) {
        headers.ETag = etag;
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
      }
      sendMaybeCompressed(req, res, 200, headers, data, etag ? filePath + etag : null);
    });
  });
}

const COMPRESSIBLE_RE = /^(text\/|application\/json|application\/javascript|image\/svg)/;
const compressedCache = new Map(); // cache key (file + etag + encoding) -> Buffer
/** Sends `data`, gzip/brotli-compressed when the client accepts it and it is worth it. */
function sendMaybeCompressed(req, res, status, headers, data, cacheKey) {
  const type = String(headers['Content-Type'] || '');
  const accept = String((req && req.headers['accept-encoding']) || '');
  const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
  if (!enc || data.length < 1024 || !COMPRESSIBLE_RE.test(type)) {
    res.writeHead(status, { ...headers, 'Content-Length': data.length });
    res.end(data);
    return;
  }
  const key = cacheKey ? `${cacheKey}|${enc}` : null;
  let out = key ? compressedCache.get(key) : null;
  if (!out) {
    out = enc === 'br'
      ? zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: key ? 5 : 3 } })
      : zlib.gzipSync(data, { level: key ? 6 : 4 });
    if (key) { if (compressedCache.size > 200) compressedCache.clear(); compressedCache.set(key, out); }
  }
  res.writeHead(status, { ...headers, 'Content-Encoding': enc, 'Content-Length': out.length });
  res.end(out);
}

// ======================================================================
// Front-desk call routing state
// ======================================================================

let nextCallId = 1;
/**
 * callId -> {
 *   topic, kioskId, language, guestConn, agentConn, agentId, agentName,
 *   queuedAt, answeredAt, notes,
 *   onHold, holdStartedAt, holdSecondsTotal, holdCount, holdWarnTimer, holdExpireTimer,
 *   transferredFrom, transferNote, transferCount,
 * }
 * The hold fields track HOLD (see "Call hold" section below): whether the
 * call is on hold right now, when the current hold began, accumulated hold
 * seconds across every hold during this call (added to holdSecondsTotal
 * each time a hold ends), how many times it's been put on hold, and the
 * two scheduled timers (30s warning + auto-resume) for the hold in progress.
 *
 * The transfer fields (see "Call transfer" section below) carry context
 * from the last transfer, if any: which agent handed the call off, the
 * note they left, and how many times this call has been transferred in
 * total. `language` is the guest's picked language — normally fixed for
 * the life of the call, but a transfer can change it (e.g. the answering
 * agent realizes the guest actually needs a different language than they
 * initially picked).
 */
const calls = new Map();
/** ordered array of callIds waiting for an agent */
const queue = [];
/** all connected agent sockets, for queue broadcasts */
const agentConns = new Set();
/** every live connection (guest + agent), so keepalive pings reach everyone */
const allConns = new Set();
// Which connection currently "owns" each kiosk account's session — keyed by
// kiosk id, one entry per kiosk at most. This is what makes a kiosk login
// exclusive: a second login attempt for a kiosk already in here is rejected
// (see handleGuestConnection's 'kiosk-login' handling) rather than allowed
// to sign in alongside the first, the way agents can today. Entries are
// removed the moment that connection closes (clean sign-out, tab closed, or
// the heartbeat below finally notices a dead connection) — never on a timer
// — so a kiosk that's actually offline doesn't stay "signed in" for long.
const kioskSessions = new Map();

const callLog = [];
/**
 * Calls that were never answered — the guest gave up waiting or lost their
 * connection before an agent picked up. Kept separate from callLog (not
 * merged in with a null agent/answeredAt) because callLog's stats math
 * (statsForEntries, entriesForAgent, computeAgentStats, and the dashboard's
 * date-range filter) all assume every entry has a real answeredAt — mixing
 * in unanswered calls would corrupt those averages rather than just adding
 * a zero.
 */
const missedCallLog = [];

/**
 * Every finished stretch an agent spent set to "Busy" — {agentId, agentName,
 * startedAt, endedAt} — for the admin dashboard's "Busy time per day". A
 * stretch is closed (and appended here) when the agent goes back Online or
 * their connection closes (sign-out, tab closed, dropped connection); a
 * stretch still open right now lives on the connection as conn.busySince and
 * is added at read time (see /api/admin/stats/busy). Busy time is only
 * counted while the agent is actually signed in.
 */
const busyLog = [];
const BUSY_LOG_LOCAL_ONLY_LIMIT = 20000; // same idea as LOCAL_ONLY_CALL_LOG_LIMIT: only trims when there's no Redis to hold the full history

/** Closes `conn`'s open busy stretch (if any) and records it. Safe to call when the agent isn't busy. */
function closeBusyStretch(conn) {
  if (!conn.busySince) return;
  const startedAt = conn.busySince;
  conn.busySince = null;
  const endedAt = Date.now();
  if (endedAt - startedAt < 1000) return; // a mis-click, not a status
  const agent = agentRecordFor(conn);
  const entry = { agentId: conn.agentId, agentName: agent ? agent.name : 'Unknown', startedAt, endedAt };
  busyLog.push(entry);
  if (!store.configured && busyLog.length > BUSY_LOG_LOCAL_ONLY_LIMIT) busyLog.shift();
  store.appendBusyEntry(entry).catch(() => {});
}

// ---- Live agent status + end-of-day snapshots ---------------------------
// Each agent on the roster is exactly one of: Online (signed in, set to
// Online), Busy (signed in, set to Busy) or Offline (not signed in). "On a
// call" is a SEPARATE count — an agent on a call is still counted under the
// status they had (Online or Busy). With the same agent signed in on two
// devices, they're Online if any device is Online.
//
// The admin's "Agent Status" chart shows one bar group per day. Past days
// come from a snapshot of every agent's status taken once a day at
// STATUS_SNAPSHOT_AT (default 23:59, server-local time — set TZ to the
// hotel's timezone, same as the recording filenames); today is live. History
// starts the day this was deployed.
const statusSnapshots = [];
const STATUS_SNAPSHOT_AT = /^\d{1,2}:\d{2}$/.test(process.env.STATUS_SNAPSHOT_AT || '') ? process.env.STATUS_SNAPSHOT_AT : '23:59';
const STATUS_SNAPSHOT_LOCAL_ONLY_LIMIT = 800;
const agentLastSignedOut = new Map(); // agentId -> ms of their last sign-out (this server run only)

function localDayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** {status:'online'|'busy'|'offline', since, onCall, callKioskId, callSince} for one roster agent right now. */
function liveStatusFor(agent) {
  const conns = [...agentConns].filter((c) => c.agentId === agent.id);
  let status = 'offline';
  let since = agentLastSignedOut.get(agent.id) || null;
  if (conns.length) {
    const online = conns.filter(isOnline);
    const pool = online.length ? online : conns;
    status = online.length ? 'online' : 'busy';
    since = Math.min(...pool.map((c) => (status === 'busy' ? (c.busySince || c.statusSince) : c.statusSince) || Date.now()));
  }
  const call = [...calls.values()].find((c) => c.agentId === agent.id && c.answeredAt);
  return { status, since, onCall: !!call, callKioskId: call ? call.kioskId : null, callSince: call ? call.answeredAt : null };
}

/** Seconds this agent spent set to Busy since `from` (merged across devices, including a stretch still open now). */
function busySecondsSince(agentId, from) {
  const now = Date.now();
  const iv = [];
  for (const e of busyLog) {
    if (e.agentId !== agentId) continue;
    const s = Math.max(e.startedAt, from);
    if (e.endedAt > s) iv.push([s, e.endedAt]);
  }
  for (const c of agentConns) {
    if (c.agentId === agentId && c.busySince) {
      const s = Math.max(c.busySince, from);
      if (now > s) iv.push([s, now]);
    }
  }
  iv.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curEnd = -Infinity;
  for (const [s, e] of iv) {
    const start = Math.max(s, curEnd);
    if (e > start) total += e - start;
    curEnd = Math.max(curEnd, e);
  }
  return Math.round(total / 1000);
}

/** Records every roster agent's current status as `dayKey`'s snapshot (once per day). */
function takeStatusSnapshot(dayKey) {
  if (statusSnapshots.some((s) => s.day === dayKey)) return;
  const entry = {
    day: dayKey,
    takenAt: Date.now(),
    agents: AGENTS.map((a) => ({ id: a.id, name: a.name, status: liveStatusFor(a).status })),
  };
  statusSnapshots.push(entry);
  if (!store.configured && statusSnapshots.length > STATUS_SNAPSHOT_LOCAL_ONLY_LIMIT) statusSnapshots.shift();
  store.appendStatusSnapshot(entry).catch(() => {});
  console.log(`[status] saved the ${dayKey} agent-status snapshot (${entry.agents.length} agents)`);
}

/** Takes today's snapshot once the clock reaches STATUS_SNAPSHOT_AT. Called every 30s, so a restart late in the day still catches it. */
function maybeTakeStatusSnapshot() {
  const now = new Date();
  const [h, m] = STATUS_SNAPSHOT_AT.split(':').map(Number);
  if (now.getHours() * 60 + now.getMinutes() >= h * 60 + m) takeStatusSnapshot(localDayKey(now.getTime()));
}

// ---- Agent password-reset requests ------------------------------------
// An agent who forgot their password can request a reset from the login
// screen (no auth needed, obviously — that's the whole point). This queues
// a request for the admin dashboard to show and act on. In-memory only,
// same as the live call queue above: these are short-lived operational
// items, not history worth persisting across a restart (see README).
const passwordResetRequests = [];
const PASSWORD_RESET_REQUESTS_LIMIT = 200; // safety cap, not a real limit — see LOCAL_ONLY_CALL_LOG_LIMIT above

function findAgentByName(name) {
  const norm = name.trim().toLowerCase();
  return AGENTS.find((a) => a.name.trim().toLowerCase() === norm);
}

/** The agent record for a logged-in agent connection (conn.agentId is set at login — see handleAgentConnection). */
function agentRecordFor(conn) {
  return AGENTS.find((a) => a.id === conn.agentId);
}

/** An agent's language tags, defaulting to the base language for a record that somehow has none (shouldn't happen post-migration, but keeps this safe). */
function agentLanguages(conn) {
  const agent = agentRecordFor(conn);
  return (agent && Array.isArray(agent.languages) && agent.languages.length) ? agent.languages : [DEFAULT_LANGUAGE];
}

/**
 * Whether `call` should be shown to (and answerable by) the agent on `conn`.
 * Normally that's just a language match. But if NOT ONE currently-connected
 * agent speaks the call's language, it's shown to everyone instead — a
 * guest should never be stranded in the queue forever just because nobody
 * on shift happens to be tagged for the language they picked.
 */
function queueVisibleTo(call, conn) {
  if (agentLanguages(conn).includes(call.language)) return true;
  return ![...agentConns].some((a) => agentLanguages(a).includes(call.language));
}

function broadcastQueue() {
  for (const a of agentConns) {
    const snapshot = queue
      .map((callId) => ({ callId, c: calls.get(callId) }))
      .filter(({ c }) => c && queueVisibleTo(c, a))
      .map(({ callId, c }) => ({
        callId,
        topic: c.topic,
        kioskId: c.kioskId,
        queuedAt: c.queuedAt,
        language: c.language,
        languageLabel: languageLabel(c.language),
        transferredFrom: c.transferredFrom || null,
        transferNote: c.transferNote || null,
      }));
    a.send({ type: 'queue-update', queue: snapshot });
  }
  syncBusyNotices();
}

/**
 * Whether the agent on `conn` has set themselves "online" (ready to take
 * calls) rather than "busy". Set by the agent's own Online/Busy toggle
 * (see the 'set-status' message below); a fresh sign-in is always online.
 * This is a manual status — it says nothing about whether the agent is
 * currently on a call.
 */
function isOnline(conn) {
  return conn.status !== 'busy';
}

/**
 * Tells each waiting guest whether anyone could actually answer them right
 * now: at least one signed-in agent who is set to online AND would be shown
 * this call (same language rule as the queue itself). If not, the kiosk
 * shows its "all agents are busy" prompt. Only sends on a CHANGE (tracked
 * as call.busyNotified) so a queue refresh doesn't re-pop a prompt the
 * guest already dismissed with "Keep waiting".
 *
 * "Nobody signed in at all" counts as busy too — the guest would otherwise
 * sit on a ring that no one can possibly answer.
 */
function syncBusyNotices() {
  for (const callId of queue) {
    const call = calls.get(callId);
    if (!call || !call.guestConn || !call.guestConn.alive) continue;
    const someoneAvailable = [...agentConns].some((a) => isOnline(a) && queueVisibleTo(call, a));
    const nowBusy = !someoneAvailable;
    if (nowBusy === !!call.busyNotified) continue;
    call.busyNotified = nowBusy;
    call.guestConn.send({ type: nowBusy ? 'agents-busy' : 'agents-available' });
  }
}

// ---- Web push for waiting calls ----------------------------------------
// Agents who turned on notifications on a device get a push when a call
// starts waiting (or is transferred), and a "taken" push that replaces it
// when someone answers or the guest gives up. See push.js / public/sw.js.
function agentIsOnACall(agentId) {
  return [...calls.values()].some((c) => c.agentId === agentId && c.answeredAt);
}

function pushRecipients(call, excludeAgentId) {
  const ids = push.agentIdsWithSubscriptions().filter((id) => id !== excludeAgentId);
  const rec = (id) => AGENTS.find((a) => a.id === id);
  const speaks = (id) => {
    const a = rec(id);
    const langs = a && Array.isArray(a.languages) && a.languages.length ? a.languages : [DEFAULT_LANGUAGE];
    return langs.includes(call.language);
  };
  let list = ids.filter((id) => rec(id) && speaks(id));
  if (!list.length) list = ids.filter((id) => rec(id)); // nobody speaks it: same fallback as the queue
  return list.filter((id) => {
    if (agentIsOnACall(id)) return false;
    const conns = [...agentConns].filter((c) => c.agentId === id);
    if (conns.length && conns.every((c) => c.status === 'busy')) return false; // chose Busy
    return true;
  });
}

function notifyIncomingCall(callId, excludeAgentId) {
  const call = calls.get(callId);
  if (!call) return;
  const ids = pushRecipients(call, excludeAgentId);
  call.pushedTo = ids;
  if (!ids.length) return;
  push.sendToAgents(ids, {
    type: 'call', callId, kiosk: call.kioskId, topic: call.topic, transferred: !!call.transferredFrom,
  }, { ttl: 90, urgency: 'high', topic: `c${callId}` }).catch(() => {});
}

function cancelCallPush(callId, call, text) {
  const ids = call && call.pushedTo;
  if (!ids || !ids.length) return;
  call.pushedTo = null;
  push.sendToAgents(ids, { type: 'cancel', callId, text }, { ttl: 30, urgency: 'high', topic: `c${callId}` }).catch(() => {});
}

function removeFromQueue(callId) {
  const idx = queue.indexOf(callId);
  if (idx !== -1) queue.splice(idx, 1);
}

// ======================================================================
// Call hold — an agent can put an active call on hold; the guest and agent
// both see an on-hold state (no live audio/video from the agent's side —
// see agent.js, which mutes its own tracks rather than renegotiating the
// peer connection). The hold has a maximum duration set by the admin
// (CONFIG.maxHoldSeconds): the agent gets a warning 30 seconds before it
// expires, and if nobody resumes it manually by then, the call resumes on
// its own so a guest can never be left on hold indefinitely by mistake.
// ======================================================================

function clearHoldTimers(call) {
  if (call.holdWarnTimer) { clearTimeout(call.holdWarnTimer); call.holdWarnTimer = null; }
  if (call.holdExpireTimer) { clearTimeout(call.holdExpireTimer); call.holdExpireTimer = null; }
}

/** Folds the current hold's elapsed time into the call's running total. Safe to call even if not on hold. */
function accumulateHoldTime(call) {
  if (!call.onHold || !call.holdStartedAt) return;
  call.holdSecondsTotal = (call.holdSecondsTotal || 0) + Math.max(0, Math.round((Date.now() - call.holdStartedAt) / 1000));
  call.holdStartedAt = null;
}

function beginHold(callId) {
  const call = calls.get(callId);
  if (!call || call.onHold) return;
  clearHoldTimers(call);
  call.onHold = true;
  call.holdStartedAt = Date.now();
  call.holdCount = (call.holdCount || 0) + 1;
  const maxHoldSeconds = CONFIG.maxHoldSeconds;

  // call-hold has to reach the agent BEFORE any hold-expiring-soon — the
  // client only acts on the warning once it already thinks it's on hold, so
  // sending them in the other order (possible below, when the configured
  // limit is short enough to warn immediately) would leave that first
  // warning silently ignored.
  const payload = { type: 'call-hold', callId, maxHoldSeconds, holdStartedAt: call.holdStartedAt };
  if (call.agentConn && call.agentConn.alive) call.agentConn.send(payload);
  if (call.guestConn && call.guestConn.alive) call.guestConn.send(payload);

  if (maxHoldSeconds > 30) {
    call.holdWarnTimer = setTimeout(() => {
      if (call.agentConn && call.agentConn.alive) {
        call.agentConn.send({ type: 'hold-expiring-soon', callId, secondsLeft: 30 });
      }
    }, (maxHoldSeconds - 30) * 1000);
  } else {
    // Too short a limit for a separate 30s-out warning — just warn immediately.
    if (call.agentConn && call.agentConn.alive) {
      call.agentConn.send({ type: 'hold-expiring-soon', callId, secondsLeft: maxHoldSeconds });
    }
  }
  call.holdExpireTimer = setTimeout(() => resumeHold(callId, 'timeout'), maxHoldSeconds * 1000);
}

function resumeHold(callId, reason) {
  const call = calls.get(callId);
  if (!call || !call.onHold) return;
  clearHoldTimers(call);
  accumulateHoldTime(call);
  call.onHold = false;

  const payload = { type: 'call-resumed', callId, reason };
  if (call.agentConn && call.agentConn.alive) call.agentConn.send(payload);
  if (call.guestConn && call.guestConn.alive) call.guestConn.send(payload);
}

function endCall(callId, reason) {
  const call = calls.get(callId);
  if (!call) return;
  clearHoldTimers(call);
  accumulateHoldTime(call); // in case the call ends while still on hold
  if (!call.answeredAt) cancelCallPush(callId, call, 'The guest is no longer waiting.');
  removeFromQueue(callId);
  calls.delete(callId);

  if (call.guestConn && call.guestConn.alive) {
    call.guestConn.send({ type: 'call-ended', reason });
  }
  if (call.agentConn && call.agentConn.alive) {
    call.agentConn.send({ type: 'call-ended', callId, reason });
  }

  if (call.answeredAt) {
    const entry = {
      callId,
      topic: call.topic,
      kioskId: call.kioskId,
      language: call.language,
      agentId: call.agentId || null,
      agentName: call.agentName || null,
      queuedAt: call.queuedAt,
      answeredAt: call.answeredAt,
      endedAt: Date.now(),
      notes: call.notes || '',
      outcome: reason,
      holdSeconds: call.holdSecondsTotal || 0,
      holdCount: call.holdCount || 0,
      transferredFrom: call.transferredFrom || null,
    };
    callLog.push(entry);
    // Without Redis, history is memory-only, so keep it bounded like before.
    // With Redis, the persisted copy is the real "all-time" record; the
    // in-memory array just mirrors it for fast reads within this process.
    if (!store.configured && callLog.length > LOCAL_ONLY_CALL_LOG_LIMIT) callLog.shift();
    // Fire-and-forget: ending a call should never wait on a network round
    // trip to Redis. Failures are logged inside store.js, not thrown here.
    store.appendCallLogEntry(entry).catch(() => {});

    // The "Recent calls" list on every agent's dashboard is a shared,
    // all-agent view (the server hands back callLog as a whole, not
    // filtered to just that agent), so every signed-in agent needs to know
    // it just changed — not only whichever agent happened to be on this
    // particular call (that agent already gets their own 'call-ended'
    // above, for their active-call UI). Without this, any other agent's
    // list would silently go stale until they happened to refresh the page.
    for (const a of agentConns) {
      a.send({ type: 'call-log-changed' });
    }
  } else {
    // Never answered — the guest gave up waiting ('guest-cancelled') or
    // lost their connection before an agent could pick up
    // ('guest-disconnected'). Tracked separately from callLog (see
    // missedCallLog above) so the admin dashboard's "not answered" count
    // reflects it without mixing an agent-less entry into the answered-call
    // stats math.
    const entry = {
      callId,
      topic: call.topic,
      kioskId: call.kioskId,
      language: call.language,
      queuedAt: call.queuedAt,
      endedAt: Date.now(),
      outcome: reason,
    };
    missedCallLog.push(entry);
    if (!store.configured && missedCallLog.length > LOCAL_ONLY_CALL_LOG_LIMIT) missedCallLog.shift();
    store.appendMissedCallEntry(entry).catch(() => {});
  }
  broadcastQueue();
}

// ======================================================================
// Call transfer — an agent on an active call can hand it back into the
// queue instead of ending it: the guest never hangs up, they just see a
// "connecting you to another agent" wait (same as their original wait,
// see kiosk.js's 'call-transferring' handler) while the call goes back
// into the queue, filtered to agents who speak the (possibly corrected)
// target language, with a short note for whoever picks it up next. This
// deliberately reuses the *answer* path (answer-call / call-assigned /
// call-accepted) rather than inventing a parallel one — a transferred
// call re-enters the queue exactly like a fresh one, just further along.
// ======================================================================

function transferCall(callId, { note, language, fromAgentName }) {
  const call = calls.get(callId);
  if (!call) return;
  clearHoldTimers(call);
  accumulateHoldTime(call); // in case the call was on hold when transferred

  // Log the outgoing agent's segment now, the same shape endCall() uses for
  // a normally-ended answered call, so Agent Performance / Recent Calls
  // credit them for the time they actually spent — outcome:'transferred'
  // distinguishes it from a call they saw through to the end themselves.
  if (call.answeredAt) {
    const entry = {
      callId,
      topic: call.topic,
      kioskId: call.kioskId,
      language: call.language,
      agentId: call.agentId || null,
      agentName: call.agentName || null,
      queuedAt: call.queuedAt,
      answeredAt: call.answeredAt,
      endedAt: Date.now(),
      notes: call.notes || '',
      outcome: 'transferred',
      holdSeconds: call.holdSecondsTotal || 0,
      holdCount: call.holdCount || 0,
      transferredFrom: call.transferredFrom || null,
    };
    callLog.push(entry);
    if (!store.configured && callLog.length > LOCAL_ONLY_CALL_LOG_LIMIT) callLog.shift();
    store.appendCallLogEntry(entry).catch(() => {});
  }

  const outgoingAgentConn = call.agentConn;
  const outgoingAgentId = call.agentId || null;

  // Reset the call back to "waiting for an agent" — notes, hold stats, and
  // the wait clock all start fresh for this next leg (the segment that just
  // ended already captured its own copies above), while the transfer
  // context carries forward so the next agent has it.
  call.language = enabledLanguageCodes().has(language) ? language : call.language;
  call.transferredFrom = fromAgentName;
  call.transferNote = note || null;
  call.transferCount = (call.transferCount || 0) + 1;
  call.agentConn = null;
  call.agentId = null;
  call.agentName = null;
  call.answeredAt = null;
  call.queuedAt = Date.now();
  call.notes = '';
  call.onHold = false;
  call.holdStartedAt = null;
  call.holdSecondsTotal = 0;
  call.holdCount = 0;

  // Unshift, not push — this guest already waited once; a transfer isn't
  // supposed to send them back to the end of the line.
  queue.unshift(callId);
  call.busyNotified = false; // fresh wait — syncBusyNotices() re-evaluates it from scratch

  if (call.guestConn && call.guestConn.alive) {
    call.guestConn.send({ type: 'call-transferring' });
  }
  if (outgoingAgentConn && outgoingAgentConn.alive) {
    outgoingAgentConn.send({ type: 'call-transferred', callId });
  }
  for (const a of agentConns) {
    a.send({ type: 'call-log-changed' });
  }
  broadcastQueue();
  notifyIncomingCall(callId, outgoingAgentId);
}

// ======================================================================
// Chat (WhatsApp / Messenger) — incoming messages arrive over the
// webhooks below; agents read/reply from the dashboard over the same
// WebSocket used for calls. This is a text-chat channel alongside video
// calls, not a replacement for them — see chat.js for the Meta API side.
// ======================================================================

/** conversationId -> { id, platform, contactId, contactName, messages: [...], lastMessageAt, unread } */
const chatConversations = new Map();
// A conversation can grow large over a long relationship with a guest —
// bounded per-conversation so memory (and the Redis value size) stay sane.
const CHAT_MESSAGES_PER_CONVO_LIMIT = 500;

function chatConversationId(platform, contactId) {
  return `${platform}:${contactId}`;
}

function getOrCreateChatConversation(platform, contactId, contactName) {
  const id = chatConversationId(platform, contactId);
  let convo = chatConversations.get(id);
  if (!convo) {
    convo = { id, platform, contactId, contactName: contactName || null, messages: [], lastMessageAt: 0, unread: false };
    chatConversations.set(id, convo);
  } else if (contactName && !convo.contactName) {
    convo.contactName = contactName;
  }
  return convo;
}

function broadcastChatUpdate(convo) {
  for (const a of agentConns) a.send({ type: 'chat-update', conversation: convo });
}

async function recordIncomingChatMessage(platform, contactId, contactName, text, at) {
  const convo = getOrCreateChatConversation(platform, contactId, contactName);
  convo.messages.push({ direction: 'in', text, at });
  if (convo.messages.length > CHAT_MESSAGES_PER_CONVO_LIMIT) convo.messages.shift();
  convo.lastMessageAt = at;
  convo.unread = true;
  broadcastChatUpdate(convo);
  store.persistChat(convo).catch(() => {});
}

// ======================================================================
// Agent self-service — request a password reset (no auth: this is exactly
// for an agent who's locked out). Intentionally unauthenticated, like the
// TURN credentials endpoint above; it only ever creates a queued request,
// never reveals or changes anything by itself.
// ======================================================================

async function handlePasswordResetRequest(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
  const name = String(body.name || '').trim().slice(0, 60);
  if (!name) { sendJson(res, 400, { error: 'name is required' }); return; }

  const match = findAgentByName(name);
  const entry = {
    id: crypto.randomUUID(),
    agentId: match ? match.id : null,
    name: match ? match.name : name, // keeps the on-file name if matched, else whatever they typed
    requestedAt: Date.now(),
    status: 'pending',
  };
  passwordResetRequests.unshift(entry);
  if (passwordResetRequests.length > PASSWORD_RESET_REQUESTS_LIMIT) passwordResetRequests.pop();

  console.log(`[password-reset] request received for "${name}"${match ? '' : ' (no matching agent on file)'}`);
  // Always a generic success response — this endpoint has no auth, so it
  // shouldn't confirm or deny whether "name" is a real agent.
  sendJson(res, 200, { ok: true });
}

// ======================================================================
// Admin API — manage agents and view performance.
// ======================================================================
// Auth is a password sent as `X-Admin-Password` on every request, checked
// against any admin account (no sessions/cookies — this is a small
// internal tool, not a public-facing login system). Swap for real auth
// before this matters.

/**
 * Every call log entry belonging to one agent. Matches by agentId when the
 * entry has one (every call answered after this field was added); falls
 * back to matching by name for older entries recorded before that, so
 * pre-existing history doesn't just disappear from stats.
 */
function entriesForAgent(agent) {
  return callLog.filter((e) => (e.agentId ? e.agentId === agent.id : e.agentName === agent.name));
}

function statsForEntries(entries) {
  const totalTalkSeconds = entries.reduce((sum, e) => sum + Math.max(0, Math.round((e.endedAt - e.answeredAt) / 1000)), 0);
  const totalHoldSeconds = entries.reduce((sum, e) => sum + (e.holdSeconds || 0), 0);
  const totalHoldCount = entries.reduce((sum, e) => sum + (e.holdCount || 0), 0);
  const kiosks = new Map();
  let lastCallAt = 0;
  for (const e of entries) {
    // Kiosk, not topic, is the interesting breakdown now that every call is
    // the same "Front Desk" topic — this shows which kiosk keeps an agent busiest.
    if (e.kioskId) kiosks.set(e.kioskId, (kiosks.get(e.kioskId) || 0) + 1);
    lastCallAt = Math.max(lastCallAt, e.endedAt);
  }
  const callRatings = entries.map((e) => ratingForCall(e.callId)).filter(Boolean);
  const ratingCount = callRatings.length;
  const avgRating = ratingCount ? Math.round((callRatings.reduce((sum, r) => sum + r.stars, 0) / ratingCount) * 10) / 10 : null;
  return {
    calls: entries.length,
    totalTalkSeconds,
    avgTalkSeconds: entries.length ? Math.round(totalTalkSeconds / entries.length) : 0,
    totalHoldSeconds,
    totalHoldCount,
    topKiosk: [...kiosks.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
    lastCallAt: lastCallAt || null,
    avgRating,
    ratingCount,
  };
}

/** True if a call log entry's answeredAt falls within [from, to] — from/to of null/undefined leave that side unbounded. Shared by computeAgentStats() and computeAgentDetail() so the Agent Performance page's date-range filter and its per-agent detail view always agree. */
function answeredInRange(e, from, to) {
  if (Number.isFinite(from) && e.answeredAt < from) return false;
  if (Number.isFinite(to) && e.answeredAt > to) return false;
  return true;
}

/** Per-agent breakdown for the Agent Performance page. `from`/`to` (ms since epoch) optionally restrict it to calls answered in that range — omit both for all-time, the original behavior. */
function computeAgentStats(from, to) {
  const rows = AGENTS.map((a) => ({
    agentId: a.id,
    agentName: a.name,
    ...statsForEntries(entriesForAgent(a).filter((e) => answeredInRange(e, from, to))),
  }));

  // Calls from agents who've since been removed shouldn't just vanish from
  // the numbers — group those by name under an id-less row instead.
  const knownIds = new Set(AGENTS.map((a) => a.id));
  const knownNames = new Set(AGENTS.map((a) => a.name));
  const orphanEntriesByName = new Map();
  for (const e of callLog) {
    if (!answeredInRange(e, from, to)) continue;
    const belongsToKnownAgent = e.agentId ? knownIds.has(e.agentId) : knownNames.has(e.agentName);
    if (belongsToKnownAgent) continue;
    const name = e.agentName || 'Unknown';
    if (!orphanEntriesByName.has(name)) orphanEntriesByName.set(name, []);
    orphanEntriesByName.get(name).push(e);
  }
  for (const [name, entries] of orphanEntriesByName) {
    rows.push({ agentId: null, agentName: name, ...statsForEntries(entries) });
  }

  return rows.sort((a, b) => b.calls - a.calls);
}

/**
 * True if a call log entry matches the Dashboard's agent filter. `filterValue`
 * is either a known agent's id, or `name:<agentName>` for an agent that's
 * since been removed (the admin picks these from the same orphan rows
 * computeAgentStats() already groups by name — see there for why matching
 * falls back to name for entries recorded before `agentId` existed).
 */
function entryMatchesAgentFilter(e, filterValue) {
  if (!filterValue) return true;
  if (filterValue.startsWith('name:')) {
    const name = decodeURIComponent(filterValue.slice(5));
    const knownIds = new Set(AGENTS.map((a) => a.id));
    const knownNames = new Set(AGENTS.map((a) => a.name));
    const belongsToKnownAgent = e.agentId ? knownIds.has(e.agentId) : knownNames.has(e.agentName);
    if (belongsToKnownAgent) return false; // this name now belongs to a current agent — let their own id-based filter match instead
    return (e.agentName || 'Unknown') === name;
  }
  return e.agentId === filterValue;
}

/** The human-readable explanation of whether uploaded kiosk-group branding images (logo/background) will survive a restart or redeploy, shown in the admin dashboard's branding editor. Independent of persistenceNote()/store.configured above — that's about the kiosk-groups *record* (Redis vs. kiosk-groups.json), this is about the image *files* themselves (R2 vs. local disk under public/branding/groups/). */
function brandingPersistenceNote() {
  if (r2.configured) {
    return 'Custom logos and backgrounds are stored in R2 — this survives restarts and redeploys.';
  }
  return "R2 isn't set up, so custom logos and backgrounds are only saved to this server's local disk and will be lost on the next restart or redeploy. See the README's \"Call recordings\" section to set up R2 (the same setup covers branding images too).";
}

/** The human-readable explanation of what the stats do/don't cover, shown under both the Dashboard and Agent Performance pages. */
function persistenceNote(storageStatus) {
  if (!storageStatus.configured) {
    return `Persistent storage isn't set up, so this only covers the last ${LOCAL_ONLY_CALL_LOG_LIMIT} calls and resets whenever the server restarts. See the README's "Persistent storage" section to make it permanent.`;
  }
  if (storageStatus.connected) {
    return 'Stats cover all-time call history, persisted to Redis — this survives restarts and redeploys.';
  }
  return 'Persistent storage is configured but not reachable right now, so this may be missing recent history and changes might not be saved. Check the Upstash database and the server logs.';
}

/**
 * R2's Standard storage free tier, in bytes — used only as a helpful
 * reference point for the admin dashboard's storage meter. R2 doesn't
 * enforce a hard quota at this line the way a fixed disk would: it's
 * billed usage (like S3), so going over it means a small monthly charge
 * ($0.015/GB-month), not a blocked upload. See the README's "Call
 * recordings" section.
 */
const R2_FREE_TIER_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB-month

/** Sums the size of every file directly under recordings/ (the local-disk fallback used when R2 isn't configured). */
async function getLocalRecordingsDiskUsage() {
  let bytesUsed = 0;
  let objectCount = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(RECORDINGS_DIR, { withFileTypes: true });
  } catch (err) {
    return { bytesUsed: 0, objectCount: 0, error: err.message };
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.name === 'index.json') continue;
    try {
      const stat = await fs.promises.stat(path.join(RECORDINGS_DIR, entry.name));
      bytesUsed += stat.size;
      objectCount += 1;
    } catch {
      // file disappeared mid-scan (e.g. cleaned up concurrently) — skip it
    }
  }
  return { bytesUsed, objectCount };
}

/**
 * Storage usage for the admin dashboard's Configuration page: actual R2
 * usage (listing the bucket) when R2 is configured, otherwise the local
 * recordings/ directory — which is what's actually holding recordings on
 * this server, and which the README already warns is wiped by every
 * restart/redeploy on Render's ephemeral disk.
 */
async function getStorageUsage() {
  if (r2.configured) {
    try {
      const { bytesUsed, objectCount } = await r2.getStorageSummary();
      return { backend: 'r2', bytesUsed, objectCount, freeTierBytes: R2_FREE_TIER_BYTES };
    } catch (err) {
      return { backend: 'r2', error: err.message, freeTierBytes: R2_FREE_TIER_BYTES };
    }
  }
  const local = await getLocalRecordingsDiskUsage();
  return { backend: 'local', freeTierBytes: null, ...local };
}

/** Full call history + totals for one agent, including recording links — the admin dashboard's agent-detail view. `from`/`to` optionally restrict it to the same date range as the Agent Performance page's filter, so the numbers in the detail modal always match the row/bar the admin clicked. */
async function computeAgentDetail(agent, from, to) {
  const entries = entriesForAgent(agent)
    .filter((e) => answeredInRange(e, from, to))
    .sort((a, b) => b.answeredAt - a.answeredAt);
  // Existence checks run in parallel (one per call that has a recording at
  // all — recordingForCall() returns immediately for the rest) rather than
  // one at a time, so a long-serving agent's full history doesn't turn this
  // into a slow serial chain of R2 round trips.
  const calls = await Promise.all(
    entries.map(async (e) => ({ ...e, recording: await recordingForCall(e), rating: ratingForCall(e.callId) }))
  );
  return {
    agent: { id: agent.id, name: agent.name },
    totals: statsForEntries(entries),
    calls,
  };
}

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  const headers = { 'Content-Type': 'application/json' };
  const req = res.req;
  // GET responses: compress, and answer 304 when nothing changed since the
  // client's last poll (the admin dashboard polls every few seconds).
  if (req && req.method === 'GET' && status === 200) {
    const etag = `W/"${crypto.createHash('sha1').update(data).digest('base64').slice(0, 16)}"`;
    headers.ETag = etag;
    headers['Cache-Control'] = 'no-cache';
    headers.Vary = 'Accept-Encoding';
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
  }
  sendMaybeCompressed(req, res, status, headers, data, null);
}

function readJsonBody(req, maxBytes = 1e6) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > maxBytes) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

/** Like readJsonBody, but returns the raw bytes — webhook signature
 *  verification needs the exact bytes Meta sent, not a re-serialized copy. */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2e6) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ======================================================================
// TURN credentials — kiosk.js and agent.js fetch this right before
// starting a call instead of using a hardcoded ICE_SERVERS array, since
// Cloudflare's TURN service issues short-lived, per-request credentials
// rather than one static secret. No auth on this endpoint: it's called by
// unauthenticated guests too, and the credentials it hands out are
// intentionally short-lived and scoped for exactly this — safe to give to
// any client. See turn.js.
// ======================================================================

// ======================================================================
// Public call config — the agent dashboard shows the configured max hold
// duration next to the Hold button (so an agent knows the limit before
// they hit it, not just when the 30s warning arrives). No admin auth here,
// same reasoning as TURN credentials above: it only ever reveals a
// duration in seconds, nothing sensitive.
// ======================================================================

function handleCallConfig(req, res) {
  // `languages` is scoped to what's actually usable right now — only
  // languages at least one configured agent is tagged for (not just who's
  // currently online: an agent who's briefly signed off still counts, so
  // this doesn't flicker as people log in and out). This is what an agent's
  // Transfer-target dropdown shows, since offering a language nobody on the
  // roster speaks would be a dead end, and a transfer is a deliberate
  // in-the-moment action an agent can retry if it turns out nobody's free.
  // `allLanguages` is every language the admin currently has enabled
  // (Configuration > Languages), regardless of who's tagged for what — the
  // admin dashboard needs that one, so a property can tag its first agent
  // for a language nobody's using yet, without being limited to `languages`.
  const activeCodes = new Set();
  for (const a of AGENTS) {
    if (Array.isArray(a.languages)) for (const code of a.languages) activeCodes.add(code);
  }
  const enabled = supportedLanguages();
  let languages = enabled.filter((l) => activeCodes.has(l.code));
  if (!languages.length) languages = enabled.filter((l) => l.code === DEFAULT_LANGUAGE); // safety net if somehow no agent has any language tagged (e.g. every agent was just deleted)

  // `activeLanguages` is scoped tighter — only languages a CURRENTLY
  // SIGNED-IN agent is tagged for. This is what the kiosk's own language
  // picker shows: a guest standing at the lobby tablet right now only cares
  // who can actually pick up, not who's tagged for a language but off
  // shift. Deliberately DOES flicker as agents sign in/out (the kiosk
  // re-fetches this right before showing the picker — see
  // maybeShowLanguageScreen() in kiosk.js), unlike `languages` above.
  const onlineCodes = new Set();
  for (const conn of agentConns) for (const code of agentLanguages(conn)) onlineCodes.add(code);
  let activeLanguages = enabled.filter((l) => onlineCodes.has(l.code));
  if (!activeLanguages.length) activeLanguages = enabled.filter((l) => l.code === DEFAULT_LANGUAGE); // safety net: nobody online right now (or none of them tagged for an enabled language)

  sendJson(res, 200, {
    maxHoldSeconds: CONFIG.maxHoldSeconds,
    logoSizePx: CONFIG.logoSizePx,
    recordingQuality: RECORDING_QUALITIES.includes(CONFIG.recordingQuality) ? CONFIG.recordingQuality : 'standard',
    consent: CONFIG.consentEnabled === false ? { enabled: false } : {
      enabled: true,
      title: CONFIG.consentTitle,
      intro: CONFIG.consentIntro,
      body: CONFIG.consentBody,
      agreeLabel: CONFIG.consentAgreeLabel,
      declineLabel: CONFIG.consentDeclineLabel,
    },
    footer: CONFIG.footerEnabled === false ? { enabled: false } : {
      enabled: true,
      tagline: CONFIG.footerTagline,
      copyright: CONFIG.footerCopyright,
      privacyLabel: CONFIG.footerPrivacyLabel,
      privacyBody: CONFIG.footerPrivacyBody,
      termsLabel: CONFIG.footerTermsLabel,
      termsBody: CONFIG.footerTermsBody,
    },
    kioskChatPresets: Array.isArray(CONFIG.kioskChatPresets) ? CONFIG.kioskChatPresets : DEFAULT_CONFIG.kioskChatPresets,
    kioskChatProvider: CONFIG.kioskChatProvider === 'external' && CONFIG.kioskChatScriptUrl ? 'external' : 'builtin',
    kioskChatScriptUrl: CONFIG.kioskChatProvider === 'external' ? CONFIG.kioskChatScriptUrl : '',
    languages,
    activeLanguages,
    allLanguages: enabled,
  });
}

async function handleTurnCredentials(req, res) {
  if (turn.configured) {
    try {
      const iceServers = await turn.generateIceServers();
      sendJson(res, 200, { iceServers, turnConfigured: true });
      return;
    } catch (err) {
      console.error('[turn] could not generate Cloudflare TURN credentials, falling back to STUN-only:', err.message);
    }
  }
  sendJson(res, 200, { iceServers: turn.STUN_ONLY_FALLBACK, turnConfigured: false });
}

// ======================================================================
// Call recordings — this server never sees a call's live audio/video (it's
// peer-to-peer, or TURN-relayed without ever touching this process — see
// turn.js), so a recording has to be captured client-side, in the agent's
// browser: it composites the remote + local video onto a canvas, mixes
// both audio tracks, and runs that through MediaRecorder. The resulting
// webm chunks get uploaded here as the call happens and staged to a local
// file under recordings/ while the call is in progress — that staging
// step happens either way, so a recording still exists locally even if
// the next step (below) fails.
//
// Where a *finished* recording ends up depends on whether Cloudflare R2
// is configured (see r2.js):
//   - R2 configured: the staged file is uploaded to R2 as one object and
//     the local copy is deleted — this is what actually persists across
//     redeploys/restarts. See the README's "Call recordings" section for
//     setup.
//   - Not configured (the default): the file just stays on local disk,
//     indexed in recordings/index.json — simple, no extra account needed,
//     but NOT persistent on most Render plans, same caveat as
//     agents.json without Redis configured.
// An R2 upload failure at finish time falls back to keeping the local
// copy rather than losing the recording.
// ======================================================================

const RECORDINGS_DIR = path.join(__dirname, 'recordings');
try {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
} catch (err) {
  console.error('[recordings] could not create the recordings/ directory:', err.message);
}
const RECORDINGS_INDEX_FILE = path.join(RECORDINGS_DIR, 'index.json');

function loadRecordingsIndex() {
  try {
    return JSON.parse(fs.readFileSync(RECORDINGS_INDEX_FILE, 'utf8'));
  } catch {
    return [];
  }
}
/** [{ callId, backend: 'local'|'r2', filename?, key?, mimeType, bytes, startedAt, finishedAt }] — newest last. */
let recordingsIndex = loadRecordingsIndex();

function saveRecordingsIndex() {
  try {
    fs.writeFileSync(RECORDINGS_INDEX_FILE, JSON.stringify(recordingsIndex, null, 2));
  } catch (err) {
    console.error('[recordings] could not write recordings/index.json (non-fatal):', err.message);
  }
}

/**
 * Deletes recordings older than the admin-set retention (Configuration →
 * Recordings; 0 = keep forever). Removes the file (local disk or R2) and its
 * index entry. An R2 object that fails to delete stays in the index so the
 * next sweep retries it.
 */
let pruningRecordings = false;
async function pruneOldRecordings() {
  const days = Number(CONFIG.recordingRetentionDays);
  if (!days || days <= 0 || pruningRecordings) return;
  pruningRecordings = true;
  try {
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const keep = [];
    let removed = 0;
    for (const entry of recordingsIndex) {
      const when = entry.finishedAt || entry.startedAt || Date.now();
      if (when >= cutoff) { keep.push(entry); continue; }
      try {
        if (entry.backend === 'r2') await r2.deleteObject(entry.key);
        else await fs.promises.unlink(path.join(RECORDINGS_DIR, entry.filename)).catch(() => {});
        await store.deleteRecordingEntry(entry);
        removed += 1;
      } catch (err) {
        console.error('[recordings] could not delete an expired recording, will retry:', err.message);
        keep.push(entry);
      }
    }
    if (removed) {
      recordingsIndex = keep;
      saveRecordingsIndex();
      console.log(`[recordings] deleted ${removed} recording(s) older than ${days} day(s)`);
    }
  } finally {
    pruningRecordings = false;
  }
}

// A presigned R2 URL has to carry an expiry, so it's never stored — it's
// minted fresh every time a call log is requested. An hour is generous for
// one viewing session without leaving a link usable long after.
const RECORDING_URL_TTL_SECONDS = 60 * 60;

/**
 * Returns { url, bytes, mimeType } for a finished recording of this call,
 * { missing: true, bytes, mimeType } if one was recorded but the
 * underlying file/object is gone (deleted directly from R2, or off local
 * disk by hand — this app never deletes a recording out from under its own
 * index except via deleteObject() cleanup, so this only fires on outside
 * deletion), or null if there isn't one (yet, or ever).
 */
async function recordingForCall(call) {
  // Recordings finish uploading slightly after the call itself ends (the
  // agent's browser has to flush the last chunk), so the most recent call
  // in the log may briefly have no recording here yet.
  // Older history can hold the same call number twice (numbering used to
  // restart with the server), so the recording must also fall within the call.
  const from = call.answeredAt ? call.answeredAt - 60000 : 0;
  const to = call.endedAt ? call.endedAt + 60000 : Infinity;
  const entry = recordingsIndex
    .filter((r) => r.callId === call.callId && (!r.startedAt || (r.startedAt >= from && r.startedAt <= to)))
    .sort((a, b) => Math.abs((a.startedAt || 0) - (call.answeredAt || 0)) - Math.abs((b.startedAt || 0) - (call.answeredAt || 0)))[0];
  if (!entry) return null;

  if (entry.backend === 'r2') {
    let url;
    try {
      url = r2.getPresignedUrl(entry.key, RECORDING_URL_TTL_SECONDS);
    } catch (err) {
      console.error('[recordings] could not mint an R2 playback URL:', err.message);
      return null;
    }
    try {
      const exists = await r2.headObject(entry.key);
      if (!exists) return { missing: true, bytes: entry.bytes, mimeType: entry.mimeType };
    } catch (err) {
      // Couldn't confirm either way (network blip, a token that can read
      // objects but not HEAD them, etc.) — don't hide a recording that
      // might still be there just because this one check failed; log it
      // and fall through to handing back the link as usual.
      console.error(`[recordings] could not verify ${entry.key} still exists in R2 (showing the link anyway):`, err.message);
    }
    return { url, bytes: entry.bytes, mimeType: entry.mimeType };
  }

  const localPath = path.join(RECORDINGS_DIR, entry.filename);
  if (!fs.existsSync(localPath)) {
    return { missing: true, bytes: entry.bytes, mimeType: entry.mimeType };
  }
  return {
    url: security.signedRecordingUrl(entry.filename, RECORDING_URL_TTL_SECONDS),
    bytes: entry.bytes,
    mimeType: entry.mimeType,
  };
}

// callId -> { stream, filename, mimeType, bytes, startedAt } — recordings
// currently being uploaded in chunks, one at a time per call.
const activeRecordings = new Map();
// A generous per-call safety cap, not a real limit — a hotel front-desk
// call running this long would be very unusual, but an open-ended upload
// endpoint shouldn't be able to fill the disk.
const MAX_RECORDING_BYTES = 750 * 1024 * 1024;

// Upload token -> the call it may record. Handed only to the agent who answers
// (see 'call-assigned'). Recordings in progress are keyed by this token too.
const uploadTokens = new Map();
const UPLOAD_TOKEN_TTL_MS = 12 * 3600 * 1000;
function issueUploadToken(callId) {
  for (const [t, v] of uploadTokens) if (Date.now() - v.at > UPLOAD_TOKEN_TTL_MS) uploadTokens.delete(t);
  const token = crypto.randomBytes(24).toString('base64url');
  uploadTokens.set(token, { callId, at: Date.now() });
  return token;
}
function uploadAllowed(req, callId) {
  const t = uploadTokens.get(String(req.headers['x-upload-token'] || ''));
  return !!t && t.callId === callId && Date.now() - t.at <= UPLOAD_TOKEN_TTL_MS;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Turns an agent/kiosk name into a filesystem-safe slug for the recording filename below. */
function slugForFilename(raw, fallback) {
  const slug = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

/**
 * Recording filenames read as `agent-kiosk-ddmmyyyy-hhmm.webm` — meant to
 * be identifiable at a glance in a file browser or the R2 dashboard,
 * without having to open the app. The date/time reflects the server's own
 * local timezone (Node's default `Date` behavior) — set the `TZ`
 * environment variable to your hotel's timezone (e.g.
 * `Asia/Kuala_Lumpur`) if the server's default doesn't already match, so
 * filenames read in local time rather than UTC.
 *
 * This runs once per call, right when its first recording chunk arrives.
 * Usually that's mid-call, while `calls` still has the live entry
 * (agentName is set there as soon as `answer-call` runs, kioskId since the
 * call was created). But for a very short call, the browser may not flush
 * any chunk until the call is already wrapping up — by then `endCall()`
 * has deleted the `calls` entry and pushed the finished call into
 * `callLog` instead, so that's the fallback rather than silently landing
 * on a generic "agent-kiosk" name.
 */
function safeRecordingFilename(callId) {
  const call = calls.get(callId) || callLog.find((e) => e.callId === callId);
  const agentSlug = slugForFilename(call?.agentName, 'agent');
  const kioskSlug = slugForFilename(call?.kioskId, 'kiosk');
  const now = new Date();
  const dateStamp = `${pad2(now.getDate())}${pad2(now.getMonth() + 1)}${now.getFullYear()}`;
  const timeStamp = `${pad2(now.getHours())}${pad2(now.getMinutes())}`;
  const base = `${agentSlug}-${kioskSlug}-${dateStamp}-${timeStamp}-${crypto.randomBytes(6).toString('hex')}`;

  // Two recordings can land on the same agent+kiosk+minute (the same agent
  // taking back-to-back calls at the same kiosk) — append a numeric suffix
  // rather than silently overwrite an earlier recording of the same name.
  // Checked against both local disk and the in-memory index, since a
  // finished recording may already be on R2 with its local copy deleted.
  let filename = `${base}.webm`;
  let n = 2;
  while (
    fs.existsSync(path.join(RECORDINGS_DIR, filename)) ||
    recordingsIndex.some((r) => r.filename === filename)
  ) {
    filename = `${base}-${n}.webm`;
    n += 1;
  }
  return filename;
}

async function handleRecordingChunk(req, res, urlObj) {
  const callId = Number(urlObj.searchParams.get('callId'));
  if (!Number.isInteger(callId) || callId <= 0) {
    sendJson(res, 400, { error: 'invalid or missing callId' });
    return;
  }

  if (!uploadAllowed(req, callId)) {
    console.warn(`[recordings] refused an upload for call ${callId}: ${req.headers['x-upload-token'] ? 'token not recognised' : 'no token (agent page out of date, reload it)'}`);
    req.resume();
    sendJson(res, 403, { error: 'not allowed to upload for this call' });
    return;
  }

  const token = String(req.headers['x-upload-token']);
  let rec = activeRecordings.get(token);
  if (!rec) {
    const filename = safeRecordingFilename(callId);
    rec = {
      filename,
      mimeType: (req.headers['content-type'] || 'video/webm').split(';')[0].trim() || 'video/webm',
      bytes: 0,
      startedAt: Date.now(),
      stream: fs.createWriteStream(path.join(RECORDINGS_DIR, filename)),
    };
    activeRecordings.set(token, rec);
  }

  const chunks = [];
  let total = 0;
  let tooLarge = false;
  await new Promise((resolve) => {
    req.on('data', (chunk) => {
      total += chunk.length;
      if (rec.bytes + total > MAX_RECORDING_BYTES) {
        tooLarge = true;
        req.destroy();
        resolve();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', resolve);
    req.on('error', resolve);
  });

  if (tooLarge) {
    sendJson(res, 413, { error: 'recording too large' });
    return;
  }

  const buf = Buffer.concat(chunks);
  if (buf.length) {
    rec.bytes += buf.length;
    rec.stream.write(buf);
  }
  sendJson(res, 200, { ok: true, bytes: rec.bytes });
}

async function handleRecordingFinish(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
  const callId = Number(body.callId);
  if (!uploadAllowed(req, callId)) { sendJson(res, 403, { error: 'not allowed to upload for this call' }); return; }
  const token = String(req.headers['x-upload-token']);
  uploadTokens.delete(token); // one recording per token
  const rec = activeRecordings.get(token);
  if (!rec) {
    // Nothing was ever uploaded for this call (e.g. it never actually
    // connected) — not an error, just nothing to finalize.
    sendJson(res, 200, { ok: true, recorded: false });
    return;
  }
  activeRecordings.delete(token);
  await new Promise((resolve) => rec.stream.end(resolve));

  if (rec.bytes === 0) {
    // Nothing was actually captured — remove the empty file rather than
    // leaving clutter in recordings/.
    fs.unlink(path.join(RECORDINGS_DIR, rec.filename), () => {});
    sendJson(res, 200, { ok: true, recorded: false });
    return;
  }

  const localPath = path.join(RECORDINGS_DIR, rec.filename);

  if (r2.configured) {
    try {
      // The whole call was already staged to local disk above as it came
      // in (that write-through gives us a recording even if this upload
      // fails); a front-desk call is short enough that reading it back
      // into memory for one PutObject is cheap — no need for S3 multipart
      // upload, whose 5MB-per-part minimum doesn't fit these 2-second
      // chunks anyway.
      const buffer = await fs.promises.readFile(localPath);
      const key = `recordings/${rec.filename}`;
      await r2.putObject(key, buffer, rec.mimeType);
      fs.unlink(localPath, () => {}); // uploaded — the local copy was only a staging buffer
      const saved = {
        callId, key, mimeType: rec.mimeType, bytes: rec.bytes,
        startedAt: rec.startedAt, finishedAt: Date.now(), backend: 'r2',
      };
      recordingsIndex.push(saved);
      saveRecordingsIndex();
      await store.persistRecording(saved);
      console.log(`[recordings] saved call ${callId} to ${saved.backend} (${saved.bytes} bytes)`);
      sendJson(res, 200, { ok: true, recorded: true, backend: 'r2' });
      return;
    } catch (err) {
      console.error('[recordings] R2 upload failed, keeping this one on local disk instead:', err.message);
      // Fall through — the file is already sitting on local disk from the
      // chunked writes above, so index it there rather than losing it.
    }
  }

  const saved = {
    callId, filename: rec.filename, mimeType: rec.mimeType, bytes: rec.bytes,
    startedAt: rec.startedAt, finishedAt: Date.now(), backend: 'local',
  };
  recordingsIndex.push(saved);
  saveRecordingsIndex();
  await store.persistRecording(saved);
  console.log(`[recordings] saved call ${callId} to ${saved.backend} (${saved.bytes} bytes)`);
  sendJson(res, 200, { ok: true, recorded: true, backend: 'local' });
}

/** Serves a recording file with Range support, so the <video> player in the dashboards can seek. */
function handleRecordingFile(req, res, rawFilename, urlObj) {
  let filename;
  try { filename = decodeURIComponent(rawFilename); } catch { res.writeHead(400).end('bad request'); return; }
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    res.writeHead(400).end('bad request');
    return;
  }
  if (!security.validRecordingLink(filename, urlObj.searchParams)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('This recording link has expired or is not valid. Reload the dashboard and open it again.');
    return;
  }
  const filePath = path.join(RECORDINGS_DIR, filename);
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404).end('not found'); return; }

    const range = req.headers.range;
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      const start = match && match[1] ? parseInt(match[1], 10) : 0;
      const end = match && match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': 'video/webm',
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type': 'video/webm',
        'Accept-Ranges': 'bytes',
        'Content-Length': stat.size,
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });
}

// ======================================================================
// Call ratings — after a call ends, the kiosk offers the guest a 1-5 star
// rating with an optional name and remarks (see kiosk.js's "ended" screen).
// Ratings are keyed by callId and folded into the matching call log entry
// wherever one's shown (agent call log, admin stats, admin agent detail) —
// same pattern as recordings via recordingForCall() above. This endpoint is
// intentionally unauthenticated (a guest submitting it has no account to
// authenticate with, same reasoning as the password-reset endpoint), but it
// only accepts a rating for a callId that's actually in the call log — a
// real, already-ended call — so it can't be used to inject arbitrary
// standalone data.
// ======================================================================

/** callId -> { callId, stars, guestName, remarks, ratedAt } */
const ratings = new Map();
const RATING_REMARKS_MAX_LENGTH = 500;
const RATING_NAME_MAX_LENGTH = 60;

/** Returns the rating for this call, or null if it hasn't been rated (yet, or ever). */
function ratingForCall(callId) {
  return ratings.get(callId) || null;
}

async function handleSubmitRating(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }

  const callId = Number(body.callId);
  const stars = Math.round(Number(body.stars));
  if (!Number.isInteger(callId) || callId <= 0) { sendJson(res, 400, { error: 'invalid or missing callId' }); return; }
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) { sendJson(res, 400, { error: 'stars must be an integer from 1 to 5' }); return; }
  if (!callLog.some((e) => e.callId === callId)) {
    // Either this callId never happened, or (more likely in practice) the
    // rating request raced the call-log write on call end — either way,
    // there's nothing to attach it to.
    sendJson(res, 404, { error: 'no completed call with that id' });
    return;
  }

  const rating = {
    callId,
    stars,
    guestName: String(body.guestName || '').trim().slice(0, RATING_NAME_MAX_LENGTH),
    remarks: String(body.remarks || '').trim().slice(0, RATING_REMARKS_MAX_LENGTH),
    ratedAt: Date.now(),
  };
  ratings.set(callId, rating);
  store.persistRating(rating).catch(() => {});
  sendJson(res, 200, { ok: true });
}

// ======================================================================
// Webhooks — Meta calls these when a guest sends a WhatsApp or Messenger
// message. See chat.js for the API calls and payload parsing; this just
// wires HTTP routing + the one-time verification handshake.
// ======================================================================

function handleWebhookVerify(req, res, urlObj) {
  const query = Object.fromEntries(urlObj.searchParams);
  const challenge = chat.verifyWebhookChallenge(query);
  if (challenge !== null) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(challenge);
  } else {
    res.writeHead(403).end('Forbidden');
  }
}

async function handleWhatsAppWebhookPost(req, res) {
  const raw = await readRawBody(req);
  if (!chat.verifySignature(raw, req.headers['x-hub-signature-256'])) {
    console.error('[webhook] WhatsApp: signature check failed, rejecting');
    res.writeHead(401).end('invalid signature');
    return;
  }
  // Respond quickly and unconditionally — Meta retries aggressively on a
  // slow or non-200 response, which would otherwise cause duplicate
  // deliveries of the same message.
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('OK');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (err) {
    console.error('[webhook] WhatsApp: could not parse payload:', err.message);
    return;
  }
  for (const msg of chat.parseWhatsAppWebhook(body)) {
    await recordIncomingChatMessage('whatsapp', msg.contactId, msg.contactName, msg.text, msg.at);
  }
}

async function handleMessengerWebhookPost(req, res) {
  const raw = await readRawBody(req);
  if (!chat.verifySignature(raw, req.headers['x-hub-signature-256'])) {
    console.error('[webhook] Messenger: signature check failed, rejecting');
    res.writeHead(401).end('invalid signature');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('OK');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (err) {
    console.error('[webhook] Messenger: could not parse payload:', err.message);
    return;
  }
  for (const msg of chat.parseMessengerWebhook(body)) {
    await recordIncomingChatMessage('messenger', msg.contactId, msg.contactName, msg.text, msg.at);
  }
}

async function handleAdminApi(req, res, urlObj) {
  const adminPw = req.headers['x-admin-password'];
  const { result: gate, match: admin } = await security.check(security.clientIp(req), adminPw, () => passwords.find(ADMINS, adminPw));
  if (gate === 'blocked') { sendJson(res, 429, { error: 'Too many wrong passwords. Try again in 10 minutes.' }); return; }
  if (gate !== 'ok') { sendJson(res, 401, { error: 'unauthorized' }); return; }
  req.admin = admin;

  if (urlObj.pathname === '/api/admin/agents' && req.method === 'GET') {
    sendJson(res, 200, { agents: publicList(AGENTS) });
    return;
  }

  if (urlObj.pathname === '/api/admin/agents' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const name = String(body.name || '').trim().slice(0, 60);
    const password = String(body.password || '').trim().slice(0, 60);
    if (!name || !password) { sendJson(res, 400, { error: 'name and password are both required' }); return; }
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(AGENTS, password)) { sendJson(res, 409, { error: 'that password is already in use' }); return; }
    const languages = normalizeLanguages(body.languages);
    AGENTS.push({ id: crypto.randomUUID(), name, passwordHash: await hashPassword(password), languages: languages.length ? languages : [DEFAULT_LANGUAGE] });
    const persisted = await saveAgents();
    sendJson(res, 201, { agents: publicList(AGENTS), persisted, persistenceConfigured: store.configured, languages: supportedLanguages() });
    return;
  }

  const deleteMatch = urlObj.pathname.match(/^\/api\/admin\/agents\/([^/]+)$/);
  if (deleteMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(deleteMatch[1]);
    const before = AGENTS.length;
    AGENTS = AGENTS.filter((a) => a.id !== id);
    if (AGENTS.length === before) { sendJson(res, 404, { error: 'no agent with that id' }); return; }
    const persisted = await saveAgents();
    sendJson(res, 200, { agents: publicList(AGENTS), persisted, persistenceConfigured: store.configured });
    return;
  }

  // Update which language(s) an agent is tagged for — a separate endpoint
  // (rather than folding into a general agent-edit one, which doesn't exist
  // yet) so the admin dashboard's per-agent language chips can save with a
  // single, focused request the moment one is toggled.
  const languagesMatch = urlObj.pathname.match(/^\/api\/admin\/agents\/([^/]+)\/languages$/);
  if (languagesMatch && req.method === 'POST') {
    const id = decodeURIComponent(languagesMatch[1]);
    const agent = AGENTS.find((a) => a.id === id);
    if (!agent) { sendJson(res, 404, { error: 'no agent with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const languages = normalizeLanguages(body.languages);
    if (!languages.length) { sendJson(res, 400, { error: 'at least one language is required' }); return; }
    agent.languages = languages;
    const persisted = await saveAgents();
    sendJson(res, 200, { agents: publicList(AGENTS), persisted, persistenceConfigured: store.configured });
    return;
  }

  // Directly set an agent's password — same validation as the password-reset
  // flow's resolve step (see resolveResetMatch below), but callable any time
  // rather than only against a pending reset request, for when an admin just
  // wants to rotate a password proactively.
  const agentPasswordMatch = urlObj.pathname.match(/^\/api\/admin\/agents\/([^/]+)\/password$/);
  if (agentPasswordMatch && req.method === 'POST') {
    const id = decodeURIComponent(agentPasswordMatch[1]);
    const agent = AGENTS.find((a) => a.id === id);
    if (!agent) { sendJson(res, 404, { error: 'no agent with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const password = String(body.password || '').trim().slice(0, 60);
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(AGENTS.filter((a) => a.id !== id), password)) {
      sendJson(res, 409, { error: 'that password is already in use by another agent' });
      return;
    }
    await setPassword(agent, password);
    const persisted = await saveAgents();
    sendJson(res, 200, { agents: publicList(AGENTS), persisted, persistenceConfigured: store.configured });
    return;
  }

  const agentDetailMatch = urlObj.pathname.match(/^\/api\/admin\/agents\/([^/]+)\/detail$/);
  if (agentDetailMatch && req.method === 'GET') {
    const id = decodeURIComponent(agentDetailMatch[1]);
    const agent = AGENTS.find((a) => a.id === id);
    if (!agent) { sendJson(res, 404, { error: 'no agent with that id' }); return; }
    const fromParam = urlObj.searchParams.get('from');
    const toParam = urlObj.searchParams.get('to');
    const from = fromParam ? Number(fromParam) : null;
    const to = toParam ? Number(toParam) : null;
    sendJson(res, 200, await computeAgentDetail(agent, from, to));
    return;
  }

  // Kiosk accounts — same shape as the agents endpoints above, plus a
  // `sessionActive` flag (derived from kioskSessions, never persisted) so
  // the admin dashboard can show which kiosks are currently signed in, and
  // a force-logout action to reclaim a session (e.g. a kiosk device that
  // was powered off without signing out first).
  if (urlObj.pathname === '/api/admin/kiosks' && req.method === 'GET') {
    sendJson(res, 200, {
      kiosks: publicKiosks(),
    });
    return;
  }

  if (urlObj.pathname === '/api/admin/kiosks' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const name = String(body.name || '').trim().slice(0, 60);
    const password = String(body.password || '').trim().slice(0, 60);
    if (!name || !password) { sendJson(res, 400, { error: 'name and password are both required' }); return; }
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(KIOSKS, password)) { sendJson(res, 409, { error: 'that password is already in use' }); return; }
    const kiosk = { id: crypto.randomUUID(), name, passwordHash: await hashPassword(password), groupId: null };
    KIOSKS.push(kiosk);
    const persisted = await saveKiosks();
    sendJson(res, 201, {
      kiosks: publicKiosks(),
      persisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  const kioskDeleteMatch = urlObj.pathname.match(/^\/api\/admin\/kiosks\/([^/]+)$/);
  if (kioskDeleteMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(kioskDeleteMatch[1]);
    const before = KIOSKS.length;
    KIOSKS = KIOSKS.filter((k) => k.id !== id);
    if (KIOSKS.length === before) { sendJson(res, 404, { error: 'no kiosk with that id' }); return; }
    const activeConn = kioskSessions.get(id);
    if (activeConn) {
      activeConn.send({ type: 'kiosk-forced-logout', reason: 'account-removed' });
      activeConn.close('server closed: kiosk account removed by admin');
      clearKioskChat(id, 'kiosk session ended by admin');
      kioskSessions.delete(id);
    }
    const persisted = await saveKiosks();
    sendJson(res, 200, {
      kiosks: publicKiosks(),
      persisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  // Assigns (or clears) which kiosk group a kiosk account belongs to —
  // branding itself lives on the group (see the Kiosk Groups endpoints
  // below), so this is just a pointer change plus, if the kiosk is
  // currently signed in, a live push of whichever branding now applies
  // (the new group's, or {} — the site-wide default look — if ungrouped)
  // so the change shows up immediately rather than needing a sign-out/
  // back-in.
  const kioskGroupMatch = urlObj.pathname.match(/^\/api\/admin\/kiosks\/([^/]+)\/group$/);
  if (kioskGroupMatch && req.method === 'POST') {
    const id = decodeURIComponent(kioskGroupMatch[1]);
    const kiosk = KIOSKS.find((k) => k.id === id);
    if (!kiosk) { sendJson(res, 404, { error: 'no kiosk with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const groupId = body.groupId === null || body.groupId === undefined ? null : String(body.groupId);
    if (groupId !== null && !KIOSK_GROUPS.some((g) => g.id === groupId)) {
      sendJson(res, 404, { error: 'no kiosk group with that id' });
      return;
    }
    kiosk.groupId = groupId;
    const persisted = await saveKiosks();
    const activeConn = kioskSessions.get(id);
    if (activeConn) activeConn.send({ type: 'kiosk-branding-updated', branding: brandingForKiosk(kiosk) });
    sendJson(res, 200, {
      kiosks: publicKiosks(),
      persisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  // Kiosk groups — branding (logo, background photo, accent color)
  // overriding the global kiosk.css defaults for every kiosk assigned to
  // this group. Same shape as the agents/kiosks endpoints above.
  if (urlObj.pathname === '/api/admin/kiosk-groups' && req.method === 'GET') {
    sendJson(res, 200, { groups: KIOSK_GROUPS, brandingImagesPersist: r2.configured, brandingPersistenceNote: brandingPersistenceNote() });
    return;
  }

  if (urlObj.pathname === '/api/admin/kiosk-groups' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) { sendJson(res, 400, { error: 'name is required' }); return; }
    const group = { id: crypto.randomUUID(), name, branding: {} };
    KIOSK_GROUPS.push(group);
    const persisted = await saveKioskGroups();
    sendJson(res, 201, { groups: KIOSK_GROUPS, persisted, persistenceConfigured: store.configured });
    return;
  }

  const kioskGroupRenameMatch = urlObj.pathname.match(/^\/api\/admin\/kiosk-groups\/([^/]+)\/rename$/);
  if (kioskGroupRenameMatch && req.method === 'POST') {
    const id = decodeURIComponent(kioskGroupRenameMatch[1]);
    const group = KIOSK_GROUPS.find((g) => g.id === id);
    if (!group) { sendJson(res, 404, { error: 'no kiosk group with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) { sendJson(res, 400, { error: 'name is required' }); return; }
    group.name = name;
    const persisted = await saveKioskGroups();
    sendJson(res, 200, { groups: KIOSK_GROUPS, persisted, persistenceConfigured: store.configured });
    return;
  }

  // Accepts base64 data URLs rather than multipart form data, matching this
  // project's zero-dependency approach (no multipart parser). Any field
  // left out of the body is untouched; `removeLogo`/`removeBackground`
  // clear that one override back to the site-wide default.
  const kioskGroupBrandingMatch = urlObj.pathname.match(/^\/api\/admin\/kiosk-groups\/([^/]+)\/branding$/);
  if (kioskGroupBrandingMatch && req.method === 'POST') {
    const id = decodeURIComponent(kioskGroupBrandingMatch[1]);
    const group = KIOSK_GROUPS.find((g) => g.id === id);
    if (!group) { sendJson(res, 404, { error: 'no kiosk group with that id' }); return; }

    let body;
    try {
      body = await readJsonBody(req, MAX_BRANDING_UPLOAD_BYTES);
    } catch (err) {
      const tooLarge = err.message === 'body too large';
      sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'Upload too large (max 8MB).' : 'invalid JSON' });
      return;
    }

    const branding = { ...(group.branding || {}) };
    const groupDir = path.join(KIOSK_GROUP_BRANDING_DIR, id);

    try {
      if (body.removeLogo) {
        await removeBrandingImage(groupDir, id, 'logo');
        delete branding.logoUrl;
      } else if (body.logo && body.logo.dataUrl) {
        const { buf, ext, mime } = decodeBrandingImage(body.logo.dataUrl, { allowSvg: true });
        branding.logoUrl = await saveBrandingImage(id, groupDir, 'logo', buf, ext, mime);
      }

      if (body.removeBackground) {
        await removeBrandingImage(groupDir, id, 'background');
        delete branding.backgroundUrl;
      } else if (body.background && body.background.dataUrl) {
        const { buf, ext, mime } = decodeBrandingImage(body.background.dataUrl, { allowSvg: false });
        branding.backgroundUrl = await saveBrandingImage(id, groupDir, 'background', buf, ext, mime);
      }

      if (body.accentColor !== undefined) {
        const color = String(body.accentColor || '').trim();
        if (!color) {
          delete branding.accentColor;
        } else if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
          sendJson(res, 400, { error: 'accentColor must be a hex color like #016FB7' });
          return;
        } else {
          branding.accentColor = color;
        }
      }
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return;
    }

    group.branding = branding;
    const persisted = await saveKioskGroups();
    // Push the updated branding live to every currently-signed-in kiosk in
    // this group — otherwise an admin's change wouldn't show up until each
    // device happens to sign out and back in.
    for (const kiosk of KIOSKS) {
      if (kiosk.groupId !== id) continue;
      const activeConn = kioskSessions.get(kiosk.id);
      if (activeConn) activeConn.send({ type: 'kiosk-branding-updated', branding: group.branding });
    }
    sendJson(res, 200, { groups: KIOSK_GROUPS, persisted, persistenceConfigured: store.configured, brandingImagesPersist: r2.configured, brandingPersistenceNote: brandingPersistenceNote() });
    return;
  }

  const kioskGroupDeleteMatch = urlObj.pathname.match(/^\/api\/admin\/kiosk-groups\/([^/]+)$/);
  if (kioskGroupDeleteMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(kioskGroupDeleteMatch[1]);
    const before = KIOSK_GROUPS.length;
    KIOSK_GROUPS = KIOSK_GROUPS.filter((g) => g.id !== id);
    if (KIOSK_GROUPS.length === before) { sendJson(res, 404, { error: 'no kiosk group with that id' }); return; }
    // Any kiosk assigned to this group falls back to the site-wide default
    // look rather than being left pointing at a group that no longer
    // exists — and if one's currently signed in, it gets that reset live.
    let unassignedCount = 0;
    for (const kiosk of KIOSKS) {
      if (kiosk.groupId !== id) continue;
      kiosk.groupId = null;
      unassignedCount++;
      const activeConn = kioskSessions.get(kiosk.id);
      if (activeConn) activeConn.send({ type: 'kiosk-branding-updated', branding: {} });
    }
    try { fs.rmSync(path.join(KIOSK_GROUP_BRANDING_DIR, id), { recursive: true, force: true }); } catch { /* non-fatal */ }
    await Promise.all([clearBrandingObjectsR2(id, 'logo'), clearBrandingObjectsR2(id, 'background')]);
    const [groupsPersisted, kiosksPersisted] = await Promise.all([
      saveKioskGroups(),
      unassignedCount ? saveKiosks() : Promise.resolve(true),
    ]);
    sendJson(res, 200, {
      groups: KIOSK_GROUPS,
      unassignedKiosks: unassignedCount,
      persisted: groupsPersisted && kiosksPersisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  // Directly set a kiosk account's password. Unlike an agent's password
  // change, this also force-signs-out any device currently signed in on
  // that account: its live connection would keep working (auth is only
  // checked at login time), but its stored password for auto-relogin on
  // the next reconnect would silently stop working — better to sign it out
  // now with a clear reason than have it mysteriously fail to reconnect
  // later.
  const kioskPasswordMatch = urlObj.pathname.match(/^\/api\/admin\/kiosks\/([^/]+)\/password$/);
  if (kioskPasswordMatch && req.method === 'POST') {
    const id = decodeURIComponent(kioskPasswordMatch[1]);
    const kiosk = KIOSKS.find((k) => k.id === id);
    if (!kiosk) { sendJson(res, 404, { error: 'no kiosk with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const password = String(body.password || '').trim().slice(0, 60);
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(KIOSKS.filter((k) => k.id !== id), password)) {
      sendJson(res, 409, { error: 'that password is already in use by another kiosk' });
      return;
    }
    await setPassword(kiosk, password);
    const persisted = await saveKiosks();
    const activeConn = kioskSessions.get(id);
    if (activeConn) {
      activeConn.send({ type: 'kiosk-forced-logout', reason: 'admin' });
      activeConn.close('server closed: kiosk password changed by admin');
      clearKioskChat(id, 'kiosk session ended by admin');
      kioskSessions.delete(id);
    }
    sendJson(res, 200, {
      kiosks: publicKiosks(),
      persisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  const kioskForceLogoutMatch = urlObj.pathname.match(/^\/api\/admin\/kiosks\/([^/]+)\/force-logout$/);
  if (kioskForceLogoutMatch && req.method === 'POST') {
    const id = decodeURIComponent(kioskForceLogoutMatch[1]);
    const kiosk = KIOSKS.find((k) => k.id === id);
    if (!kiosk) { sendJson(res, 404, { error: 'no kiosk with that id' }); return; }
    const activeConn = kioskSessions.get(id);
    if (!activeConn) { sendJson(res, 200, { ok: true, wasActive: false }); return; }
    activeConn.send({ type: 'kiosk-forced-logout', reason: 'admin' });
    activeConn.close('server closed: admin forced sign-out');
    clearKioskChat(id, 'kiosk session ended by admin');
    kioskSessions.delete(id);
    sendJson(res, 200, { ok: true, wasActive: true });
    return;
  }

  if (urlObj.pathname === '/api/admin/config' && req.method === 'GET') {
    sendJson(res, 200, {
      config: CONFIG,
      min: MIN_HOLD_SECONDS,
      max: MAX_HOLD_SECONDS,
      minLogoSizePx: MIN_LOGO_SIZE_PX,
      maxLogoSizePx: MAX_LOGO_SIZE_PX,
      recordingQualities: RECORDING_QUALITIES,
      maxRecordingRetentionDays: MAX_RECORDING_RETENTION_DAYS,
    });
    return;
  }

  // Each field below is independently optional — the hold-duration form and
  // the logo-size form (see admin.js) each save just their own field, so
  // neither has to resend a value it isn't editing.
  if (urlObj.pathname === '/api/admin/config' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const next = { ...CONFIG };

    if (body.maxHoldSeconds !== undefined) {
      const maxHoldSeconds = Math.round(Number(body.maxHoldSeconds));
      if (!Number.isFinite(maxHoldSeconds) || maxHoldSeconds < MIN_HOLD_SECONDS || maxHoldSeconds > MAX_HOLD_SECONDS) {
        sendJson(res, 400, { error: `maxHoldSeconds must be a number between ${MIN_HOLD_SECONDS} and ${MAX_HOLD_SECONDS}` });
        return;
      }
      next.maxHoldSeconds = maxHoldSeconds;
    }

    if (body.logoSizePx !== undefined) {
      const logoSizePx = Math.round(Number(body.logoSizePx));
      if (!Number.isFinite(logoSizePx) || logoSizePx < MIN_LOGO_SIZE_PX || logoSizePx > MAX_LOGO_SIZE_PX) {
        sendJson(res, 400, { error: `logoSizePx must be a number between ${MIN_LOGO_SIZE_PX} and ${MAX_LOGO_SIZE_PX}` });
        return;
      }
      next.logoSizePx = logoSizePx;
    }

    if (body.recordingQuality !== undefined) {
      if (!RECORDING_QUALITIES.includes(body.recordingQuality)) {
        sendJson(res, 400, { error: `recordingQuality must be one of: ${RECORDING_QUALITIES.join(', ')}` });
        return;
      }
      next.recordingQuality = body.recordingQuality;
    }

    if (body.recordingRetentionDays !== undefined) {
      const days = Math.round(Number(body.recordingRetentionDays));
      if (!Number.isFinite(days) || days < 0 || days > MAX_RECORDING_RETENTION_DAYS) {
        sendJson(res, 400, { error: `recordingRetentionDays must be a number between 0 (keep forever) and ${MAX_RECORDING_RETENTION_DAYS}` });
        return;
      }
      next.recordingRetentionDays = days;
    }

    if (body.agentsCanPlayRecordings !== undefined) {
      if (typeof body.agentsCanPlayRecordings !== 'boolean') {
        sendJson(res, 400, { error: 'agentsCanPlayRecordings must be true or false' });
        return;
      }
      next.agentsCanPlayRecordings = body.agentsCanPlayRecordings;
    }

    if (body.consentEnabled !== undefined) {
      if (typeof body.consentEnabled !== 'boolean') { sendJson(res, 400, { error: 'consentEnabled must be true or false' }); return; }
      next.consentEnabled = body.consentEnabled;
    }
    for (const [key, label, max, allowEmpty] of [
      ['consentTitle', 'Title', 120, false],
      ['consentIntro', 'Opening line', 200, true],
      ['consentBody', 'Notice text', 30000, false],
      ['consentAgreeLabel', 'Agree button', 40, false],
      ['consentDeclineLabel', 'Decline button', 40, false],
    ]) {
      if (body[key] === undefined) continue;
      let v = String(body[key]).replace(/\r\n/g, '\n').trim();
      if (key === 'consentBody') {
        if (v.length > 60000) { sendJson(res, 400, { error: `${label} is too long` }); return; }
        v = sanitizeRichText(v).trim();
        if (rtIsEmpty(v)) v = '';
      }
      if (!v && !allowEmpty) { sendJson(res, 400, { error: `${label} cannot be empty` }); return; }
      if (v.length > max) { sendJson(res, 400, { error: `${label} is too long (max ${max} characters)` }); return; }
      next[key] = v;
    }

    if (body.footerEnabled !== undefined) {
      if (typeof body.footerEnabled !== 'boolean') { sendJson(res, 400, { error: 'footerEnabled must be true or false' }); return; }
      next.footerEnabled = body.footerEnabled;
    }
    for (const [key, label, max, allowEmpty] of [
      ['footerTagline', 'Footer line', 200, true],
      ['footerPrivacyLabel', 'Privacy link name', 60, false],
      ['footerPrivacyBody', 'Privacy Policy text', 60000, true],
      ['footerTermsLabel', 'Terms link name', 60, false],
      ['footerTermsBody', 'Terms text', 60000, true],
      ['footerCopyright', 'Copyright line', 200, true],
    ]) {
      if (body[key] === undefined) continue;
      let v = String(body[key]).replace(/\r\n/g, '\n').trim();
      if (key === 'footerPrivacyBody' || key === 'footerTermsBody') {
        if (v.length > 100000) { sendJson(res, 400, { error: `${label} is too long` }); return; }
        v = sanitizeRichText(v).trim();
        if (rtIsEmpty(v)) v = '';
      }
      if (!v && !allowEmpty) { sendJson(res, 400, { error: `${label} cannot be empty` }); return; }
      if (v.length > max) { sendJson(res, 400, { error: `${label} is too long (max ${max} characters)` }); return; }
      next[key] = v;
    }

    if (body.kioskChatPresets !== undefined) {
      if (!Array.isArray(body.kioskChatPresets) || body.kioskChatPresets.length > 6) {
        sendJson(res, 400, { error: 'Use up to 6 preset messages' });
        return;
      }
      const presets = [];
      for (const item of body.kioskChatPresets) {
        const t = String(item == null ? '' : item).replace(/\s+/g, ' ').trim();
        if (!t) continue; // blank rows are ignored
        if (t.length > 80) { sendJson(res, 400, { error: 'A preset message can be at most 80 characters' }); return; }
        if (!presets.includes(t)) presets.push(t);
      }
      next.kioskChatPresets = presets;
    }

    if (body.kioskChatProvider !== undefined || body.kioskChatScriptUrl !== undefined) {
      const provider = body.kioskChatProvider !== undefined ? body.kioskChatProvider : next.kioskChatProvider;
      if (provider !== 'builtin' && provider !== 'external') {
        sendJson(res, 400, { error: 'kioskChatProvider must be builtin or external' });
        return;
      }
      let scriptUrl = body.kioskChatScriptUrl !== undefined ? String(body.kioskChatScriptUrl || '').trim() : String(next.kioskChatScriptUrl || '');
      if (scriptUrl) {
        let parsed = null;
        try { parsed = new URL(scriptUrl); } catch { /* handled below */ }
        if (!parsed || parsed.protocol !== 'https:' || scriptUrl.length > 500 || /\s/.test(scriptUrl)) {
          sendJson(res, 400, { error: 'The chat script address must be a valid https:// address' });
          return;
        }
      }
      if (provider === 'external' && !scriptUrl) {
        sendJson(res, 400, { error: 'Enter the chat script address to use the external chat' });
        return;
      }
      next.kioskChatProvider = provider;
      next.kioskChatScriptUrl = scriptUrl;
    }

    CONFIG = next;
    const persisted = await saveConfig();
    if (body.recordingRetentionDays !== undefined) pruneOldRecordings(); // apply a shorter limit straight away
    sendJson(res, 200, { config: CONFIG, persisted, persistenceConfigured: store.configured });
    return;
  }

  // The full world-language catalog, each flagged with whether it's
  // currently enabled — powers the dashboard's Configuration > Languages
  // panel, where a property turns languages on/off without touching code.
  if (urlObj.pathname === '/api/admin/languages' && req.method === 'GET') {
    const enabled = enabledLanguageCodes();
    sendJson(res, 200, {
      languages: WORLD_LANGUAGES.map((l) => ({ ...l, enabled: enabled.has(l.code) })),
      defaultLanguage: DEFAULT_LANGUAGE,
    });
    return;
  }

  if (urlObj.pathname === '/api/admin/languages' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    if (!Array.isArray(body.enabled)) { sendJson(res, 400, { error: '"enabled" must be an array of language codes' }); return; }
    const requested = new Set(body.enabled.filter((c) => WORLD_LANGUAGE_CODES.has(c)));
    requested.add(DEFAULT_LANGUAGE); // can't be turned off — every install needs at least one guaranteed language

    // Refuse to disable a language some agent is still tagged with — that
    // agent would silently lose a language guests can no longer pick or tag
    // them for. Ask the admin to retag those agents first instead of
    // quietly breaking their assignment.
    const stillInUse = new Map(); // code -> [agent names]
    for (const a of AGENTS) {
      if (!Array.isArray(a.languages)) continue;
      for (const code of a.languages) {
        if (!requested.has(code)) {
          if (!stillInUse.has(code)) stillInUse.set(code, []);
          stillInUse.get(code).push(a.name);
        }
      }
    }
    if (stillInUse.size) {
      const detail = [...stillInUse.entries()].map(([code, names]) => `${languageLabel(code)} (${names.join(', ')})`).join('; ');
      sendJson(res, 409, { error: `Can't disable a language still assigned to an agent — retag them first: ${detail}` });
      return;
    }

    CONFIG = { ...CONFIG, enabledLanguages: [...requested] };
    const persisted = await saveConfig();
    sendJson(res, 200, {
      languages: WORLD_LANGUAGES.map((l) => ({ ...l, enabled: requested.has(l.code) })),
      persisted,
      persistenceConfigured: store.configured,
    });
    return;
  }

  // Self-service: change the password of whichever admin account this
  // request is authenticated as (identified by matching the auth header —
  // see currentAdmin() above), re-confirming it via `currentPassword`
  // first. To reset a *different* admin's password directly (no current-
  // password confirmation needed, same pattern as agents/kiosks), see the
  // POST /api/admin/admins/:id/password endpoint below instead.
  if (urlObj.pathname === '/api/admin/change-password' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const me = currentAdmin(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '').trim().slice(0, 60);
    if (!(await passwords.find([me], currentPassword))) { sendJson(res, 401, { error: 'current password is incorrect' }); return; }
    if (newPassword.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'new password must be at least 8 characters' }); return; }
    if (await passwords.find(ADMINS.filter((a) => a.id !== me.id), newPassword)) {
      sendJson(res, 409, { error: 'that password is already in use by another admin' });
      return;
    }
    await setPassword(me, newPassword);
    const persisted = await saveAdmins();
    sendJson(res, 200, { ok: true, persisted, persistenceConfigured: store.configured });
    return;
  }

  // Admin accounts — same shape and management pattern as agents (list,
  // add, remove, direct password reset). Every admin has identical full
  // access; the only special rule is that an admin can't remove their own
  // account, or the last remaining one, so nobody locks everyone out.
  if (urlObj.pathname === '/api/admin/admins' && req.method === 'GET') {
    sendJson(res, 200, { admins: publicList(ADMINS), meId: currentAdmin(req).id });
    return;
  }

  if (urlObj.pathname === '/api/admin/admins' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const name = String(body.name || '').trim().slice(0, 60);
    const password = String(body.password || '').trim().slice(0, 60);
    if (!name || !password) { sendJson(res, 400, { error: 'name and password are both required' }); return; }
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(ADMINS, password)) { sendJson(res, 409, { error: 'that password is already in use' }); return; }
    ADMINS.push({ id: crypto.randomUUID(), name, passwordHash: await hashPassword(password) });
    const persisted = await saveAdmins();
    sendJson(res, 201, { admins: publicList(ADMINS), persisted, persistenceConfigured: store.configured });
    return;
  }

  const adminDeleteMatch = urlObj.pathname.match(/^\/api\/admin\/admins\/([^/]+)$/);
  if (adminDeleteMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(adminDeleteMatch[1]);
    const me = currentAdmin(req);
    if (id === me.id) { sendJson(res, 400, { error: "You can't remove your own admin account while signed in as it — sign in as a different admin to remove this one." }); return; }
    if (ADMINS.length <= 1) { sendJson(res, 400, { error: 'Cannot remove the last admin account.' }); return; }
    const before = ADMINS.length;
    ADMINS = ADMINS.filter((a) => a.id !== id);
    if (ADMINS.length === before) { sendJson(res, 404, { error: 'no admin account with that id' }); return; }
    const persisted = await saveAdmins();
    sendJson(res, 200, { admins: publicList(ADMINS), persisted, persistenceConfigured: store.configured });
    return;
  }

  const adminPasswordMatch = urlObj.pathname.match(/^\/api\/admin\/admins\/([^/]+)\/password$/);
  if (adminPasswordMatch && req.method === 'POST') {
    const id = decodeURIComponent(adminPasswordMatch[1]);
    const admin = ADMINS.find((a) => a.id === id);
    if (!admin) { sendJson(res, 404, { error: 'no admin account with that id' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const password = String(body.password || '').trim().slice(0, 60);
    if (password.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'password must be at least 8 characters' }); return; }
    if (await passwords.find(ADMINS.filter((a) => a.id !== id), password)) {
      sendJson(res, 409, { error: 'that password is already in use by another admin' });
      return;
    }
    await setPassword(admin, password);
    const persisted = await saveAdmins();
    sendJson(res, 200, { admins: publicList(ADMINS), persisted, persistenceConfigured: store.configured });
    return;
  }

  if (urlObj.pathname === '/api/admin/password-reset-requests' && req.method === 'GET') {
    sendJson(res, 200, { requests: passwordResetRequests.filter((r) => r.status === 'pending') });
    return;
  }

  const resolveResetMatch = urlObj.pathname.match(/^\/api\/admin\/password-reset-requests\/([^/]+)\/resolve$/);
  if (resolveResetMatch && req.method === 'POST') {
    const id = decodeURIComponent(resolveResetMatch[1]);
    const entry = passwordResetRequests.find((r) => r.id === id);
    if (!entry) { sendJson(res, 404, { error: 'no such request' }); return; }
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'invalid JSON' }); return; }
    const newPassword = String(body.newPassword || '').trim().slice(0, 60);
    if (newPassword.length < passwords.MIN_NEW_LENGTH) { sendJson(res, 400, { error: 'a new password of at least 8 characters is required' }); return; }
    if (!entry.agentId) {
      sendJson(res, 400, { error: 'this request has no matching agent on file — add or rename the agent first, or dismiss the request' });
      return;
    }
    const agent = AGENTS.find((a) => a.id === entry.agentId);
    if (!agent) { sendJson(res, 404, { error: 'that agent no longer exists' }); return; }
    if (await passwords.find(AGENTS.filter((a) => a.id !== agent.id), newPassword)) {
      sendJson(res, 409, { error: 'that password is already in use by another agent' });
      return;
    }
    await setPassword(agent, newPassword);
    entry.status = 'resolved';
    entry.resolvedAt = Date.now();
    const persisted = await saveAgents();
    sendJson(res, 200, { agents: publicList(AGENTS), persisted, persistenceConfigured: store.configured });
    return;
  }

  const dismissResetMatch = urlObj.pathname.match(/^\/api\/admin\/password-reset-requests\/([^/]+)$/);
  if (dismissResetMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(dismissResetMatch[1]);
    const entry = passwordResetRequests.find((r) => r.id === id);
    if (!entry) { sendJson(res, 404, { error: 'no such request' }); return; }
    entry.status = 'dismissed';
    entry.resolvedAt = Date.now();
    sendJson(res, 200, { ok: true });
    return;
  }

  // The `agents` breakdown optionally takes the same from/to (ms since
  // epoch) as the Dashboard's overview endpoint, for the Agent Performance
  // page's own date-range filter — omit both for all-time (the default, and
  // the only behavior before that filter existed). `totals` is always live,
  // current-moment state (who's online/waiting/on a call right now), so it's
  // never affected by the filter.
  // Kiosk chat history as a plain-text transcript (one block per closed chat,
  // every message with its timestamp). from/to are ms timestamps on the chat's
  // close time; tz is the admin's timezone offset in minutes (east positive) so
  // times read in their local time.
  if (urlObj.pathname === '/api/admin/kiosk-chats/export.txt' && req.method === 'GET') {
    const sp = urlObj.searchParams;
    const from = sp.get('from') ? Number(sp.get('from')) : null;
    const to = sp.get('to') ? Number(sp.get('to')) : null;
    const tzRaw = Number(sp.get('tz'));
    const tz = Number.isFinite(tzRaw) ? tzRaw : 0;
    const sign = tz < 0 ? '-' : '+';
    const tzLabel = `UTC${sign}${String(Math.floor(Math.abs(tz) / 60)).padStart(2, '0')}:${String(Math.abs(tz) % 60).padStart(2, '0')}`;
    const fmt = (t) => (t ? new Date(t + tz * 60000).toISOString().replace('T', ' ').slice(0, 19) : '-');
    const sessions = kchatHistory.filter((r) => (!Number.isFinite(from) || r.closedAt >= from) && (!Number.isFinite(to) || r.closedAt <= to));
    const out = [];
    out.push('KIOSK CHAT HISTORY');
    out.push(`Exported: ${fmt(Date.now())} (${tzLabel})`);
    out.push(`Range: ${from ? fmt(from) : 'start'} to ${to ? fmt(to) : 'now'}`);
    out.push(`Chats: ${sessions.length}`);
    out.push('Pictures are not stored; they appear as [picture sent].');
    out.push('');
    for (const r of sessions) {
      out.push('='.repeat(72));
      out.push(`Chat ${r.id}  |  Kiosk: ${r.kioskName}${r.guestName ? ' (' + r.guestName + ')' : ''}`);
      out.push(`Started: ${fmt(r.startedAt)}   Taken by agent: ${fmt(r.takenAt)}   Closed: ${fmt(r.closedAt)}`);
      out.push(`Agent: ${r.agentName || '(not taken)'}   Closed by: ${r.closedBy || '-'}   Reason: ${r.reason || '-'}`);
      out.push('-'.repeat(72));
      for (const m of r.messages) {
        const who = m.from === 'guest' ? (r.guestName ? `Guest (${r.guestName})` : 'Guest') : m.from === 'agent' ? `Agent (${m.agentName || r.agentName || '?'})` : 'System';
        const body = (m.text || '').replace(/\r?\n/g, '\n' + ' '.repeat(23));
        out.push(`[${fmt(m.at)}] ${who}: ${body}${m.hadImage ? (m.text ? ' ' : '') + '[picture sent]' : ''}`);
      }
      out.push('');
    }
    if (!sessions.length) out.push('(No closed chats in this range.)');
    const buf = Buffer.from('\ufeff' + out.join('\r\n') + '\r\n', 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="kiosk-chats.txt"',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return;
  }

  if (urlObj.pathname === '/api/admin/stats' && req.method === 'GET') {
    const fromParam = urlObj.searchParams.get('from');
    const toParam = urlObj.searchParams.get('to');
    const from = fromParam ? Number(fromParam) : null;
    const to = toParam ? Number(toParam) : null;
    const storageStatus = store.getStatus();
    sendJson(res, 200, {
      agents: computeAgentStats(from, to),
      totals: {
        calls: callLog.length,
        agentsOnline: agentConns.size,
        guestsWaiting: queue.length,
        activeCalls: calls.size,
      },
      storage: storageStatus,
      note: persistenceNote(storageStatus),
    });
    return;
  }

  // Live roster status for the Dashboard's "Agents right now" panel and
  // today's bar in the Agent Status chart. `dayStart` = the start of the
  // admin's own local day (ms) so "Busy today" follows their timezone.
  if (urlObj.pathname === '/api/admin/agent-status/live' && req.method === 'GET') {
    const dayStartParam = Number(urlObj.searchParams.get('dayStart'));
    const dayStart = Number.isFinite(dayStartParam) && dayStartParam > 0 ? dayStartParam : new Date().setHours(0, 0, 0, 0);
    const agents = AGENTS.map((a) => {
      const live = liveStatusFor(a);
      return { id: a.id, name: a.name, avatar: a.avatar || null, ...live, busyTodaySeconds: busySecondsSince(a.id, dayStart) };
    });
    const counts = {
      online: agents.filter((a) => a.status === 'online').length,
      busy: agents.filter((a) => a.status === 'busy').length,
      onCall: agents.filter((a) => a.onCall).length,
      offline: agents.filter((a) => a.status === 'offline').length,
    };
    sendJson(res, 200, { at: Date.now(), agents, counts });
    return;
  }

  // End-of-day snapshots (oldest first) for the Agent Status chart's past days.
  if (urlObj.pathname === '/api/admin/agent-status/history' && req.method === 'GET') {
    sendJson(res, 200, { snapshotAt: STATUS_SNAPSHOT_AT, days: [...statusSnapshots].sort((a, b) => a.day.localeCompare(b.day)) });
    return;
  }

  // Busy time per agent. Returns each agent's busy stretches as plain
  // {startedAt, endedAt} intervals, clipped to from/to — overlapping stretches
  // for the same agent (signed in on two devices, both Busy) are merged so the
  // same minute is never counted twice, and any stretch still open right now
  // runs up to "now". The client splits them into days in the admin's own
  // timezone (same reasoning as /stats/overview below — a server can't know
  // which midnight the admin means).
  if (urlObj.pathname === '/api/admin/stats/busy' && req.method === 'GET') {
    const fromParam = urlObj.searchParams.get('from');
    const toParam = urlObj.searchParams.get('to');
    const from = fromParam ? Number(fromParam) : -Infinity;
    const to = toParam ? Number(toParam) : Infinity;
    const now = Date.now();
    const all = busyLog.map((e) => ({ ...e }));
    for (const conn of agentConns) {
      if (conn.busySince) {
        const rec = agentRecordFor(conn);
        all.push({ agentId: conn.agentId, agentName: rec ? rec.name : 'Unknown', startedAt: conn.busySince, endedAt: now });
      }
    }
    const byAgent = new Map();
    for (const e of all) {
      const startedAt = Math.max(e.startedAt, from);
      const endedAt = Math.min(e.endedAt, to);
      if (!(endedAt > startedAt)) continue;
      if (!byAgent.has(e.agentId)) byAgent.set(e.agentId, { agentId: e.agentId, agentName: e.agentName, intervals: [] });
      byAgent.get(e.agentId).intervals.push([startedAt, endedAt]);
    }
    const agents = [...byAgent.values()].map((a) => {
      const current = AGENTS.find((x) => x.id === a.agentId);
      a.intervals.sort((x, y) => x[0] - y[0]);
      const merged = [];
      for (const [s, e] of a.intervals) {
        const last = merged[merged.length - 1];
        if (last && s <= last.endedAt) last.endedAt = Math.max(last.endedAt, e);
        else merged.push({ startedAt: s, endedAt: e });
      }
      return { agentId: a.agentId, agentName: current ? current.name : a.agentName, stretches: merged };
    });
    sendJson(res, 200, { agents });
    return;
  }

  // Dashboard: combined call stats filterable by date range, agent, and
  // kiosk. The client resolves whatever preset/custom range it's showing
  // into explicit from/to timestamps (ms since epoch) — this endpoint just
  // filters callLog against them, plus the agent/kiosk filters, and hands
  // back both the totals (via the same statsForEntries() used everywhere
  // else, so the numbers always agree) and the raw matching entries, which
  // the client buckets by day/month itself (in the admin's own timezone —
  // bucketing this server-side would mean guessing a timezone to use).
  if (urlObj.pathname === '/api/admin/stats/overview' && req.method === 'GET') {
    const params = urlObj.searchParams;
    const fromParam = params.get('from');
    const toParam = params.get('to');
    const agentFilter = params.get('agentId') || '';
    const kioskFilter = params.get('kioskId') || '';
    const from = fromParam ? Number(fromParam) : null;
    const to = toParam ? Number(toParam) : null;

    const filtered = callLog.filter((e) => {
      if (Number.isFinite(from) && e.answeredAt < from) return false;
      if (Number.isFinite(to) && e.answeredAt > to) return false;
      if (kioskFilter && e.kioskId !== kioskFilter) return false;
      if (!entryMatchesAgentFilter(e, agentFilter)) return false;
      return true;
    });

    const entries = filtered
      .slice()
      .sort((a, b) => b.answeredAt - a.answeredAt)
      .map((e) => ({
        callId: e.callId,
        topic: e.topic,
        kioskId: e.kioskId,
        agentId: e.agentId,
        agentName: e.agentName,
        answeredAt: e.answeredAt,
        endedAt: e.endedAt,
        holdSeconds: e.holdSeconds,
        holdCount: e.holdCount,
        rating: ratingForCall(e.callId),
      }));

    const kioskSet = new Set();
    for (const e of callLog) if (e.kioskId) kioskSet.add(e.kioskId);
    for (const e of missedCallLog) if (e.kioskId) kioskSet.add(e.kioskId);

    // Calls that never got answered at all (guest gave up waiting, or lost
    // their connection before an agent picked up) — kept out of callLog
    // entirely (see missedCallLog's comment), so counted here from its own
    // list instead. There's no agent to filter these by (they never had
    // one), so picking a specific agent zeroes this out rather than
    // attributing someone else's missed calls to them.
    const missedFiltered = agentFilter
      ? []
      : missedCallLog.filter((e) => {
          if (Number.isFinite(from) && e.queuedAt < from) return false;
          if (Number.isFinite(to) && e.queuedAt > to) return false;
          if (kioskFilter && e.kioskId !== kioskFilter) return false;
          return true;
        });

    // Individual unanswered calls (who tried, from which kiosk, when, and
    // how it ended) — same filtering as missedFiltered above, just not
    // collapsed down to a count, so the dashboard can list them rather than
    // only showing the "Not answered" tile.
    const missed = missedFiltered
      .slice()
      .sort((a, b) => b.queuedAt - a.queuedAt)
      .map((e) => ({
        callId: e.callId,
        topic: e.topic,
        kioskId: e.kioskId,
        language: e.language,
        queuedAt: e.queuedAt,
        endedAt: e.endedAt,
        outcome: e.outcome,
      }));

    sendJson(res, 200, {
      totals: { ...statsForEntries(filtered), notAnswered: missedFiltered.length },
      entries,
      missed,
      filters: {
        agents: computeAgentStats().map((r) => ({
          value: r.agentId || `name:${encodeURIComponent(r.agentName)}`,
          label: r.agentName,
        })),
        kiosks: [...kioskSet].sort(),
      },
      note: persistenceNote(store.getStatus()),
    });
    return;
  }

  // Storage usage for the Configuration page's Storage panel. R2 has no
  // fixed capacity to report "space left" against, so this reports actual
  // usage (bytesUsed/objectCount) plus the 10GB free-tier figure as a
  // reference the client can turn into a meter.
  if (urlObj.pathname === '/api/admin/storage' && req.method === 'GET') {
    sendJson(res, 200, await getStorageUsage());
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

function handleGuestConnection(conn) {
  let myCallId = null;
  // Set once this connection authenticates as a kiosk account (see
  // 'kiosk-login' below) — kioskAccountId keys kioskSessions (the
  // exclusivity lock), kioskName is the plain display string that's been
  // going into call.kioskId all along, now sourced from the authenticated
  // account instead of trusted at face value from the client.
  let kioskAccountId = null;
  let kioskName = null;
  allConns.add(conn);

  conn.onMessage = async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'kiosk-login') {
      const given = String(msg.password || '');
      const { result, match } = await security.check(conn.ip, given, () => passwords.find(KIOSKS, given));
      if (!conn.alive) return; // closed while we were checking: don't register a dead connection
      if (result === 'blocked') {
        conn.send({ type: 'kiosk-login-fail', reason: 'too-many-attempts' });
        return;
      }
      if (!match) {
        conn.send({ type: 'kiosk-login-fail', reason: 'invalid-credentials' });
        return;
      }
      const existing = kioskSessions.get(match.id);
      // A page refresh tears down the old WebSocket and opens a brand-new
      // one, which immediately replays the stored password (see kiosk.js's
      // isReconnect auto-relogin). That new connection's login can easily
      // reach the server before the old socket's close has been detected
      // (TCP teardown isn't instant, and the keepalive/heartbeat interval
      // that catches a silently-dead socket runs on its own timer) — so
      // "existing session still registered" doesn't necessarily mean a
      // second, different device. sessionToken disambiguates: it's a value
      // only ever handed back to a connection that already authenticated
      // for this exact kiosk account, so a match here proves this is the
      // *same* login reconnecting, not a rival device guessing the
      // password, and it's safe to just take over the slot. No token (or a
      // mismatched one) means a genuinely separate login attempt, which
      // still gets the usual rejection while a session is active.
      const isSameSessionReconnect = !!(existing && msg.sessionToken && existing.kioskSessionToken === String(msg.sessionToken));
      if (existing && existing !== conn && !isSameSessionReconnect) {
        conn.send({ type: 'kiosk-login-fail', reason: 'already-active' });
        return;
      }
      kioskAccountId = match.id;
      kioskName = match.name;
      conn.kioskAccountId = kioskAccountId; // readable from outside this closure, same convention as conn.agentId
      // Keep the same token across a reconnect (rather than minting a new
      // one) so a second, later refresh still recognizes this as the same
      // session too, not just the first one.
      conn.kioskSessionToken = isSameSessionReconnect ? existing.kioskSessionToken : crypto.randomUUID();
      kioskSessions.set(kioskAccountId, conn);
      conn.send({ type: 'kiosk-login-ok', name: kioskName, branding: brandingForKiosk(match), sessionToken: conn.kioskSessionToken });
      return;
    }

    if (!kioskAccountId) return; // must sign in first — everything below is a signed-in kiosk's own connection

    if (msg.type === 'kiosk-logout') {
      // The idle screen's "Sign out" link is reachable by anyone standing
      // at the kiosk, not just staff, so signing out for real requires
      // re-entering this kiosk account's own password — the same gate as
      // signing in, just checked before undoing it. Without this, a guest
      // (or a prankster) could sign a kiosk out and leave it dead until
      // staff notice and walk over to re-enter the password themselves.
      const kiosk = KIOSKS.find((k) => k.id === kioskAccountId);
      const given = String(msg.password || '');
      const { result: gate } = await security.check(conn.ip, given, () => passwords.find(kiosk ? [kiosk] : [], given));
      if (gate !== 'ok') {
        conn.send({ type: 'kiosk-logout-fail', reason: gate === 'blocked' ? 'too-many-attempts' : undefined });
        return;
      }
      clearKioskChat(kioskAccountId, 'kiosk signed out');
      if (kioskSessions.get(kioskAccountId) === conn) kioskSessions.delete(kioskAccountId);
      if (myCallId) { endCall(myCallId, 'guest-disconnected'); myCallId = null; }
      conn.send({ type: 'kiosk-logout-ok' });
      kioskAccountId = null;
      kioskName = null;
      return;
    }

    // ---- Kiosk chat (guest side) ----
    if (msg.type === 'kchat-sync') {
      const s = kioskChats.get(kioskAccountId);
      if (s) sendKchatToKiosk(s); else conn.send({ type: 'kchat-ended' });
      return;
    }
    if (msg.type === 'kchat-send') {
      const text = String(msg.text || '').trim().slice(0, KCHAT_MAX_TEXT);
      if (!text) return;
      let s = kioskChats.get(kioskAccountId);
      const isNew = !s;
      if (isNew) {
        // A guest name is required to open a chat. It lives on this session only and is gone when the session ends.
        const guestName = cleanGuestName(msg.guestName);
        if (!guestName) { conn.send({ type: 'kchat-name-required' }); return; }
        s = { id: 'kc' + crypto.randomUUID().slice(0, 8), kioskId: kioskAccountId, kioskName: kioskName, guestName, agentId: null, agentName: null, createdAt: Date.now(), takenAt: null, messages: [], lastActivityAt: Date.now() };
        kioskChats.set(kioskAccountId, s);
      }
      kchatAddMessage(s, 'guest', text);
      sendKchatToKiosk(s);
      if (isNew || !s.agentId) {
        // Every signed-in agent gets the alert (or an updated preview) until someone takes it.
        sendKchatToAgents(isNew ? 'kchat-new' : 'kchat-update', s);
      } else {
        const owner = [...agentConns].filter((c) => c.agentId === s.agentId);
        owner.forEach((c) => c.send({ type: 'kchat-update', chat: kchatView(s) }));
      }
      return;
    }

    if (msg.type === 'join-queue') {
      const callId = nextCallId++;
      myCallId = callId;
      calls.set(callId, {
        topic: (msg.topic || 'General').slice(0, 60),
        kioskId: kioskName,
        language: enabledLanguageCodes().has(msg.language) ? msg.language : DEFAULT_LANGUAGE,
        guestConn: conn,
        agentConn: null,
        agentName: null,
        queuedAt: Date.now(),
        answeredAt: null,
        notes: '',
        transferredFrom: null,
        transferNote: null,
        transferCount: 0,
      });
      queue.push(callId);
      conn.send({ type: 'queued', callId, position: queue.indexOf(callId) + 1 });
      broadcastQueue();
      notifyIncomingCall(callId);
      return;
    }

    if (msg.type === 'signal' && myCallId) {
      const call = calls.get(myCallId);
      if (call && call.agentConn && call.agentConn.alive) {
        call.agentConn.send({ type: 'signal', callId: myCallId, signalType: msg.signalType, data: msg.data });
      }
      return;
    }

    if (msg.type === 'hangup' && myCallId) {
      endCall(myCallId, 'guest-hangup');
      myCallId = null;
      return;
    }

    if (msg.type === 'cancel-wait' && myCallId) {
      endCall(myCallId, 'guest-cancelled');
      myCallId = null;
    }
  };

  conn.onClose = () => {
    if (kioskAccountId) {
      const secs = Math.round((Date.now() - conn.connectedAt) / 1000);
      console.log(`[kiosk-drop] ${kioskName} (${kioskAccountId}) disconnected after ${secs}s, in call: ${myCallId ? 'yes' : 'no'}, reason: ${conn.closeReason || 'unknown'}`);
    }
    allConns.delete(conn);
    // Only clear the session lock if THIS connection still holds it — a
    // stale close firing after a newer login already replaced it (shouldn't
    // normally happen given the exclusivity check above, but costs nothing
    // to guard against) must not evict the new session.
    if (kioskAccountId && kioskSessions.get(kioskAccountId) === conn) kioskSessions.delete(kioskAccountId);
    if (myCallId) endCall(myCallId, 'guest-disconnected');
  };
}

// ======================================================================
// Kiosk chat — live text chat between a kiosk guest and ONE agent.
// ======================================================================
// A guest opens the chat on the kiosk; every signed-in agent gets a "new chat"
// alert; the first agent to take it owns it, and it disappears for everyone
// else. Closing the session wipes it. In memory only on purpose: no chat text
// is stored once a session is closed (the next guest must never see it).

const kioskChats = new Map(); // kioskAccountId -> session
const KCHAT_MAX_TEXT = 1000;
const KCHAT_HISTORY_DAYS = 30;                 // agents can read closed sessions this long
const kchatHistory = [];                       // closed sessions, oldest first — TEXT ONLY (pictures are never kept)
const KCHAT_MAX_MESSAGES = 200;
const KCHAT_MAX_IMAGE_CHARS = 700000;  // base64 data URL of a JPEG the agent's browser already downsized
const KCHAT_MAX_IMAGES = 12;           // per session — images live in memory until the session closes
const KCHAT_IMAGE_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const KCHAT_WAIT_EXPIRY_MS = 30 * 60 * 1000;   // nobody took it
const KCHAT_IDLE_EXPIRY_MS = 60 * 60 * 1000;   // no messages for an hour
const KCHAT_AGENT_GRACE_MS = 30 * 1000;        // agent's tab refreshing / reconnecting

const KCHAT_MAX_GUEST_NAME = 40;
function cleanGuestName(v) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, KCHAT_MAX_GUEST_NAME); }
function kchatView(s) {
  return {
    id: s.id, kioskId: s.kioskId, kioskName: s.kioskName, guestName: s.guestName || null, status: s.agentId ? 'active' : 'waiting',
    agentId: s.agentId, agentName: s.agentName, createdAt: s.createdAt, takenAt: s.takenAt,
    messages: s.messages,
  };
}
function sendKchatToKiosk(s) {
  const c = kioskSessions.get(s.kioskId);
  if (c) c.send({ type: 'kchat-state', chat: { status: s.agentId ? 'active' : 'waiting', guestName: s.guestName || null, agentName: s.agentName, avatar: s.agentId ? avatarFor(s.agentId) : null, messages: s.messages } });
}
function sendKchatToAgents(type, s, except) {
  for (const a of agentConns) if (a !== except) a.send({ type, chat: kchatView(s) });
}
function kchatAddMessage(s, from, text, agentName, image) {
  s.messages.push({ from, text, at: Date.now(), agentName: agentName || undefined, image: image || undefined });
  if (s.messages.length > KCHAT_MAX_MESSAGES) s.messages.shift();
  s.lastActivityAt = Date.now();
}
/** Ends and wipes a kiosk's chat; `reason` is shown to nobody but logs. */
function clearKioskChat(kioskId, reason, closer) {
  const s = kioskChats.get(kioskId);
  if (!s) return;
  kioskChats.delete(kioskId);
  clearTimeout(s.graceTimer);
  const c = kioskSessions.get(kioskId);
  if (c) c.send({ type: 'kchat-ended' });
  for (const a of agentConns) a.send({ type: 'kchat-closed', chatId: s.id });
  // Keep a text-only record for agents. A picture becomes a placeholder flag.
  if (s.messages.some((m) => m.from === 'guest')) {
    const record = {
      id: s.id, kioskId: s.kioskId, kioskName: s.kioskName, guestName: s.guestName || null, startedAt: s.createdAt, takenAt: s.takenAt,
      closedAt: Date.now(), agentName: s.agentName || null, closedBy: closer || null, reason,
      messages: s.messages.map((m) => ({ from: m.from, text: m.text, at: m.at, agentName: m.agentName, hadImage: m.image ? true : undefined })),
    };
    kchatHistory.push(record);
    store.appendKioskChatHistory(record);
    for (const a of agentConns) a.send({ type: 'kchat-history-add', session: record });
  }
  console.log(`[kchat] ${s.id} (${s.kioskName}) closed: ${reason}`);
}
function kchatHistoryPrune() {
  const cutoff = Date.now() - KCHAT_HISTORY_DAYS * 24 * 3600 * 1000;
  const before = kchatHistory.length;
  while (kchatHistory.length && kchatHistory[0].closedAt < cutoff) kchatHistory.shift();
  if (kchatHistory.length !== before) store.replaceKioskChatHistory(kchatHistory);
}
function kchatListFor() { return [...kioskChats.values()].map(kchatView); }
/** When an agent's last connection drops, give their chat back to the pool after a short grace. */
function kchatAgentDropped(agentId) {
  if ([...agentConns].some((c) => c.agentId === agentId)) return;
  for (const s of kioskChats.values()) {
    if (s.agentId !== agentId) continue;
    clearTimeout(s.graceTimer);
    s.graceTimer = setTimeout(() => {
      if ([...agentConns].some((c) => c.agentId === agentId)) return;
      s.agentId = null; s.agentName = null; s.takenAt = null;
      kchatAddMessage(s, 'system', 'Your agent was disconnected. Connecting you with another team member.');
      sendKchatToKiosk(s);
      sendKchatToAgents('kchat-new', s);
    }, KCHAT_AGENT_GRACE_MS);
    s.graceTimer.unref && s.graceTimer.unref();
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [kioskId, s] of kioskChats) {
    if (!s.agentId && now - s.createdAt > KCHAT_WAIT_EXPIRY_MS) clearKioskChat(kioskId, 'expired while waiting');
    else if (now - (s.lastActivityAt || s.createdAt) > KCHAT_IDLE_EXPIRY_MS) clearKioskChat(kioskId, 'idle expiry');
  }
}, 60 * 1000).unref();
setInterval(() => kchatHistoryPrune(), 6 * 3600 * 1000).unref();

function avatarFor(agentId) {
  const a = AGENTS.find((x) => x.id === agentId);
  return (a && a.avatar) || null;
}

function handleAgentConnection(conn) {
  let agentName = null;
  let agentId = null;
  allConns.add(conn);
  console.log('[agent] connection handler attached, waiting for messages');

  conn.onMessage = async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (err) {
      console.error('[agent] received non-JSON frame:', raw.slice(0, 200), err.message);
      return;
    }
    console.log('[agent] received message type:', msg.type);

    if (msg.type === 'agent-login') {
      const given = String(msg.password || '');
      const { result, match } = await security.check(conn.ip, given, () => passwords.find(AGENTS, given));
      if (!conn.alive) return;
      if (result === 'blocked') {
        conn.send({ type: 'agent-login-fail', reason: 'too-many-attempts' });
        return;
      }
      if (!match) {
        conn.send({ type: 'agent-login-fail' });
        return;
      }
      agentName = match.name;
      agentId = match.id;
      conn.agentId = agentId; // readable from outside this closure — see agentLanguages()/broadcastQueue()
      conn.status = 'online'; // a fresh sign-in is always online; agent.js re-sends 'busy' if they'd chosen it before a refresh
      conn.statusSince = Date.now();
      agentConns.add(conn);
      conn.send({ type: 'agent-login-ok', id: match.id, name: agentName, avatar: match.avatar || null });
      conn.send({ type: 'kchat-list', chats: kchatListFor() });
      conn.send({ type: 'kchat-history', sessions: kchatHistory });
      for (const s of kioskChats.values()) if (s.agentId === agentId) clearTimeout(s.graceTimer);
      broadcastQueue();
      return;
    }

    if (!agentName) return; // must log in first

    if (msg.type === 'set-status') {
      const nextStatus = msg.status === 'busy' ? 'busy' : 'online';
      if (nextStatus !== conn.status) conn.statusSince = Date.now();
      conn.status = nextStatus;
      if (conn.status === 'busy') { if (!conn.busySince) conn.busySince = Date.now(); }
      else closeBusyStretch(conn);
      conn.send({ type: 'status-updated', status: conn.status });
      // A waiting guest may now have (or lose) someone available — this
      // is also what makes a newly-online agent's ring start immediately,
      // since the queue itself was never hidden from them.
      syncBusyNotices();
      return;
    }

    if (msg.type === 'push-subscribe') {
      const ok = push.addSubscription(agentId, msg.subscription);
      conn.send({ type: ok ? 'push-subscribed' : 'push-subscribe-failed' });
      return;
    }
    if (msg.type === 'push-unsubscribe') {
      const ep = String((msg.endpoint) || '');
      if (push.hasSubscription(agentId, ep)) push.removeEndpoint(ep);
      conn.send({ type: 'push-unsubscribed' });
      return;
    }
    if (msg.type === 'push-test') {
      const n = await push.sendToAgents([agentId], { type: 'test' }, { ttl: 60, urgency: 'high' });
      conn.send({ type: 'push-test-sent', devices: n });
      return;
    }

    if (msg.type === 'set-avatar') {
      const agent = AGENTS.find((a) => a.id === agentId);
      const avatar = sanitizeAvatar(msg.avatar);
      if (!agent || !avatar) {
        conn.send({ type: 'avatar-save-failed' });
        return;
      }
      agent.avatar = avatar;
      const persisted = await saveAgents();
      conn.send({ type: 'avatar-saved', avatar, persisted, persistenceConfigured: store.configured });
      // Mid-call change: the guest's card updates straight away.
      for (const c of calls.values()) {
        if (c.agentConn === conn && c.guestConn && c.guestConn.alive) c.guestConn.send({ type: 'agent-avatar', avatar });
      }
      return;
    }

    // The agent's camera turned on/off (or they have none). The guest's kiosk
    // swaps the video for the avatar card while it's off.
    if (msg.type === 'camera-state' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) {
        call.agentCameraOn = !!msg.on;
        if (call.guestConn && call.guestConn.alive) call.guestConn.send({ type: 'agent-camera', on: call.agentCameraOn });
      }
      return;
    }

    if (msg.type === 'change-password') {
      const agent = AGENTS.find((a) => a.id === agentId);
      const currentPassword = String(msg.currentPassword || '');
      const newPassword = String(msg.newPassword || '').trim().slice(0, 60);
      if (!agent || !(await passwords.find([agent], currentPassword))) {
        conn.send({ type: 'change-password-fail', reason: 'incorrect-current-password' });
        return;
      }
      if (newPassword.length < passwords.MIN_NEW_LENGTH) {
        conn.send({ type: 'change-password-fail', reason: 'too-short' });
        return;
      }
      if (await passwords.find(AGENTS.filter((a) => a.id !== agentId), newPassword)) {
        conn.send({ type: 'change-password-fail', reason: 'in-use' });
        return;
      }
      await setPassword(agent, newPassword);
      const persisted = await saveAgents();
      conn.send({ type: 'change-password-ok', persisted, persistenceConfigured: store.configured });
      return;
    }

    if (msg.type === 'answer-call') {
      const callId = msg.callId;
      const call = calls.get(callId);
      if (!call || !queue.includes(callId)) {
        conn.send({ type: 'answer-failed', callId, reason: 'already-taken' });
        return;
      }
      // Defense in depth: the queue this agent was actually shown already
      // excludes calls in a language they don't speak (see broadcastQueue's
      // per-agent filtering / queueVisibleTo), but a stale client-side
      // queue snapshot (or a hand-crafted message) could still name a
      // callId this agent shouldn't be offered — re-check server-side
      // rather than trusting the client.
      if (!queueVisibleTo(call, conn)) {
        conn.send({ type: 'answer-failed', callId, reason: 'language-mismatch' });
        return;
      }
      // The queue-button guard in agent.js only stops a second answer from
      // the SAME browser tab (it checks its own local currentCallId) — it
      // has no idea this agent is also signed in elsewhere. Since an agent
      // password isn't tied to one device or tab, the same agent can be
      // logged in on a second phone/tablet/browser at the same time; without
      // this check, that second session could answer an entirely different
      // call and put one agent on two simultaneous video calls. Check across
      // every active call (not just this connection) by agentId instead.
      const alreadyOnACall = [...calls.values()].some((c) => c.agentId === agentId && c.answeredAt);
      if (alreadyOnACall) {
        conn.send({ type: 'answer-failed', callId, reason: 'already-on-a-call' });
        return;
      }
      cancelCallPush(callId, call, `Answered by ${agentName}.`);
      removeFromQueue(callId);
      call.agentConn = conn;
      call.agentId = agentId;
      call.agentName = agentName;
      call.answeredAt = Date.now();
      call.agentCameraOn = true; // until the agent's browser says otherwise (camera-state)
      conn.send({
        type: 'call-assigned',
        callId,
        uploadToken: issueUploadToken(callId),
        topic: call.topic,
        kioskId: call.kioskId,
        queuedAt: call.queuedAt,
        language: call.language,
        languageLabel: languageLabel(call.language),
        transferredFrom: call.transferredFrom || null,
        transferNote: call.transferNote || null,
      });
      if (call.guestConn && call.guestConn.alive) {
        call.guestConn.send({ type: 'call-accepted', agentName, avatar: avatarFor(agentId), cameraOn: true });
      }
      broadcastQueue();
      return;
    }

    if (msg.type === 'transfer-call' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) {
        transferCall(msg.callId, {
          note: String(msg.note || '').trim().slice(0, 500),
          language: msg.language,
          fromAgentName: agentName,
        });
      }
      return;
    }

    if (msg.type === 'signal' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn && call.guestConn && call.guestConn.alive) {
        call.guestConn.send({ type: 'signal', signalType: msg.signalType, data: msg.data });
      }
      return;
    }

    if (msg.type === 'hold-call' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) beginHold(msg.callId);
      return;
    }

    if (msg.type === 'resume-call' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) resumeHold(msg.callId, 'manual');
      return;
    }

    if (msg.type === 'note' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) call.notes = String(msg.text || '').slice(0, 2000);
      return;
    }

    if (msg.type === 'end-call' && msg.callId) {
      const call = calls.get(msg.callId);
      if (call && call.agentConn === conn) endCall(msg.callId, 'agent-ended');
      return;
    }

    if (msg.type === 'get-log') {
      // Recording links are shown to agents only while the admin switch
      // (Configuration > Recordings) is on. Calls are recorded either way.
      const showRecordings = CONFIG.agentsCanPlayRecordings === true;
      const entries = await Promise.all(
        callLog.slice(-50).reverse().map(async (e) => ({ ...e, recording: showRecordings ? await recordingForCall(e) : null, rating: ratingForCall(e.callId) }))
      );
      conn.send({ type: 'call-log', entries });
      return;
    }

    // ---- Kiosk chat (agent side) ----
    if (msg.type === 'kchat-take') {
      const s = [...kioskChats.values()].find((x) => x.id === msg.chatId);
      if (!s) { conn.send({ type: 'kchat-take-failed', chatId: msg.chatId, reason: 'gone' }); return; }
      if (s.agentId && s.agentId !== agentId) { conn.send({ type: 'kchat-take-failed', chatId: s.id, reason: 'taken', by: s.agentName }); return; }
      if (!s.agentId) {
        s.agentId = agentId; s.agentName = agentName; s.takenAt = Date.now();
        kchatAddMessage(s, 'system', `${agentName} joined the chat`);
        // Everyone (including the taker's other tabs) learns who has it, so the alert disappears.
        // Everyone learns who has it (so the alert disappears); only the taker gets the messages.
        for (const a of agentConns) a.send({ type: 'kchat-taken', chat: a.agentId === agentId ? kchatView(s) : { id: s.id, kioskName: s.kioskName, guestName: s.guestName || null, agentId: s.agentId, agentName: s.agentName, status: 'active', messages: [] } });
        sendKchatToKiosk(s);
      } else {
        conn.send({ type: 'kchat-update', chat: kchatView(s) });
      }
      return;
    }
    if (msg.type === 'kchat-reply') {
      const s = [...kioskChats.values()].find((x) => x.id === msg.chatId);
      const text = String(msg.text || '').trim().slice(0, KCHAT_MAX_TEXT);
      let image = null;
      if (msg.image != null) {
        image = String(msg.image);
        const used = s ? s.messages.filter((m) => m.image).length : 0;
        if (image.length > KCHAT_MAX_IMAGE_CHARS || !KCHAT_IMAGE_RE.test(image) || used >= KCHAT_MAX_IMAGES) {
          conn.send({ type: 'kchat-image-rejected', reason: used >= KCHAT_MAX_IMAGES ? 'Too many images in this chat.' : 'That image could not be sent (too large or not a supported picture).' });
          return;
        }
      }
      if (!s || s.agentId !== agentId || (!text && !image)) return;
      kchatAddMessage(s, 'agent', text, agentName, image);
      sendKchatToKiosk(s);
      // Only the owning agent's tabs get the thread — other agents never see a taken chat's content.
      for (const c of agentConns) if (c.agentId === agentId) c.send({ type: 'kchat-update', chat: kchatView(s) });
      return;
    }
    if (msg.type === 'kchat-close') {
      const s = [...kioskChats.values()].find((x) => x.id === msg.chatId);
      if (!s || s.agentId !== agentId) return;
      clearKioskChat(s.kioskId, 'closed by agent', agentName);
      return;
    }

    if (msg.type === 'get-chats') {
      const conversations = [...chatConversations.values()].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      conn.send({ type: 'chat-list', conversations });
      return;
    }

    if (msg.type === 'chat-mark-read' && msg.conversationId) {
      const convo = chatConversations.get(msg.conversationId);
      if (convo && convo.unread) {
        convo.unread = false;
        broadcastChatUpdate(convo);
        store.persistChat(convo).catch(() => {});
      }
      return;
    }

    if (msg.type === 'send-chat-reply' && msg.conversationId) {
      const convo = chatConversations.get(msg.conversationId);
      if (!convo) return;
      const text = String(msg.text || '').trim().slice(0, 2000);
      if (!text) return;
      try {
        if (convo.platform === 'whatsapp') await chat.sendWhatsAppMessage(convo.contactId, text);
        else if (convo.platform === 'messenger') await chat.sendMessengerMessage(convo.contactId, text);
        else throw new Error(`unknown chat platform: ${convo.platform}`);
        convo.messages.push({ direction: 'out', text, at: Date.now(), agentName });
        if (convo.messages.length > CHAT_MESSAGES_PER_CONVO_LIMIT) convo.messages.shift();
        convo.lastMessageAt = Date.now();
        convo.unread = false;
        broadcastChatUpdate(convo);
        store.persistChat(convo).catch(() => {});
      } catch (err) {
        console.error('[chat] send failed:', err.message);
        conn.send({ type: 'chat-send-failed', conversationId: convo.id, error: err.message });
      }
    }
  };

  conn.onClose = () => {
    console.log('[agent] connection closed, was logged in as:', agentName || '(never logged in)');
    allConns.delete(conn);
    agentConns.delete(conn);
    closeBusyStretch(conn);
    if (conn.agentId && ![...agentConns].some((c) => c.agentId === conn.agentId)) { agentLastSignedOut.set(conn.agentId, Date.now()); kchatAgentDropped(conn.agentId); }
    // Any call this agent was actively on gets ended so the guest isn't stuck.
    for (const [callId, call] of calls) {
      if (call.agentConn === conn) endCall(callId, 'agent-disconnected');
    }
    syncBusyNotices(); // the last online agent leaving means waiting guests are now "all busy"
  };
}

// ======================================================================
// HTTP server + upgrade wiring
// ======================================================================

const server = http.createServer((req, res) => {
  security.setSecurityHeaders(req, res);
  if (!security.urlIsReadable(req.url)) { res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request'); return; }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, queue: queue.length, activeCalls: calls.size, agents: agentConns.size }));
    return;
  }
  const urlObj = new URL(req.url, 'http://x');
  if (urlObj.pathname.startsWith('/api/admin/')) {
    handleAdminApi(req, res, urlObj).catch((err) => {
      console.error('[admin api] error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  if (urlObj.pathname === '/api/turn-credentials' && req.method === 'GET') {
    handleTurnCredentials(req, res).catch((err) => {
      console.error('[turn] unhandled error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  if (urlObj.pathname === '/api/push-key' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ publicKey: push.publicKey() }));
    return;
  }
  if (urlObj.pathname === '/api/call-config' && req.method === 'GET') {
    handleCallConfig(req, res);
    return;
  }
  // Unified sign-in page (/login): says which role(s) a password belongs to,
  // so one page can send admins to /admin and agents to /agent. Checks only —
  // creates no session. Failed tries are slowed down a little.
  if (urlObj.pathname === '/api/login-role' && req.method === 'POST') {
    readJsonBody(req).then(async (body) => {
      const pw = String(body.password || '');
      const roles = [];
      const { result: gate } = await security.check(security.clientIp(req), pw, async () => {
        if (await passwords.find(ADMINS, pw)) roles.push('admin');
        if (await passwords.find(AGENTS, pw)) roles.push('agent');
        return roles.length;
      });
      if (gate === 'blocked') { sendJson(res, 429, { error: 'too_many_attempts' }); return; }
      if (!roles.length) await new Promise((r) => setTimeout(r, 800));
      sendJson(res, 200, { roles });
    }).catch(() => sendJson(res, 400, { error: 'invalid JSON' }));
    return;
  }
  if (urlObj.pathname === '/api/agent/request-password-reset' && req.method === 'POST') {
    handlePasswordResetRequest(req, res).catch((err) => {
      console.error('[password-reset] unhandled error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  if (urlObj.pathname === '/api/recordings/chunk' && req.method === 'POST') {
    handleRecordingChunk(req, res, urlObj).catch((err) => {
      console.error('[recordings] chunk upload error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  if (urlObj.pathname === '/api/recordings/finish' && req.method === 'POST') {
    handleRecordingFinish(req, res).catch((err) => {
      console.error('[recordings] finish error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  if (urlObj.pathname === '/api/ratings' && req.method === 'POST') {
    handleSubmitRating(req, res).catch((err) => {
      console.error('[ratings] unhandled error:', err);
      sendJson(res, 500, { error: 'internal error' });
    });
    return;
  }
  const recordingFileMatch = urlObj.pathname.match(/^\/api\/recordings\/file\/([^/]+)$/);
  if (recordingFileMatch && req.method === 'GET') {
    handleRecordingFile(req, res, recordingFileMatch[1], urlObj);
    return;
  }
  if (urlObj.pathname === '/webhooks/whatsapp') {
    if (req.method === 'GET') { handleWebhookVerify(req, res, urlObj); return; }
    if (req.method === 'POST') {
      handleWhatsAppWebhookPost(req, res).catch((err) => {
        console.error('[webhook] WhatsApp: unhandled error:', err);
        try { res.writeHead(500).end(); } catch { /* response already sent */ }
      });
      return;
    }
  }
  if (urlObj.pathname === '/webhooks/messenger') {
    if (req.method === 'GET') { handleWebhookVerify(req, res, urlObj); return; }
    if (req.method === 'POST') {
      handleMessengerWebhookPost(req, res).catch((err) => {
        console.error('[webhook] Messenger: unhandled error:', err);
        try { res.writeHead(500).end(); } catch { /* response already sent */ }
      });
      return;
    }
  }
  serveStatic(req, res);
});

server.on('upgrade', (req, socket, head) => {
  const ip = req.socket.remoteAddress;
  console.log(`[upgrade] request for ${req.url} from ${ip}, headers:`, JSON.stringify({
    upgrade: req.headers['upgrade'],
    connection: req.headers['connection'],
    'sec-websocket-key': req.headers['sec-websocket-key'] ? '(present)' : '(MISSING)',
    'sec-websocket-version': req.headers['sec-websocket-version'],
  }));

  socket.on('error', (err) => console.error('[upgrade] raw socket error:', err.message));

  if (!security.urlIsReadable(req.url)) { socket.destroy(); return; }

  if (req.url.startsWith('/ws')) {
    const role = new URL(req.url, 'http://x').searchParams.get('role');
    const conn = acceptWebSocket(req, socket);
    if (!conn) {
      console.error(`[upgrade] rejected ${req.url} — missing Sec-WebSocket-Key`);
      return;
    }
    conn.ip = security.clientIp(req);
    console.log(`[upgrade] 101 handshake sent for role=${role}`);
    if (role === 'agent') handleAgentConnection(conn);
    else handleGuestConnection(conn);
    // A proxy (Render's included) can forward bytes that arrived right after
    // the upgrade request in the same read — Node's http parser captures
    // those in `head` instead of re-emitting them as a 'data' event. Skipping
    // this meant any client that sent its first frame quickly would have
    // those bytes silently dropped, leaving the connection stuck forever.
    if (head && head.length) {
      console.log(`[upgrade] feeding ${head.length} buffered bytes from head`);
      conn._onData(head);
    }
  } else {
    console.log(`[upgrade] rejected non-/ws path: ${req.url}`);
    socket.destroy();
  }
});

// A parse error or handler bug on ONE connection should never take the
// whole server down for every other guest/agent currently on a call.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException (server kept running):', err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection (server kept running):', err);
});

// Keepalive pings so a proxy in front of this server (Render's included)
// doesn't treat a quiet-but-live connection as idle and close it out from
// under an in-progress call — AND, just as importantly, so dead connections
// (network drop, closed laptop lid, wifi that silently stopped routing)
// actually get detected and cleaned up.
//
// Sending pings alone doesn't do that second part: a plain TCP write into a
// socket whose other end has vanished without a clean FIN/RST doesn't error
// out on its own — the OS won't give up on it until its own retransmission
// timeout, which defaults to many minutes (sometimes much longer). Until
// then this connection would just sit in agentConns looking perfectly
// "alive", silently swallowing every queue-update (and the ring that comes
// with it) sent its way — this is what made a signed-in agent stop hearing
// new calls after their laptop slept or their network dropped for a while,
// with nothing but a missed heartbeat to tell.
//
// So this tracks the standard ping/pong liveness pattern instead: each
// connection is expected to answer the PREVIOUS ping (heartbeatOk, set by
// the pong handler in _handleFrame) before the next one goes out. Miss one
// full cycle and it's terminated outright — same cleanup a real close would
// trigger (onClose(), which drops it from agentConns/allConns and ends any
// call it was on) — rather than waiting on the OS to eventually notice.
setInterval(() => {
  for (const c of allConns) {
    if (!c.heartbeatOk) {
      console.log('[keepalive] connection missed a heartbeat — terminating as dead');
      c.terminate('heartbeat missed — no pong within ' + 20 + ' s (connection silently dead: sleep, wifi drop, proxy idle timeout)');
      continue;
    }
    c.heartbeatOk = false;
    c.ping();
  }
}, 20000).unref();

// ======================================================================
// Startup — load agents + call history from persistent storage (if
// configured) before accepting any connections, so the very first agent
// login or admin dashboard view already sees the real, durable state.
// ======================================================================

/** The list on local disk is wiped by a redeploy on most hosts; Redis keeps the lasting copy. */
async function restoreRecordingsIndex() {
  const id = (r) => r.filename || r.key;
  const stored = await store.loadRecordings();
  const known = new Set(stored.map(id));
  const localOnly = recordingsIndex.filter((r) => !known.has(id(r)));
  for (const r of localOnly) await store.persistRecording(r);
  recordingsIndex = [...stored, ...localOnly].sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
  console.log(`[recordings] ${recordingsIndex.length} recording(s) on file; storage: ${r2.configured ? 'R2' : 'this server\'s local disk (lost on restart or redeploy, see README)'}`);
}

async function main() {
  if (store.configured) {
    const connected = await store.checkConnection();
    if (connected) {
      console.log('[store] connected to Upstash Redis — agents and call history will persist across restarts and redeploys.');
    } else {
      console.log('[store] Upstash Redis is configured but not reachable right now — starting with local/in-memory data; will retry persisting on the next change.');
    }
  } else {
    console.log('[store] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set — running without persistent storage (agents.json + in-memory call history only, see README).');
  }

  AGENTS = await store.loadAgents(AGENTS);
  const agentsLoaded = !store.configured || store.getStatus().connected;
  const { agents: migratedAgents, changed: agentsMigrated } = migrateAgentRecords(AGENTS);
  AGENTS = migratedAgents;
  if (agentsMigrated) {
    console.log('[agents] upgraded stored agent record(s) from the old PIN scheme to the new id/password scheme.');
    await saveAgents();
  }
  KIOSKS = await store.loadKiosks(KIOSKS);
  const kiosksLoaded = !store.configured || store.getStatus().connected;
  const { kiosks: migratedKiosks, changed: kiosksMigrated } = migrateKioskRecords(KIOSKS);
  KIOSKS = migratedKiosks;
  if (kiosksMigrated) {
    console.log('[kiosks] upgraded stored kiosk record(s) to the kiosk-groups scheme (added groupId, dropped any stale per-kiosk branding) — branding now lives on kiosk groups.');
    await saveKiosks();
  }
  KIOSK_GROUPS = await store.loadKioskGroups(KIOSK_GROUPS);

  // Admin accounts — same seed/fallback/Redis pattern as the above, except
  // the very first boot after upgrading from the old single shared admin
  // password needs one extra step: carrying that password over as the
  // first (and, until more are added, only) account's password rather
  // than falling back to a fresh 'letmein' default, so nobody already
  // using this app is locked out by the upgrade. That first-boot case is
  // "no admins.json existed on disk AND (Redis isn't configured, or
  // nothing's been saved to its vfd:admins key yet)" — loadAdmins()
  // returns null in both the "not configured" and "nothing saved yet"
  // cases, so adminsFileExisted (captured before this ever writes
  // anything, see readLocalAdminsFile() above) is what tells them apart
  // from an already-migrated install with no Redis.
  const redisAdmins = await store.loadAdmins();
  const adminsLoaded = !store.configured || store.getStatus().connected;
  if (redisAdmins) {
    ADMINS = redisAdmins;
  } else if (!adminsFileExisted) {
    const legacyPassword = await store.loadAdminPassword(readLegacyAdminPassword());
    ADMINS = [{ id: crypto.randomUUID(), name: 'Admin', password: legacyPassword }];
    console.log('[admins] migrated the existing admin password into the new named-admin-accounts scheme (account name: "Admin") — add more from User Management.');
    await saveAdmins();
  }
  // If storage could not be read we are holding the local seed data: hash it in
  // memory, but never write it back over the real accounts.
  for (const [label, list, loaded, save] of [['agent', AGENTS, agentsLoaded, saveAgents], ['kiosk', KIOSKS, kiosksLoaded, saveKiosks], ['admin', ADMINS, adminsLoaded, saveAdmins]]) {
    const n = await hashStoredPasswords(list);
    if (!n) continue;
    if (loaded) await save();
    console.log(`[passwords] hashed ${n} ${label} password(s)${loaded ? '' : ' in memory only (storage unreachable)'}`);
  }
  CONFIG = await store.loadConfig(CONFIG);
  await push.init();
  callLog.push(...await store.loadCallLog());
  missedCallLog.push(...await store.loadMissedCallLog());
  busyLog.push(...await store.loadBusyLog());
  statusSnapshots.push(...await store.loadStatusSnapshots());
  kchatHistory.push(...await store.loadKioskChatHistory());
  kchatHistoryPrune();
  for (const c of await store.loadChats()) chatConversations.set(c.id, c);
  for (const r of await store.loadRatings()) ratings.set(r.callId, r);
  await restoreRecordingsIndex();
  // Carry call numbering on from history so a new call never reuses an old number.
  for (const id of [...callLog, ...missedCallLog, ...recordingsIndex].map((e) => Number(e.callId)).concat([...ratings.keys()].map(Number))) {
    if (id >= nextCallId) nextCallId = id + 1;
  }

  if (turn.configured) {
    console.log('[turn] Cloudflare TURN configured — calls will use it to connect across networks that block direct peer-to-peer.');
  } else {
    console.log('[turn] CLOUDFLARE_TURN_KEY_ID / CLOUDFLARE_TURN_API_TOKEN not set — calls fall back to STUN-only, which cannot relay across networks that block direct connections (see README\'s "Video call relay" section).');
  }

  if (r2.configured) {
    console.log('[recordings] Cloudflare R2 configured — call recordings and kiosk-group branding images (logos/backgrounds) will be uploaded there and persist across restarts/redeploys.');
  } else {
    console.log('[recordings] R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET not set — recordings and kiosk-group branding images stay on local disk only, which most Render plans wipe on redeploy/restart (see README\'s "Call recordings" section).');
  }

  if (chat.whatsappConfigured || chat.messengerConfigured) {
    if (!chat.webhooksConfigured) {
      console.log('[chat] WARNING: a send channel (WhatsApp/Messenger) is configured but META_APP_SECRET / META_WEBHOOK_VERIFY_TOKEN is missing — incoming messages will be rejected until both are set. See the README.');
    } else {
      console.log(`[chat] enabled: ${[chat.whatsappConfigured && 'WhatsApp', chat.messengerConfigured && 'Messenger'].filter(Boolean).join(' + ')}. Webhook URLs: /webhooks/whatsapp, /webhooks/messenger`);
    }
  } else {
    console.log('[chat] WhatsApp/Messenger not configured — the Chats tab in the agent dashboard will stay empty until you set it up (see README).');
  }

  server.listen(PORT, () => {
    console.log(`Virtual Front Desk listening on http://localhost:${PORT}`);
    console.log(`  Guest kiosk:    http://localhost:${PORT}/`);
    console.log(`  Agent dashboard: http://localhost:${PORT}/agent`);
    console.log(`  Admin dashboard: http://localhost:${PORT}/admin`);
    maybeTakeStatusSnapshot();
    setInterval(maybeTakeStatusSnapshot, 30 * 1000).unref();
    setTimeout(pruneOldRecordings, 60 * 1000).unref();
    setInterval(pruneOldRecordings, 6 * 3600 * 1000).unref();
    console.log(`  Loaded ${ADMINS.length} admin account(s), ${AGENTS.length} agent(s), ${KIOSKS.length} kiosk account(s), ${KIOSK_GROUPS.length} kiosk group(s), ${callLog.length} call history entr${callLog.length === 1 ? 'y' : 'ies'}, ${chatConversations.size} chat conversation(s).`);
  });
}

main().catch((err) => {
  console.error('Fatal error during startup:', err);
  process.exit(1);
});

import {verifyDatabase} from './server/database-boundary.mjs';
import {PREF_DEFAULTS,RECOMMENDED_PREFS,prefsOf,validPref,allowsPush} from './server/notification-preferences.mjs';
import {createModeration} from './server/moderation.mjs';
import {createPlaceCommunity} from './server/place-community.mjs';
import {mobileReleaseRoute} from './server/mobile-release.mjs';
// Lebo, on foot: serves the guide and its data, plus the dad-network API (Google sign-in, households, friends, pins, invites).
import webpush from 'web-push';
import { createNative, nativeEnabled, nativeRequest, nativeCors, bearer } from './server/native.mjs';
import { nativeRoutes } from './server/native-routes.mjs';
import { buildPlaces, pullOverture, latestRelease } from './places-build.mjs';
import { aiEnabled, extractEvents, tagEvents, THEMES } from './ai-events.mjs';
import { unzipSync, Unzip, UnzipInflate, strFromU8 } from 'fflate';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { randomBytes, createHash, createCipheriv, createDecipheriv, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
process.chdir(fileURLToPath(new URL('.', import.meta.url)));

const ON_RAILWAY = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const DEV_LOGIN = !ON_RAILWAY && process.env.DEV_LOGIN === '1';
const HOUSEHOLD_MAX = 6;
const KID_BANDS = ['baby', 'toddler', 'preschool', 'elementary', 'tween', 'teen', 'adult'];
const INTERESTS = ['coffee', 'running', 'hiking', 'biking', 'golf', 'fishing', 'grilling', 'craft-beer', 'board-games', 'coaching', 'pittsburgh-sports', 'home-projects', 'music', 'camping', 'cooking', 'tech', 'pickleball', 'gym'];
const OPEN_TO = ['playdates', 'park-meetups', 'dad-walks', 'carpools', 'dads-night', 'coaching-help', 'tool-lending'];
const SCHOOLS = ['foster', 'hoover', 'howe', 'jefferson-el', 'lincoln', 'markham', 'washington', 'jefferson-ms', 'mellon', 'mtlhs', 'st-bernard', 'preschool', 'homeschool'];
const ACTIVITIES = ['soccer', 'baseball', 'basketball', 'hockey', 'football', 'lacrosse', 'swim', 'gymnastics', 'dance', 'scouts', 'music-lessons', 'martial-arts', 'theater', 'stem'];
const PROMPTS = ['ask-me', 'lebo-spot', 'saturday', 'help-with'];
const pick = (v, allowed, max = 20) => [...new Set((Array.isArray(v) ? v : []).map(String).filter(x => allowed.includes(x)))].slice(0, max);
// a dad's own tag is stored as "~Their words" next to the fixed keys
const customTag = x => { const s = String(x).slice(1).normalize('NFKC').replace(/[^\p{L}\p{N} &'./+-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30); return s.length >= 2 ? '~' + s : null; };
const pickTags = (v, allowed, max = 20) => { const out = [], seen = new Set();
  for (const x of (Array.isArray(v) ? v : []).map(String)) { const k = allowed.includes(x) ? x : x.startsWith('~') ? customTag(x) : null; if (k && !seen.has(k.toLowerCase())) { seen.add(k.toLowerCase()); out.push(k); } }
  return out.slice(0, max); };
const tagOk = allowed => k => allowed.includes(k) || (k.startsWith('~') && k.length >= 3 && k.length <= 31);
const arr = t => { try { const a = JSON.parse(t || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const obj = t => { try { const o = JSON.parse(t || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
const STAT_FLOOR = 3;
const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads';
await mkdir(UPLOAD_DIR, { recursive: true });
const IMG_MAX_BYTES = 2_500_000, IMG_QUOTA = 300;
// Keep only what's needed to show a JPEG: drop EXIF/XMP/GPS/comments (APP1-APP15, COM). Returns null if it isn't a JPEG.
function stripJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  const out = [buf.subarray(0, 2)]; let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xFF) return null;
    const mk = buf[i + 1];
    if (mk === 0xDA) { out.push(buf.subarray(i)); return Buffer.concat(out); } // start of image data: copy the rest
    if (mk === 0xD8 || mk === 0x01 || (mk >= 0xD0 && mk <= 0xD7)) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
    const len = buf.readUInt16BE(i + 2); if (len < 2 || i + 2 + len > buf.length) return null;
    const drop = (mk >= 0xE1 && mk <= 0xEF) || mk === 0xFE;
    if (!drop) out.push(buf.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return null;
}
const imgPath = id => join(UPLOAD_DIR, id + '.jpg');
const rmImg = async id => { try { await unlink(imgPath(id)); } catch {} };
const BOARD_CATS = ['free', 'wanted', 'question', 'recs', 'heads-up', 'lost-found']; // never report a count smaller than this
const RESEND_API_KEY = process.env.RESEND_API_KEY || '', EMAIL_FROM = process.env.EMAIL_FROM || '';
const EMAIL_ENABLED = !!(RESEND_API_KEY && EMAIL_FROM) || DEV_LOGIN;
const APP_NAME = process.env.APP_NAME || 'Lebo Dads';
const outbox = []; // local testing only
async function sendEmail({ to, subject, text, html }) {
  if (DEV_LOGIN && !RESEND_API_KEY) { outbox.unshift({ to, subject, text, at: new Date().toISOString() }); outbox.length = Math.min(outbox.length, 50); return; }
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, text, html }) });
  if (!r.ok) throw new Error('email send failed (' + r.status + ')');
}
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const emailShell = (title, bodyHtml) => `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2a44;background:#f3ecdd;border-radius:12px"><div style="font:600 12px/1 system-ui;letter-spacing:.14em;text-transform:uppercase;color:#5b6275">${escHtml(APP_NAME)}</div><h1 style="font:400 26px/1.15 Georgia,serif;margin:10px 0 14px">${escHtml(title)}</h1>${bodyHtml}<p style="font-size:12px;color:#5b6275;margin-top:24px">You're getting this because someone used this address on ${escHtml(APP_NAME)}, a private walking map and network for Mt. Lebanon dads. If that wasn't you, ignore this email.</p></div>`;
const validEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);

// ---------- encryption for home locations (AES-256-GCM, key only in the server's environment) ----------
const HOME_KEY = process.env.HOME_KEY ? Buffer.from(process.env.HOME_KEY.trim(), 'base64') : (ON_RAILWAY ? null : randomBytes(32));
if (!HOME_KEY || HOME_KEY.length !== 32) { console.error('HOME_KEY must be set to 32 random bytes (base64)'); process.exit(1); }
const seal = obj => { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', HOME_KEY, iv), body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return 'v1.' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64'); };
const unseal = s => { if (!s) return null; try { const b = Buffer.from(s.slice(3), 'base64'), d = createDecipheriv('aes-256-gcm', HOME_KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')); } catch { return null; } };
const sha = s => createHash('sha256').update(String(s)).digest('hex');

// ---------- database ----------
let q, pgPool = null;
if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  pgPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 15, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
  pgPool.on('error', err => console.error('pg pool error', err));
  q = (text, params = []) => pgPool.query(text, params).then(r => r.rows);
} else {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  q = (text, params = []) => db.query(text, params).then(r => r.rows);
  console.log('using in-memory database (local testing)');
}
if (ON_RAILWAY || process.env.RAILWAY_ENVIRONMENT_ID) await verifyDatabase(q);
await q(`CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL, display_name TEXT NOT NULL, avatar TEXT,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE, banned BOOLEAN NOT NULL DEFAULT FALSE, invited_by INT,
  discoverable BOOLEAN NOT NULL DEFAULT FALSE, hood TEXT, home_x REAL, home_y REAL, home_addr TEXT, home_shared BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ`);
await q(`CREATE TABLE IF NOT EXISTS households (id SERIAL PRIMARY KEY, home_enc TEXT, hood TEXT, home_shared BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS household_id INT REFERENCES households(id) ON DELETE SET NULL`);
await q(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL)`);
await q(`CREATE TABLE IF NOT EXISTS invites (code TEXT PRIMARY KEY, created_by INT REFERENCES users(id) ON DELETE CASCADE, uses INT NOT NULL DEFAULT 0, max_uses INT NOT NULL DEFAULT 5, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE invites ADD COLUMN IF NOT EXISTS household_id INT REFERENCES households(id) ON DELETE CASCADE`);
await q(`CREATE TABLE IF NOT EXISTS friendships (a INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, b INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_by INT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (a, b), CHECK (a < b))`);
await q(`CREATE TABLE IF NOT EXISTS blocks (blocker INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, blocked INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (blocker, blocked))`);
await q(`CREATE TABLE IF NOT EXISTS posts (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  place_label TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, at_home BOOLEAN NOT NULL DEFAULT FALSE, visibility TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL, removed BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS rsvps (post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (post_id, user_id))`);
await q(`CREATE TABLE IF NOT EXISTS reports (id SERIAL PRIMARY KEY, reporter INT REFERENCES users(id) ON DELETE SET NULL, post_id INT REFERENCES posts(id) ON DELETE CASCADE,
  user_id INT REFERENCES users(id) ON DELETE CASCADE, reason TEXT NOT NULL, resolved BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
await q(`ALTER TABLE users ALTER COLUMN google_sub DROP NOT NULL`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarded BOOLEAN NOT NULL DEFAULT FALSE`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS checklist_dismissed BOOLEAN NOT NULL DEFAULT FALSE`);
await q(`CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users (lower(email))`);
await q(`ALTER TABLE invites ADD COLUMN IF NOT EXISTS email TEXT`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS interests TEXT NOT NULL DEFAULT '[]'`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS open_to TEXT NOT NULL DEFAULT '[]'`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS about TEXT NOT NULL DEFAULT ''`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_vis TEXT NOT NULL DEFAULT 'members'`);
await q(`ALTER TABLE users ALTER COLUMN profile_vis SET DEFAULT 'friends'`);
await q(`ALTER TABLE households ADD COLUMN IF NOT EXISTS kids TEXT NOT NULL DEFAULT '[]'`);
await q(`ALTER TABLE households ADD COLUMN IF NOT EXISTS schools TEXT NOT NULL DEFAULT '[]'`);
await q(`ALTER TABLE households ADD COLUMN IF NOT EXISTS activities TEXT NOT NULL DEFAULT '[]'`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS prompts TEXT NOT NULL DEFAULT '{}'`);
await q(`CREATE TABLE IF NOT EXISTS threads (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, cat TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  hood TEXT, visibility TEXT NOT NULL DEFAULT 'members', status TEXT NOT NULL DEFAULT 'open', removed BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), active_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS replies (id SERIAL PRIMARY KEY, thread_id INT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, removed BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS board_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()`);
await q(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS thread_id INT REFERENCES threads(id) ON DELETE CASCADE`);
await q(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS reply_id INT REFERENCES replies(id) ON DELETE CASCADE`);
await q(`CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, thread_id INT REFERENCES threads(id) ON DELETE CASCADE,
  reply_id INT REFERENCES replies(id) ON DELETE CASCADE, bytes INT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS convos (id SERIAL PRIMARY KEY, a INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, b INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id INT REFERENCES threads(id) ON DELETE SET NULL, last_at TIMESTAMPTZ NOT NULL DEFAULT now(), created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (a, b), CHECK (a < b))`);
await q(`CREATE TABLE IF NOT EXISTS messages (id SERIAL PRIMARY KEY, convo_id INT NOT NULL REFERENCES convos(id) ON DELETE CASCADE, sender INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE INDEX IF NOT EXISTS messages_convo ON messages (convo_id, id)`);
await q(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS share JSONB`); // an event or plan sent with "Send to dads"
await q(`CREATE TABLE IF NOT EXISTS convo_reads (convo_id INT NOT NULL REFERENCES convos(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, read_id INT NOT NULL DEFAULT 0, PRIMARY KEY (convo_id, user_id))`);
await q(`ALTER TABLE images ADD COLUMN IF NOT EXISTS message_id INT REFERENCES messages(id) ON DELETE CASCADE`);
await q(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS message_id INT REFERENCES messages(id) ON DELETE CASCADE`);
await q(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS message_text TEXT`);
await q(`CREATE TABLE IF NOT EXISTS ideas (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new',
  organizer_note TEXT NOT NULL DEFAULT '', removed BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS idea_votes (idea_id INT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (idea_id, user_id))`);
await q(`CREATE TABLE IF NOT EXISTS bugs (id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new',
  organizer_note TEXT NOT NULL DEFAULT '', device TEXT NOT NULL DEFAULT '', errors TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE images ADD COLUMN IF NOT EXISTS bug_id INT REFERENCES bugs(id) ON DELETE CASCADE`);
await q(`CREATE TABLE IF NOT EXISTS notifications (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '{}', actor_id INT REFERENCES users(id) ON DELETE SET NULL, group_key TEXT, read BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, id DESC)`);
await q(`CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS notif_prefs TEXT NOT NULL DEFAULT ''`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS primary_hood TEXT`);
await q(`ALTER TABLE friendships ADD COLUMN IF NOT EXISTS introduction TEXT`);
await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS also_hoods TEXT NOT NULL DEFAULT '[]'`); // extra neighborhoods a dad follows besides his home one
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS reminded BOOLEAN NOT NULL DEFAULT FALSE`);
// plans can point at a town calendar event, and those may have no spot on the map
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS town_id TEXT`);
await q(`ALTER TABLE posts ALTER COLUMN x DROP NOT NULL`);
await q(`ALTER TABLE posts ALTER COLUMN y DROP NOT NULL`);
// Meetup lifecycle additions are additive so existing plans and memberships are preserved.
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS cancelled BOOLEAN NOT NULL DEFAULT FALSE`);
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT ''`);
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS series_id TEXT`);
await q(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS audience_hoods TEXT NOT NULL DEFAULT '[]'`);
await q(`CREATE TABLE IF NOT EXISTS post_recipients (post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (post_id,user_id))`);
// Existing attendees retain history. New and returning attendees see chat from their latest join.
await q(`ALTER TABLE rsvps ADD COLUMN IF NOT EXISTS chat_start TIMESTAMPTZ`);
await q(`ALTER TABLE rsvps ALTER COLUMN chat_start SET DEFAULT now()`);
await q(`ALTER TABLE post_recipients ADD COLUMN IF NOT EXISTS response TEXT NOT NULL DEFAULT 'pending'`);
await q(`CREATE TABLE IF NOT EXISTS arrival_points(
  post_id INT NOT NULL, user_id INT NOT NULL, point_enc TEXT NOT NULL, expires TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(post_id,user_id), FOREIGN KEY(post_id,user_id) REFERENCES rsvps(post_id,user_id) ON DELETE CASCADE)`);
await q(`DELETE FROM arrival_points WHERE expires<=now()`);
setInterval(()=>q('DELETE FROM arrival_points WHERE expires<=now()').catch(()=>{}),60000).unref();
await q(`CREATE TABLE IF NOT EXISTS post_comments (id SERIAL PRIMARY KEY, post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, removed BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE INDEX IF NOT EXISTS post_comments_post ON post_comments(post_id,id)`);
await q(`CREATE TABLE IF NOT EXISTS post_mutes (post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY(post_id,user_id))`);
await q(`CREATE TABLE IF NOT EXISTS saved_events (user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, events TEXT NOT NULL DEFAULT '[]')`);
await q(`ALTER TABLE threads ADD COLUMN IF NOT EXISTS post_id INT REFERENCES posts(id) ON DELETE CASCADE`);
await q(`ALTER TABLE threads ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);
await q(`ALTER TABLE replies ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);
await q(`ALTER TABLE reports ADD COLUMN IF NOT EXISTS post_comment_id INT REFERENCES post_comments(id) ON DELETE CASCADE`);

await q(`DELETE FROM notifications WHERE created_at < now() - interval '90 days'`);
// photos that were uploaded but never attached to anything are removed after a day
async function sweepImages() { for (const r of await q(`DELETE FROM images WHERE kind IN ('board', 'dm', 'bug') AND thread_id IS NULL AND message_id IS NULL AND bug_id IS NULL AND created_at < now() - interval '1 day' RETURNING id`)) await rmImg(r.id); }
await sweepImages(); setInterval(() => sweepImages().catch(() => {}), 3600e3).unref();
await q(`CREATE TABLE IF NOT EXISTS email_codes (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, attempts INT NOT NULL DEFAULT 0, invite TEXT)`);
await q(`CREATE TABLE IF NOT EXISTS invite_requests (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, hood TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', invite_code TEXT, handled_by INT REFERENCES users(id) ON DELETE SET NULL, handled_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
await q(`CREATE INDEX IF NOT EXISTS invite_requests_status ON invite_requests (status, created_at DESC)`);
// one-time migrations
const done = async k => (await q(`SELECT 1 FROM meta WHERE k = $1`, [k])).length > 0, mark = k => q(`INSERT INTO meta VALUES ($1, 'done') ON CONFLICT DO NOTHING`, [k]);
if (!await done('hash-sessions')) { // store only a hash of each sign-in token
  for (const s of await q(`SELECT token FROM sessions`)) await q(`UPDATE sessions SET token = $1 WHERE token = $2`, [sha(s.token), s.token]);
  await mark('hash-sessions');
}
if (!await done('households-encrypt')) { // move plaintext homes into encrypted households
  for (const u of await q(`SELECT * FROM users WHERE household_id IS NULL AND home_x IS NOT NULL`)) {
    const h = (await q(`INSERT INTO households (home_enc, hood, home_shared) VALUES ($1, $2, $3) RETURNING id`, [seal({ x: u.home_x, y: u.home_y, addr: u.home_addr }), u.hood, u.home_shared]))[0];
    await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [h.id, u.id]);
  }
  await q(`UPDATE users SET home_x = NULL, home_y = NULL, home_addr = NULL`);
  await mark('households-encrypt');
}
await q(`DELETE FROM sessions WHERE expires_at < now()`);
await q(`DELETE FROM email_codes WHERE expires_at < now()`);
if (!await done('no-home-sharing')) { await q(`UPDATE households SET home_shared = FALSE`); await q(`UPDATE posts SET removed = TRUE WHERE at_home`); await mark('no-home-sharing'); }
// people who were already set up before onboarding existed don't need to see it
if (!await done('onboarded-existing')) { await q(`UPDATE users SET onboarded = TRUE`); await mark('onboarded-existing'); }

// ---------- map geometry (same projection as the page) ----------
const MAP = JSON.parse(await readFile('data/map.json', 'utf8'));
const B = MAP.bbox, lat0 = (B.n + B.s) / 2, W = (B.e - B.w) * Math.cos(lat0 * Math.PI / 180) * 111320, H = (B.n - B.s) * 110540;
const X = lon => (lon - B.w) / (B.e - B.w) * W, Y = lat => (B.n - lat) / (B.n - B.s) * H;
const PLACES = new Map();
for (const p of MAP.pois) if (p.n && !PLACES.has(p.n)) PLACES.set(p.n, { label: p.n, x: X(p.p[0]), y: Y(p.p[1]) });
for (const a of MAP.areas) if (a.n && a.c === 'park' && !PLACES.has(a.n)) { const xs = a.g.map(p => X(p[0])), ys = a.g.map(p => Y(p[1])); PLACES.set(a.n, { label: a.n, x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }); }
// Named, sourced regional meeting points are allowed outside the local home/pin bounds.
const REGIONAL_DESTINATIONS = JSON.parse(await readFile('data/destinations-v2.json','utf8'));
for(const d of REGIONAL_DESTINATIONS.items) for(const p of d.points) PLACES.set(p.key,{label:p.label,x:X(p.lon),y:Y(p.lat)});
// house footprints (buildings with a street address) on a 50 m grid, so pins can't be dropped on someone's home
const HOUSES = new Map();
{ const bd = JSON.parse(await readFile('data/buildings.json', 'utf8'));
  for (const b of bd.b) { if (!b.a || b.g.length < 3) continue; const g = b.g.map(([lo, la]) => [X(lo), Y(la)]); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [px, py] of g) { x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py); }
    for (let cx = Math.floor(x0 / 50); cx <= Math.floor(x1 / 50); cx++) for (let cy = Math.floor(y0 / 50); cy <= Math.floor(y1 / 50); cy++) { const k = cx + ',' + cy; (HOUSES.get(k) || HOUSES.set(k, []).get(k)).push(g); } } }
function onAHouse(x, y, margin = 8) {
  const segD = (a, c) => { const dx = c[0] - a[0], dy = c[1] - a[1], t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy); };
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const g of HOUSES.get((Math.floor(x / 50) + i) + ',' + (Math.floor(y / 50) + j)) || []) {
    let inside = false; for (let a = 0, c = g.length - 1; a < g.length; c = a++) if ((g[a][1] > y) !== (g[c][1] > y) && x < (g[c][0] - g[a][0]) * (y - g[a][1]) / (g[c][1] - g[a][1]) + g[a][0]) inside = !inside;
    if (inside) return true; for (let a = 0; a < g.length; a++) if (segD(g[a], g[(a + 1) % g.length]) < margin) return true; }
  return false;
}
const native = await createNative(q, canSendNative);
if (nativeEnabled) setInterval(() => native.drain().catch(() => console.error('native delivery worker failed')), 2000).unref();
async function canSendNative(uid, n) {
  const r = (await q('SELECT x.*,coalesce(x.primary_hood,h.hood) AS home_hood FROM users x LEFT JOIN households h ON h.id=x.household_id WHERE x.id=$1 AND NOT x.banned AND (x.suspended_until IS NULL OR x.suspended_until<=now())',[uid]))[0];
  if (!r) return false;
  if (n.test) return true;
  if (n.actor && (n.actor === uid || (await blockedEither(n.actor)).has(uid))) return false;
  if (n.actor && !(await q('SELECT id FROM users WHERE id=$1 AND NOT banned',[n.actor])).length) return false;
  if (n.link?.post && !await canReceivePlan(n.link,uid,n.pref)) return false;
  if (n.link?.thread && !await visibleThread(+n.link.thread,uid)) return false;
  const prefs=prefsOf(r.notif_prefs), want=prefs[n.pref];
  if (!allowsPush(prefs,n.pref)) return false;
  if (typeof PREF_DEFAULTS[n.pref] !== 'string') return want === true;
  const lv=SCOPES.indexOf(want), friends=n.actor ? (await friendIds(n.actor)).includes(uid) : false;
  const hood=n.hood !== undefined ? n.hood : (await q('SELECT coalesce(x.primary_hood,h.hood) AS hood FROM users x LEFT JOIN households h ON h.id=x.household_id WHERE x.id=$1',[n.actor || 0]))[0]?.hood;
  return lv>=3 || (lv>=2 && !!hood && (r.home_hood===hood || arr(r.also_hoods).includes(hood))) || (lv>=1 && friends);
}
// ---------- notifications: in-app list + phone push ----------
// push keys: from env if set, otherwise generated once and kept in the database so subscriptions survive restarts
let VAPID_PUBLIC = process.env.VAPID_PUBLIC || '', VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
  const row = (await q(`SELECT v FROM meta WHERE k = 'vapid'`))[0];
  if (row) ({ publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE } = JSON.parse(row.v));
  else { const k = webpush.generateVAPIDKeys(); VAPID_PUBLIC = k.publicKey; VAPID_PRIVATE = k.privateKey; await q(`INSERT INTO meta VALUES ('vapid', $1) ON CONFLICT (k) DO NOTHING`, [JSON.stringify(k)]); }
}
webpush.setVapidDetails(DEV_LOGIN ? 'https://localhost' : process.env.APP_URL || 'https://web-production-80b85f15.up.railway.app', VAPID_PUBLIC, VAPID_PRIVATE);
// "who" settings: none < friends < hood (friends + my neighborhood) < anyone; the rest are on/off
const SCOPES = ['none', 'friends', 'hood', 'anyone'];
async function pushTo(uid, payload) {
  for (const sub of await q(`SELECT * FROM push_subs WHERE user_id = $1`, [uid])) {
    try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, JSON.stringify(payload), { TTL: 6 * 3600, urgency: 'normal' }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await q(`DELETE FROM push_subs WHERE endpoint = $1`, [sub.endpoint]); else console.error('push failed', e.statusCode || e.message); }
  }
}
// send one notification to several people; skips the actor, banned people, blocks either way, and anyone who turned this kind off
async function notify(uids, n) {
  uids = [...new Set(uids.map(Number))].filter(id => id && id !== n.actor); if (!uids.length) return;
  const blocked = n.actor ? await blockedEither(n.actor) : new Set();
  const rows = await q(`SELECT x.id, x.notif_prefs, x.also_hoods, coalesce(x.primary_hood,h.hood) AS hood FROM users x LEFT JOIN households h ON h.id = x.household_id WHERE x.id = ANY($1::int[]) AND NOT x.banned AND (x.suspended_until IS NULL OR x.suspended_until<=now())`, [uids.filter(id => !blocked.has(id))]);
  const link = JSON.stringify(n.link || {});
  // scoped kinds: is the recipient a friend of whoever caused it, or in the same neighborhood (the event's/post's, or the sender's)?
  const scoped = typeof PREF_DEFAULTS[n.pref] === 'string';
  const afr = scoped && n.actor ? new Set(await friendIds(n.actor)) : new Set();
  const where = n.hood !== undefined ? n.hood : (scoped && n.actor ? (await q(`SELECT coalesce(x.primary_hood,h.hood) AS hood FROM users x LEFT JOIN households h ON h.id = x.household_id WHERE x.id = $1`, [n.actor]))[0]?.hood || null : null);
  for (const r of rows) {
    if (n.link?.post && !await canReceivePlan(n.link,r.id,n.pref)) continue;
    if (n.link?.thread && !await visibleThread(+n.link.thread,r.id)) continue;
    const p = prefsOf(r.notif_prefs), want = p[n.pref];
    if (scoped) { const lv = SCOPES.indexOf(want), fr = afr.has(r.id), nb = !!(where && (r.hood === where || arr(r.also_hoods).includes(where)));
      if (!(lv >= 3 || (lv >= 2 && (fr || nb)) || (lv >= 1 && fr))) continue; }
    else if (!want) continue;
    if (n.pref !== 'dm') { // messages have their own inbox; everything else goes in the bell list
      const upd = n.group ? await q(`UPDATE notifications SET title = $1, body = $2, actor_id = $3, created_at = now() WHERE user_id = $4 AND group_key = $5 AND NOT read RETURNING id`, [n.title, n.body || '', n.actor || null, r.id, n.group]) : [];
      if (!upd.length) await q(`INSERT INTO notifications (user_id, kind, title, body, link, actor_id, group_key) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [r.id, n.pref, n.title, n.body || '', link, n.actor || null, n.group || null]);
    }
    const push=n.pref==='dm'?{...n,title:'New private message',body:'Open Messages to read it.'}
      :n.pref==='replies'?{...n,title:'New reply',body:'Open the post to read it.'}
      :n.pref==='updates'?{...n,body:'Open the plan for details.'}:n;
    if (nativeEnabled && allowsPush(p,n.pref)) await native.enqueue(r.id, push);
    if (allowsPush(p,n.pref)) pushTo(r.id, { title: push.title, body: (push.body || '').slice(0, 160), tag: n.group || undefined, url: '/#go=' + encodeURIComponent(link) }).catch(() => {});
  }
}
const fire = (uids, n) => { notify(uids, n).catch(e => console.error('notify failed', e.message)); };
// which neighborhood a map point is in (same grid the map draws)
const HOODGRID = await (async () => { try { const h = JSON.parse(await readFile('data/hoods.json', 'utf8')), g = new Uint8Array(h.cols * h.rows); let i = 0;
  for (const row of h.rle) for (let k = 0; k < row.length; k += 2) { g.fill(row[k], i, i + row[k + 1]); i += row[k + 1]; } return { ...h, g }; } catch { return null; } })();
const hoodAt = (x, y) => { const H = HOODGRID; if (!H) return null; const c = Math.floor((x - H.x0) / H.cell), r = Math.floor((y - H.y0) / H.cell); if (c < 0 || r < 0 || c >= H.cols || r >= H.rows) return null; const k = H.g[r * H.cols + c]; return k === 255 ? null : H.names[k] || null; };
const COMMUNITY_AREAS=[...new Set([...(HOODGRID?.names||[]),...JSON.parse(await readFile('data/region-municipalities-v2.json','utf8')).municipalities.map(m=>m.name)])];
const whenTxt = d => new Date(d).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
// reminders an hour before events people are going to
async function remindSoon() {
  for (const p of await q(`UPDATE posts SET reminded = TRUE WHERE NOT reminded AND NOT removed AND NOT cancelled AND kind = 'event' AND starts_at BETWEEN now() + interval '40 minutes' AND now() + interval '70 minutes' RETURNING id, title, place_label, town_id`)) {
    if (p.town_id && townEvents().some(e => e.id === p.town_id && e.cancelled)) continue;
    const going = await postFollowers(p.id);
    await notify(going, { pref: 'reminders', title: `In about an hour: ${p.title}`, body: 'Open for the meeting spot.', link: { post: p.id }, group: 'remind:' + p.id });
  }
}
setInterval(() => remindSoon().catch(e => console.error('reminders', e.message)), 5 * 60e3).unref();
// ---------- public data: township + library calendars, live bus and T times ----------
const UA = { 'User-Agent': 'LeboDads/1.0 (community map for Mt. Lebanon)' };
const NY = 'America/New_York';
const decodeEnt = t => String(t || '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
  .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const plain = (h, n = 280) => { const t = decodeEnt(String(h || '').replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : t; };
const titleCase = t => String(t || '').toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\b(Of|And|At|To|The)\b/g, w => w.toLowerCase()).replace(/^./, c => c.toUpperCase()).replace(/\bMt\b/g, 'Mt.').replace(/\bSt\b/g, 'St.');
// a local New York wall-clock time ("2026-12-05 12:00:00") as a real moment (DST-safe)
const nyOffsetMs = d => new Date(d.toLocaleString('en-US', { timeZone: NY })) - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }));
const nyToDate = str => { const [d, t = '00:00:00'] = String(str).split(' '), g = new Date(d + 'T' + t + 'Z');
  const first = new Date(g - nyOffsetMs(g)); return new Date(g - nyOffsetMs(first)); };
const nyParts = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: NY, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { ymd: p.year + p.month + p.day, iso: `${p.year}-${p.month}-${p.day}` }; };

// where calendar venues are on the map
const normAddr = a => String(a || '').toLowerCase().replace(/\./g, '').replace(/\bblvd\b/g, 'boulevard').replace(/\brd\b/g, 'road').replace(/\bave\b/g, 'avenue').replace(/\bst\b/g, 'street').replace(/\bdr\b/g, 'drive').replace(/,.*$/, '').replace(/\s+/g, ' ').trim();
const ADDR_PTS = [];
{ const bd = JSON.parse(await readFile('data/buildings.json', 'utf8'));
  for (const b of bd.b) if (b.a && b.g.length > 2) { const xs = b.g.map(p => X(p[0])), ys = b.g.map(p => Y(p[1])); ADDR_PTS.push({ k: normAddr(b.a), x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }); }
  for (const a of bd.a || []) ADDR_PTS.push({ k: normAddr(a.a), x: X(a.p[0]), y: Y(a.p[1]) }); }
const VENUE_ALIAS = { 'municipal building': '710 washington road', 'recreation center': 'Mt. Lebanon Recreation Center', 'mt lebanon public library': 'Mt. Lebanon Public Library', 'beverly road': 'Scoops On Beverly', 'washington road': 'Denis Theatre', 'uptown': 'Denis Theatre', 'ice center': 'Mt. Lebanon Ice Center', 'mt lebanon park': 'Mt. Lebanon Park' };
function locate(name, addr) {
  const tries = [name, addr].map(v => String(v || '').trim()).filter(Boolean);
  for (const t of tries) { const al = VENUE_ALIAS[normAddr(t)] || t;
    const p = PLACES.get(al) || PLACES.get('Mt. Lebanon ' + al); if (p) return { x: p.x, y: p.y };
    const k = normAddr(al); if (/^\d+ \w/.test(k)) { const hit = ADDR_PTS.find(a => a.k === k || a.k.startsWith(k + ' ')); if (hit) return { x: hit.x, y: hit.y }; } }
  return null;
}

const TOWN = { township: [], library: [], schools: [], region: [], ai: [], ok: { township: null, library: null, schools: null, region: null, ai: null }, sourceStatus: {}, at: 0 };
// Source titles explicitly mark cancellations; do not infer them from prose about cancellation policies.
const eventCancelled = e => e.cancelled === true || (/\bcancelled\b|\bcanceled\b/i.test(e.title || '') && !/\b(?:not|never)\s+cancel(?:l)?ed\b/i.test(e.title || ''));
// topic tags so the app can filter: kids, teens, outdoors, arts, learning, games, active, food, community
function themesOf(e, extra = '') {
  const t = (e.title + ' ' + extra).toLowerCase(), th = new Set();
  if (e.kids) th.add('kids'); if (e.teens) th.add('teens');
  if (/nature|garden|hike|\bwalk|\bpark\b|outdoor|trail|\bbird|\btree|sled|ice skat|pool|\b5k\b|\brun\b|race\b|fishing|camp\b/.test(t)) th.add('outdoors');
  if (/\barts?\b|craft|music|concert|\bband\b|orchestra|choral|choir|movie|film|theat|\bshow\b|talent|author|\bbooks?\b|poetry|writing|dance|\bsing|literature|fine arts|percussion/.test(t)) th.add('arts');
  if (/steam|\bstem\b|science|tech|coding|history|language|\bclass\b|workshop|lecture|career|lego|robot|literacy|learn|discussion|civic/.test(t)) th.add('learning');
  if (/gaming|\bgames?\b|d&d|dungeons|chess|trivia|puzzle|bingo|pokemon|minecraft/.test(t)) th.add('games');
  if (/yoga|fitness|wellness|\bhealth|sports?\b|swim|skat|tennis|pickleball|golf|basketball|soccer|football|hockey|wrestl|\brun\b|movement|tai chi|zumba/.test(t)) th.add('active');
  if (/food|cook|tasting|dinner|lunch|brunch|breakfast|market|bake|pancake|cocoa|coffee|cookie|pizza/.test(t)) th.add('food');
  if (/holiday|festival|parade|\bfair\b|market|brite|lights|santa|celebrat|community|fundrais|\bsale\b|shop(pe)?\b|small mall|halloween|egg hunt|fireworks|friends of the library|municipal events|tree lighting/.test(t)) th.add('community');
  return [...th];
}
// school district calendar: read the month grid on mtlsd.org (no feed); skip rehearsals, exams and board business
async function loadSchools() {
  const out = [], now = Date.now(), months = [0, 1].map(k => { const d = new Date(now); d.setDate(15); d.setMonth(d.getMonth() + k); return nyParts(d).iso.slice(0, 8) + '01'; });
  const where = name => locate(name) || locate((name || '').replace(/^Mt\. Lebanon /, '')) || locate((name || '') + ' School') || (() => {
    // map names are often longer ("Julia Ward Howe Elementary School"): match on the distinctive words
    const w = (name || '').toLowerCase().split(/\s+/).filter(x => !/^(mt\.?|lebanon|school|the)$/.test(x)); if (!w.length) return null;
    for (const [k, p] of PLACES) { const kl = k.toLowerCase(); if (/school/.test(kl) && !/library/.test(kl) && w.every(x => kl.includes(x))) return { x: p.x, y: p.y }; } return null; })();
  for (const m of months) {
    const r = await fetch(`https://www.mtlsd.org/fs/elements/25809?cal_date=${m}&is_draft=false&is_load_more=true`, { headers: UA, signal: AbortSignal.timeout(30e3) });
    if (!r.ok) throw new Error('schools ' + r.status);
    const h = (await r.text()).replace(/\s+/g, ' ');
    for (const box of h.split('<div class="fsCalendarDaybox').slice(1)) {
      const dm = /data-day="(\d+)" data-year="(\d+)" data-month="(\d+)"/.exec(box); if (!dm) continue;
      const ymd = `${dm[2]}-${String(+dm[3] + 1).padStart(2, '0')}-${String(dm[1]).padStart(2, '0')}`;
      for (const info of box.split('<div class="fsCalendarInfo">').slice(1)) {
        const title = decodeEnt((/fsCalendarEventTitle[^>]*title="([^"]*)"/.exec(info) || [])[1] || ''), occ = (/data-occur-id="(\d+)"/.exec(info) || [])[1];
        const school = decodeEnt((/fsElementEventColorIcon[^>]*title='([^']*)'/.exec(info) || [])[1] || 'Mt. Lebanon School District');
        if (!title || !occ) continue;
        if (/rehears|run-through|run through|keystone exam|\bsat\b|\bact\b|board |school board|pta council|superintendent|tentative|staff|inservice.*offices|testing|exam|deadline|daytimes/i.test(title) && !/schools closed|no school/i.test(title)) continue;
        const st = (/<time datetime="([^"]+)" class="fsStartTime"/.exec(info) || [])[1], en = (/<time datetime="([^"]+)" class="fsEndTime"/.exec(info) || [])[1];
        const start = st ? new Date(st) : nyToDate(ymd + ' 00:00:00'), end = en ? new Date(en) : st ? new Date(+start + 3600e3) : nyToDate(ymd + ' 23:59:00');
        if (end < now - 3600e3) continue;
        const noschool = /schools closed|no school|early dismissal|winter break|spring break|recess/i.test(title), loc = noschool ? null : where(school);
        const e = { id: 's' + occ, src: 'schools', title: title.replace(/ - Schools Closed, Offices\/Buildings Open$/, ' (no school)'), start: start.toISOString(), end: end.toISOString(), allDay: !st,
          place: school, addr: '', url: 'https://www.mtlsd.org/about/calendar', about: '', cat: noschool ? 'No school' : 'School', kids: true, teens: /\bHS\b|high school|MMS|JMS|middle/i.test(title + ' ' + school), noschool,
          x: loc?.x ?? null, y: loc?.y ?? null };
        e.themes = themesOf(e, 'school'); if (!out.some(o => o.id === e.id)) out.push(e);
      }
    }
  }
  return out;
}
const KID_AGES = ['Young Children', 'Children', 'School-Age', 'Families', 'All Ages'];
async function loadTownship() {
  const now = Date.now(), from = nyParts(now - 86400e3).iso, to = nyParts(now + 60 * 86400e3).iso;
  const r = await fetch(`https://mtlebanon.org/wp-json/tribe/events/v1/events?per_page=100&start_date=${from}&end_date=${to}`, { headers: UA, signal: AbortSignal.timeout(30e3) });
  if (!r.ok) throw new Error('township ' + r.status); const j = await r.json(), out = [];
  for (const e of j.events || []) {
    const cats = (e.categories || []).map(c => decodeEnt(c.name)), title = decodeEnt(e.title);
    if (cats.length && cats.every(c => /board|commission|meeting|hearing/i.test(c))) continue; // township business meetings
    const v = e.venue && !Array.isArray(e.venue) ? e.venue : {}, loc = locate(decodeEnt(v.venue), decodeEnt(v.address));
    const utc = t => t ? new Date(String(t).replace(' ', 'T') + 'Z').toISOString() : null;
    out.push({ id: 't' + e.id, src: 'township', title, start: utc(e.utc_start_date), end: utc(e.utc_end_date) || utc(e.utc_start_date), allDay: !!e.all_day,
      place: decodeEnt(v.venue || ''), addr: decodeEnt(v.address || ''), url: e.url, about: plain(e.description), cat: cats.find(c => !/municipal events/i.test(c)) || 'Township',
      kids: !/senior|older adult/i.test(title) && (cats.some(c => /family|kids|youth/i.test(c)) || /kid|family|santa|holiday|parade|festival|market|brite|lights|egg hunt|halloween/i.test(title)), teens: false, x: loc?.x ?? null, y: loc?.y ?? null });
    out[out.length - 1].themes = themesOf(out[out.length - 1], cats.join(' '));
  }
  return out;
}
async function loadLibrary() {
  const r = await fetch('https://mtlebanon.librarycalendar.com/events/feed/json', { headers: UA, signal: AbortSignal.timeout(60e3) });
  if (!r.ok) throw new Error('library ' + r.status); const all = await r.json(), out = [], now = Date.now(), until = now + 60 * 86400e3;
  const lib = PLACES.get('Mt. Lebanon Public Library');
  for (const e of all) {
    if (e.public === false || e.published === false) continue;
    const ages = Object.values(e.age_group || {}), types = Object.values(e.program_type || {}), title = decodeEnt(e.title);
    if (ages.length && ages.every(a => /staff|volunteer/i.test(a))) continue;
    if (types.some(t => /^(meeting|staff)$/i.test(t)) || /^staff use|^closed|room reserv/i.test(title)) continue;
    const start = nyToDate(e.start_date), end = nyToDate(e.end_date || e.start_date);
    if (end < now - 3600e3 || start > until) continue;
    const off = e.offsite_address ? String(e.offsite_address).split('\n').map(x => x.trim()).filter(Boolean) : null;
    const loc = off ? locate(off[0], off.find(x => /^\d+ /.test(x))) : lib;
    out.push({ id: 'l' + e.id, src: 'library', title, start: start.toISOString(), end: end.toISOString(), allDay: /00:00:00$/.test(e.start_date) && /00:00:00$/.test(e.end_date || ''),
      place: off ? off[0] : ['Mt. Lebanon Public Library', ...Object.values(e.room || {})].join(' · '), addr: off ? off.slice(1, 3).join(', ') : '16 Castle Shannon Blvd.', url: e.url, about: plain(e.description),
      cat: types[0] || 'Library', kids: ages.some(a => KID_AGES.includes(a)) || types.includes('Storytime'), teens: ages.includes('Teens'), reg: !!e.registration_enabled,
      ageGroups: ages, registrationUrl: e.registration_enabled ? e.url : null,
      registrationStartsAt: e.registration_start ? nyToDate(e.registration_start).toISOString() : null,
      registrationEndsAt: e.registration_end ? nyToDate(e.registration_end).toISOString() : null,
      x: loc?.x ?? null, y: loc?.y ?? null });
    out[out.length - 1].themes = themesOf(out[out.length - 1], [...types, ...ages].join(' '));
  }
  return out;
}
// Macaroni KID South Hills: a family events calendar for the area; its page carries the event list as data
const MK_THEMES = { 'Kids & Family': 'kids', 'Parks & Rec': 'outdoors', Outdoors: 'outdoors', Arts: 'arts', 'Music & Entertainment': 'arts', Film: 'arts', 'Classes/Workshops': 'learning', 'Science & Tech': 'learning',
  'History & Museums': 'learning', 'Seasonal & Holiday': 'community', 'Festivals/Fairs': 'community', Markets: 'community', Causes: 'community', 'Food & Drink': 'food', 'Health & Fitness': 'active', 'Sports, Youth': 'active', Hobbies: 'games' };
// only Mt. Lebanon itself; the South Hills calendar reaches much farther
const NEAR_ZIP = /\b15228\b/;
const NEAR_TOWN = /\b(mt\.? lebanon|mount lebanon|lebo)\b/i;
const FAR = /\b\d{5}\b|,\s*PA\b/;
const isNear = (place, org, mapped) => NEAR_ZIP.test(place) || NEAR_TOWN.test(place) || /\bmt\.? lebanon\b/i.test(org) || (mapped && !FAR.test(place));
async function loadRegion() {
  const r = await fetch('https://southhills.macaronikid.com/events', { headers: UA, signal: AbortSignal.timeout(40e3) });
  if (!r.ok) throw new Error('macaroni kid ' + r.status);
  const m = /<script type="application\/json" id="mk-list-data">([\s\S]*?)<\/script>/.exec(await r.text()); if (!m) throw new Error('macaroni kid: event data not found on the page');
  const now = Date.now(), until = now + 60 * 86400e3, out = [];
  const utc = s => s ? new Date(s.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')) : null;
  for (const e of JSON.parse(m[1]).events || []) {
    const title = decodeEnt(e.title || '').trim(), place = decodeEnt(e.place || ''), org = decodeEnt(e.org || '');
    if (!title || /find more family fun|\bclosed\b|closure|cancel+ed/i.test(title)) continue;
    if (/mt\.? lebanon public library/i.test(org) || /16 castle shannon/i.test(place)) continue; // already in the library feed
    const start = utc(e.utcFrom), end = utc(e.utcTo) || start; if (!start || isNaN(start)) continue;
    if (end - start > 14 * 86400e3 || end < now - 3600e3 || start > until) continue; // skip season-long series
    const town = ((/,\s*([A-Za-z .'-]+),\s*PA\b/.exec(place) || [])[1] || (/^([A-Za-z .'-]+),\s*PA\b/.exec(place) || [])[1] || '').trim();
    const loc = locate(place.split(',')[0], place.split(',')[0]);
    if (!isNear(place, org, loc?.x != null)) continue;
    const cats = (e.cats || []).map(String), themes = [...new Set(cats.map(c => MK_THEMES[c]).filter(Boolean))];
    out.push({ id: 'm' + e.id, src: 'region', title, start: start.toISOString(), end: end.toISOString(), allDay: !!e.allDay,
      place: [org, town || place].filter(Boolean).join(' · '), addr: place, url: 'https://southhills.macaronikid.com/events?yodelEventId=' + encodeURIComponent(e.id),
      about: plain(e.desc || ''), cat: cats.find(c => c !== 'Kids & Family') || 'Family', kids: cats.includes('Kids & Family'), teens: /teen/i.test(title), themes,
      x: loc?.x ?? null, y: loc?.y ?? null });
  }
  return out;
}

// pages without a feed, read by AI when it's turned on (the page text is only re-read when it changes)
const AI_PAGES = () => {
  const mon = k => { const d = new Date(); d.setDate(15); d.setMonth(d.getMonth() + k); return [d.toLocaleString('en-US', { month: 'long', timeZone: NY }).toLowerCase(), d.toLocaleString('en-US', { year: 'numeric', timeZone: NY })]; };
  return [
    ...[0, 1].map(k => { const [mn, yr] = mon(k); return { src: 'lebomag', name: 'Mt. Lebanon Magazine events calendar', url: `https://lebomag.com/events-calendar-${mn}-${yr}/` }; }),
    { src: 'township', name: 'Mt. Lebanon ice rink public skating schedule', url: 'https://mtlebanon.org/parks-and-recreation/programs-classes/weekend-sessions/' },
  ];
};
const pageText = html => decodeEnt(String(html).replace(/<(script|style|nav|header|footer|form|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, '\n').replace(/<[^>]+>/g, ' '))
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
await q(`CREATE TABLE IF NOT EXISTS ai_cache (k TEXT PRIMARY KEY, v TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now())`);
const aiGet = async k => { const r = (await q(`SELECT v FROM ai_cache WHERE k = $1`, [k]))[0]; return r ? JSON.parse(r.v) : null; };
const aiSet = (k, v) => q(`INSERT INTO ai_cache (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = $2, at = now()`, [k, JSON.stringify(v)]);
async function loadAiPages() {
  if (!aiEnabled()) return [];
  const out = [], today = nyParts(Date.now()).iso;
  for (const pg of AI_PAGES()) {
    try {
      const r = await fetch(pg.url, { headers: UA, signal: AbortSignal.timeout(30e3) }); if (!r.ok) continue; // next month's magazine page may not exist yet
      const text = pageText(await r.text()), key = 'page:' + sha(pg.url + '|' + today.slice(0, 7) + '|' + text);
      let evs = await aiGet(key);
      if (!evs) { evs = await extractEvents({ text, sourceName: pg.name, pageUrl: pg.url, today }); await aiSet(key, evs); console.log('AI read', pg.url, '->', evs.length, 'events'); }
      for (const e of evs) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) continue;
        const start = nyToDate(e.date + ' ' + (e.start_time || '00:00') + ':00'), end = e.end_time ? nyToDate((e.end_date || e.date) + ' ' + e.end_time + ':00') : e.end_date && e.end_date !== e.date ? nyToDate(e.end_date + ' 23:59:00') : new Date(+start + (e.start_time ? 2 * 3600e3 : 86399e3));
        const loc = locate(e.place, e.address);
        out.push({ id: 'a' + sha(pg.url + e.title + e.date + e.start_time).slice(0, 16), src: pg.src, title: e.title, start: start.toISOString(), end: end.toISOString(), allDay: !e.start_time,
          place: e.place, addr: e.address, url: e.url || pg.url, about: e.description, cat: pg.src === 'lebomag' ? 'Lebo Magazine' : 'Recreation', kids: false, teens: false, themes: themesOf({ title: e.title }, e.description),
          x: loc?.x ?? null, y: loc?.y ?? null });
      }
    } catch (e) { console.error('AI page', pg.url, e.message); }
  }
  return out;
}
// AI labels for every event (topics, kid-friendly, ages, a one-line summary), cached per event so each is labeled once
const AI_TAGS = new Map();
async function tagAll(events) {
  if (!aiEnabled()) return;
  const todo = [];
  for (const e of events) { const k = 'tag:' + e.id + ':' + sha(e.title + '|' + (e.about || '')).slice(0, 12); const c = AI_TAGS.get(e.id)?.k === k ? AI_TAGS.get(e.id) : await aiGet(k);
    if (c) AI_TAGS.set(e.id, { ...c, k }); else todo.push({ e, k }); }
  for (let i = 0; i < todo.length; i += 40) {
    const batch = todo.slice(i, i + 40);
    try { const tags = await tagEvents(batch.map(b => b.e));
      for (const t of tags) { const b = batch.find(x => x.e.id === t.id); if (!b) continue; const v = { themes: t.themes.filter(x => THEMES.includes(x)), kids: !!t.kids, teens: !!t.teens, ages: t.ages || '', summary: t.summary || '' };
        await aiSet(b.k, v); AI_TAGS.set(b.e.id, { ...v, k: b.k }); } }
    catch (e) { console.error('AI tagging', e.message); break; }
  }
  if (todo.length) console.log('AI labeled', todo.length, 'new events');
}
const withAi = e => { const t = AI_TAGS.get(e.id); if (!t) return e;
  return { ...e, themes: [...new Set([...t.themes, ...(t.kids ? ['kids'] : []), ...(t.teens ? ['teens'] : [])])], kids: t.kids, teens: t.teens || e.teens, ages: t.ages, about: e.about || t.summary, summary: t.summary }; };
async function refreshTown() {
  for (const [k, fn] of [['township', loadTownship], ['library', loadLibrary], ['schools', loadSchools], ['region', loadRegion], ['ai', loadAiPages]]) {
    const status = TOWN.sourceStatus[k] ||= { lastAttemptAt: null, lastSuccessAt: null, count: 0 };
    status.lastAttemptAt = new Date().toISOString();
    // AI-only sources are not available when extraction is disabled.
    if (k === 'ai' && !aiEnabled()) { TOWN.ok[k] = null; continue; }
    try { TOWN[k] = await fn(); TOWN.ok[k] = true; status.lastSuccessAt = new Date().toISOString(); status.count = TOWN[k].length; }
    catch (e) { TOWN.ok[k] = false; console.error('calendar', k, e.message); } }
  TOWN.at = Date.now();
  await tagAll(townEvents()).catch(e => console.error('AI tagging', e.message));
}
// every source together, without the same event twice (first source wins), with AI labels when there are some
function townEvents() {
  const now = Date.now(), until = now + 45 * 86400e3, seen = new Set(), out = [];
  for (const e of [...TOWN.township, ...TOWN.schools, ...TOWN.library, ...TOWN.region, ...TOWN.ai]) {
    if (new Date(e.end) < now - 30 * 60e3 || new Date(e.start) > until) continue;
    const k = e.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40) + '|' + nyParts(new Date(e.start)).iso; if (seen.has(k)) continue; seen.add(k); out.push({ ...e, cancelled: eventCancelled(e) });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}
// Local testing only: sample calendar events so the event screens can be exercised offline.
if (DEV_LOGIN && process.env.TOWN_FIXTURE === '1') {
  const at = (days, h) => { const d = new Date(Date.now() + days * 86400e3); d.setUTCHours(h, 0, 0, 0); return d.toISOString(); }, loc = locate('Mt. Lebanon Municipal Building', '710 Washington Rd');
  TOWN.township = [
    { id: 'tfix1', src: 'township', title: 'Beverly Brite Night', start: at(3, 23), end: at(4, 2), allDay: false, place: 'Beverly Road Business District', addr: 'Beverly Rd', url: 'https://mtlebanon.org/', about: 'Holiday lights, carolers and treats along Beverly Road.', cat: 'Township', kids: true, teens: false, x: loc?.x ?? null, y: loc?.y ?? null, themes: ['kids'] },
    { id: 'tfix2', src: 'township', title: 'Winter Story Walk', start: at(6, 15), end: at(6, 17), allDay: false, place: 'Mt. Lebanon Park', addr: '', url: '', about: 'A self-guided story walk.', cat: 'Township', kids: true, teens: false, x: null, y: null, themes: ['kids'] },
  ];
}
if (process.env.BACKGROUND_JOBS !== '0') {
  setTimeout(() => refreshTown().catch(() => {}), 2000);
  setInterval(() => refreshTown().catch(() => {}), 3 * 3600e3).unref();
}

// transit: stop names, routes and the schedule come from PRT's daily file; live predictions from their public feed
const GTFS_URL = 'https://rideprt.org/developerresources/gtfs.zip', RT_URLS = ['https://truetime.rideprt.org/gtfsrt-bus/trips', 'https://truetime.rideprt.org/gtfsrt-train/trips'];
const TR = { stops: [], byId: new Map(), routes: new Map(), trips: new Map(), sched: new Map(), cal: [], dates: [], at: 0, rt: { at: 0, byStop: new Map(), ok: false } };
const csvLine = l => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i];
  if (q) { if (c === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
async function loadGtfs() {
  const r = await fetch(GTFS_URL, { headers: UA, signal: AbortSignal.timeout(180e3) }); if (!r.ok) throw new Error('gtfs ' + r.status);
  const buf = new Uint8Array(await r.arrayBuffer()), want = ['stops.txt', 'routes.txt', 'trips.txt', 'calendar.txt', 'calendar_dates.txt'];
  const small = unzipSync(buf, { filter: f => want.includes(f.name) });
  const tab = n => { const lines = strFromU8(small[n] || new Uint8Array()).replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean); if (!lines.length) return []; const h = csvLine(lines[0]).map(x => x.trim());
    return lines.slice(1).map(l => { const c = csvLine(l); return Object.fromEntries(h.map((k, i) => [k, (c[i] || '').trim()])); }); };
  const pad = .004, stops = tab('stops.txt').filter(x => +x.stop_lat >= B.s - pad && +x.stop_lat <= B.n + pad && +x.stop_lon >= B.w - pad && +x.stop_lon <= B.e + pad)
    .map(x => ({ id: x.stop_id, name: titleCase(x.stop_name), x: X(+x.stop_lon), y: Y(+x.stop_lat) }));
  const ids = new Set(stops.map(x => x.id)), sched = new Map();
  let hdr = null, rest = '', iT, iD, iS;
  const take = line => { if (!line) return; const c = line.split(','); if (!hdr) { hdr = c.map(x => x.trim().replace(/^\uFEFF/, '')); iT = hdr.indexOf('trip_id'); iD = hdr.indexOf('departure_time'); iS = hdr.indexOf('stop_id'); return; }
    const sid = c[iS]; if (!ids.has(sid)) return; const [h, m, sec] = c[iD].split(':').map(Number); (sched.get(sid) || sched.set(sid, []).get(sid)).push([c[iT], h * 3600 + m * 60 + (sec || 0)]); };
  const uz = new Unzip(); uz.register(UnzipInflate);
  uz.onfile = fl => { if (fl.name !== 'stop_times.txt') return; fl.ondata = (err, d, final) => { if (err) throw err; const ls = (rest + strFromU8(d)).split('\n'); rest = ls.pop(); for (const l of ls) take(l.replace(/\r$/, '')); if (final) take(rest.replace(/\r$/, '')); }; fl.start(); };
  uz.push(buf, true);
  Object.assign(TR, { stops, byId: new Map(stops.map(x => [x.id, x])), sched, cal: tab('calendar.txt'), dates: tab('calendar_dates.txt'), at: Date.now(),
    routes: new Map(tab('routes.txt').map(x => [x.route_id, { ref: x.route_short_name || x.route_id, name: titleCase(x.route_long_name), color: x.route_color ? '#' + x.route_color : null, rail: ['0', '1', '2'].includes(x.route_type) }])),
    trips: new Map(tab('trips.txt').map(x => [x.trip_id, { route: x.route_id, sign: x.trip_headsign, svc: x.service_id }])) });
  console.log('transit schedule loaded:', stops.length, 'stops near Mt. Lebanon,', [...sched.values()].reduce((n, a) => n + a.length, 0), 'stop times');
}
const loadGtfsSoon = (ms) => setTimeout(() => loadGtfs().then(() => setTimeout(() => loadGtfsSoon(0), 24 * 3600e3).unref()).catch(e => { console.error('transit schedule', e.message); loadGtfsSoon(30 * 60e3); }), ms).unref();
if (process.env.BACKGROUND_JOBS !== '0') loadGtfsSoon(4000);
let rtLoading = null;
function refreshRt() {
  if (Date.now() - TR.rt.at < 25e3) return Promise.resolve(); if (rtLoading) return rtLoading;
  rtLoading = (async () => { const byStop = new Map(); let ok = false;
    await Promise.all(RT_URLS.map(async u => { try { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(12e3) }); if (!r.ok) return;
      const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(await r.arrayBuffer())); ok = true;
      for (const e of feed.entity) { const tu = e.tripUpdate; if (!tu || !tu.trip) continue; if (tu.trip.scheduleRelationship === 3) continue; // canceled
        for (const st of tu.stopTimeUpdate || []) { if (!TR.byId.has(st.stopId)) continue; const t = Number(String((st.departure && st.departure.time) || (st.arrival && st.arrival.time) || 0)); if (!t) continue;
          (byStop.get(st.stopId) || byStop.set(st.stopId, []).get(st.stopId)).push({ trip: tu.trip.tripId, route: tu.trip.routeId, t: t * 1000 }); } } } catch (e) { console.error('live transit', e.message); } }));
    TR.rt = { at: Date.now(), byStop, ok }; })().finally(() => { rtLoading = null; });
  return rtLoading;
}
function activeServices(ymd) {
  const d = new Date(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}T12:00:00Z`), dow = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][d.getUTCDay()];
  const on = new Set(TR.cal.filter(c => c[dow] === '1' && c.start_date <= ymd && c.end_date >= ymd).map(c => c.service_id));
  for (const x of TR.dates) if (x.date === ymd) { if (x.exception_type === '1') on.add(x.service_id); else on.delete(x.service_id); } return on;
}
const signOf = t => { const m = /^(INBOUND|OUTBOUND)\s*-\s*(.+)$/i.exec(t || ''); return m ? `${titleCase(m[1])} to ${titleCase(m[2])}` : titleCase(t); };
function arrivalsNear(x, y, r) {
  const near = TR.stops.map(st => ({ st, d: Math.hypot(st.x - x, st.y - y) })).filter(o => o.d <= r).sort((a, b) => a.d - b.d).slice(0, 6);
  const now = Date.now(), horizon = now + 90 * 60e3, out = [], seen = new Set();
  for (const { st } of near) for (const a of TR.rt.byStop.get(st.id) || []) if (a.t >= now - 30e3 && a.t <= horizon) { seen.add(a.trip + '|' + st.id); out.push({ ...a, stop: st, live: true }); }
  // scheduled times fill in buses that aren't reporting yet (and late at night); yesterday's service covers after-midnight trips
  for (const back of [0, 1]) { const day = nyParts(now - back * 86400e3), base = nyToDate(day.iso + ' 00:00:00').getTime(), svc = activeServices(day.ymd);
    for (const { st } of near) for (const [trip, secs] of TR.sched.get(st.id) || []) { const t = base + secs * 1000; if (t < now - 60e3 || t > horizon || seen.has(trip + '|' + st.id)) continue;
      const tr = TR.trips.get(trip); if (!tr || !svc.has(tr.svc)) continue; seen.add(trip + '|' + st.id); out.push({ trip, route: tr.route, t, stop: st, live: false }); } }
  // live trains use different trip ids than the schedule: match each to the scheduled run it replaces (same line and stop, within 4 minutes)
  for (const lv of out.filter(o => o.live && !TR.trips.has(o.trip))) { const i = out.findIndex(o => !o.live && o.stop === lv.stop && TR.trips.get(o.trip)?.route === lv.route && Math.abs(o.t - lv.t) < 4 * 60e3);
    if (i >= 0) { lv.sign = TR.trips.get(out[i].trip).sign; out.splice(i, 1); } }
  out.sort((a, b) => a.t - b.t);
  // one line per vehicle: a bus passing several nearby stops shows once, at the closest stop
  const rank = new Map(near.map((o, i) => [o.st.id, i])), best = new Map();
  for (const o of out) { const k = o.trip; const cur = best.get(k); if (!cur || rank.get(o.stop.id) < rank.get(cur.stop.id)) best.set(k, o); }
  const uniq = out.filter(o => best.get(o.trip) === o);
  return { stops: [...new Set(near.map(o => o.st.name))], arrivals: uniq.slice(0, 12).map(a => { const tr = TR.trips.get(a.trip), ro = TR.routes.get(a.route || tr?.route) || {};
    return { route: ro.ref || a.route, rail: !!ro.rail, color: ro.color, to: signOf(tr?.sign || a.sign), at: new Date(a.t).toISOString(), mins: Math.max(0, Math.round((a.t - now) / 60e3)), live: a.live, stop: a.stop.name }; }) };
}

const inMap = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x <= W && y <= H;

// ---------- Google sign-in (ID token verification) ----------
let certs = { keys: [], until: 0 };
async function googleKeys() {
  if (Date.now() < certs.until) return certs.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs'); const j = await r.json();
  const age = +(/max-age=(\d+)/.exec(r.headers.get('cache-control') || '') || [0, 3600])[1];
  certs = { keys: j.keys, until: Date.now() + age * 1000 }; return j.keys;
}
const b64u = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
async function verifyGoogle(token) {
  const [h, p, s] = String(token).split('.'); if (!s) throw new Error('bad token');
  const header = JSON.parse(b64u(h)), payload = JSON.parse(b64u(p));
  const jwk = (await googleKeys()).find(k => k.kid === header.kid); if (!jwk || header.alg !== 'RS256') throw new Error('unknown key');
  if (!cryptoVerify('RSA-SHA256', Buffer.from(h + '.' + p), createPublicKey({ key: jwk, format: 'jwk' }), b64u(s))) throw new Error('bad signature');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) || payload.aud !== GOOGLE_CLIENT_ID || payload.exp * 1000 < Date.now() || !payload.email_verified) throw new Error('token not valid for this app');
  return payload;
}

// ---------- helpers ----------
const TYPES = { '.json': 'application/json', '.png': 'image/png', '.html': 'text/html; charset=utf-8' };
const gzCache = new Map();
// places (shops, restaurants, services) from Overture Maps: the server checks for a new monthly release each day and rebuilds the list itself
const PLACES_LIVE = join(UPLOAD_DIR, 'places-live.json');
const placesFile = async () => { try { return await readFile(PLACES_LIVE); } catch { return readFile('data/places.json'); } };
async function refreshPlaces() {
  const live = await readFile(PLACES_LIVE).then(() => true, () => false), cur = JSON.parse(await placesFile()), rel = await latestRelease();
  if (live && cur.release === rel) return; // first run on a server always builds its own copy, so the monthly job is proven working
  const t0 = Date.now(), out = buildPlaces(await pullOverture(rel, B, join(UPLOAD_DIR, '.duckdb')));
  if (out.length < 0.6 * (cur.places || []).length) throw new Error(`only ${out.length} places in ${rel}, keeping the current list`);
  await writeFile(PLACES_LIVE, JSON.stringify({ source: 'Overture Maps Foundation places release ' + rel, release: rel, at: new Date().toISOString(), places: out }));
  gzCache.delete('data/places.json'); gzCache.delete('data\\places.json');
  console.log('places refreshed from Overture', rel + ':', out.length, 'places in', Math.round((Date.now() - t0) / 1000) + 's');
}
if (process.env.BACKGROUND_JOBS !== '0') {
  setTimeout(() => refreshPlaces().catch(e => console.error('places refresh', e.message)), 90e3).unref();
  setInterval(() => refreshPlaces().catch(e => console.error('places refresh', e.message)), 24 * 3600e3).unref();
}
// township park pages: each park's amenities and location, re-read daily
const PARKS_FILE = join(UPLOAD_DIR, 'parks-live.json');
let PARKS = { parks: {}, at: null };
readFile(PARKS_FILE, 'utf8').then(t => { PARKS = JSON.parse(t); }, () => {});
const parkText = h => decodeEnt(String(h).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
async function refreshParks() {
  const get = async u => { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(30e3) }); if (!r.ok) throw new Error(u + ' ' + r.status); return r.text(); };
  const idx = await get('https://mtlebanon.org/parks-and-recreation/parks/');
  const urls = [...new Set([...idx.matchAll(/href="(https:\/\/mtlebanon\.org\/parks-recreation\/parks\/[a-z0-9-]+\/)"/g)].map(m => m[1]))];
  const parks = {};
  for (const u of urls) {
    try {
      const h = await get(u), end = h.indexOf('Explore Section'), top = h.lastIndexOf('<h1', end);
      if (end < 0 || top < 0) continue;
      const name = parkText((/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(h.slice(top, end)) || [])[1] || '');
      // content starts at the first heading, or right after the breadcrumb trail on pages without one
      let s = h.indexOf('<h3', top); if (s < 0 || s > end) { const c = h.indexOf('current-item', top); s = c > 0 ? h.indexOf('</ul>', c) : -1; }
      if (!/park/i.test(name) || s < 0 || s > end) continue;
      const body = h.slice(s, end).replace(/<script[\s\S]*?<\/script>/g, '');
      const loc = parkText((/Location:\s*<\/strong>([^<]*)/i.exec(body) || [])[1] || '');
      const items = [...body.matchAll(/<li[^>]*>([\s\S]*?)(?=<li|<\/li>|<\/ul>)/g)]
        .map(m => { let t = parkText(m[1]).split(/\s[–—-]\s/)[0].replace(/\s*\(see more[^)]*\)/i, '').replace(/[.;:,]$/, ''); if (t.length > 110) t = t.slice(0, 110).replace(/\s+\S*$/, '') + '…'; return t; })
        .filter(t => t.length > 2 && !/^(read about|trails? map|click|see |for information)/i.test(t));
      parks[name] = { url: u, loc, items: [...new Set(items)] };
    } catch (err) { console.error('park page', u, err.message); }
  }
  if (Object.keys(parks).length < 8) throw new Error('only ' + Object.keys(parks).length + ' park pages read, keeping the last copy');
  PARKS = { parks, at: new Date().toISOString() }; await writeFile(PARKS_FILE, JSON.stringify(PARKS));
  console.log('parks refreshed:', Object.keys(parks).length, 'township park pages');
}
if (process.env.BACKGROUND_JOBS !== '0') {
  setTimeout(() => refreshParks().catch(e => console.error('parks refresh', e.message)), 40e3).unref();
  setInterval(() => refreshParks().catch(e => console.error('parks refresh', e.message)), 24 * 3600e3).unref();
}
// playground checklist: what dads have seen at each playground (one answer per dad per item)
const PLAY_ITEMS = ['swings', 'baby_swings', 'slides', 'climbing', 'toddler', 'fenced', 'shade', 'benches', 'restroom', 'water', 'splash', 'accessible'];
await q(`CREATE TABLE IF NOT EXISTS play_facts (spot TEXT NOT NULL, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, item TEXT NOT NULL, has BOOLEAN NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (spot, user_id, item))`);
async function playFacts(uid) {
  const facts = {}, mine = {};
  for (const r of await q(`SELECT spot, item, count(*) FILTER (WHERE has)::int AS yes, count(*) FILTER (WHERE NOT has)::int AS no FROM play_facts f JOIN users x ON x.id = f.user_id AND NOT x.banned GROUP BY spot, item`))
    (facts[r.spot] ||= {})[r.item] = [r.yes, r.no];
  if (uid) for (const r of await q(`SELECT spot, item, has FROM play_facts WHERE user_id = $1`, [uid])) (mine[r.spot] ||= {})[r.item] = r.has;
  return { items: PLAY_ITEMS, facts, mine };
}
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' }); res.end(JSON.stringify(obj)); };
const fail = (res, code, msg) => send(res, code, { error: msg });
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const secure = req => (req.headers['x-forwarded-proto'] || '').includes('https');
const setSession = (req, res, token, maxAge) => res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure(req) ? '; Secure' : ''}`);
async function body(req) {
  const chunks = []; let total = 0;
  for await (const ch of req) { const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(ch); total += buf.length; if (total > 100000) throw Object.assign(new Error('Request payload too large.'), { code: 413 }); chunks.push(buf); }
  if (!total) return {};
  let parsed; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON body.'), { code: 400 }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Object.assign(new Error('Invalid request body.'), { code: 400 });
  return parsed;
}
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f​-‏‪-‮]/g, ' ').trim().slice(0, max);
const pair = (u, v) => u < v ? [u, v] : [v, u];
async function currentUser(req) {
  const mobile = nativeRequest(req), t = mobile ? bearer(req) : cookies(req).sid; if (!t) return null;
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > now() AND NOT u.banned AND (u.suspended_until IS NULL OR u.suspended_until<=now()) AND s.kind=$2`, [sha(t), mobile ? 'native' : 'web']);
  return r[0] || null;
}
const household = async id => id ? (await q(`SELECT * FROM households WHERE id = $1`, [id]))[0] || null : null;
async function meOut(u) {
  const inviter=u.invited_by?(await q(`SELECT x.id,x.display_name AS name,x.avatar FROM users x WHERE x.id=$1 AND NOT x.banned
    AND NOT EXISTS(SELECT 1 FROM blocks WHERE (blocker=$1 AND blocked=$2) OR (blocker=$2 AND blocked=$1))
    AND EXISTS(SELECT 1 FROM friendships WHERE a=least($1::int,$2::int) AND b=greatest($1::int,$2::int) AND status='accepted')`,[u.invited_by,u.id]))[0]||null:null;
  const progress=(await q(`SELECT EXISTS(SELECT 1 FROM messages m JOIN convos c ON c.id=m.convo_id WHERE m.sender=$1 AND (c.a=$2 OR c.b=$2)) AS hello,
    EXISTS(SELECT 1 FROM rsvps r JOIN posts p ON p.id=r.post_id WHERE r.user_id=$1 AND p.user_id<>$1 AND NOT p.removed AND NOT p.cancelled) AS joined,
    EXISTS(SELECT 1 FROM users WHERE invited_by=$1 AND NOT banned) AS invited`,[u.id,inviter?.id||0]))[0];

  const h = await household(u.household_id), home = h && unseal(h.home_enc);
  const members = h ? (await q(`SELECT id, display_name FROM users WHERE household_id = $1 AND NOT banned ORDER BY id`, [h.id])).map(m => ({ id: m.id, name: m.display_name, you: m.id === u.id })) : [];
  return { inviter, checklist:{...progress,dismissed:!!u.checklist_dismissed}, id: u.id, name: u.display_name, avatar: u.avatar, email: u.email, isAdmin: u.is_admin, discoverable: u.discoverable, hood: u.primary_hood || h?.hood || null, primaryHood:u.primary_hood||null, alsoHoods: arr(u.also_hoods), onboarded: u.onboarded, methods: { google: !!u.google_sub, email: true },
    home: home ? { x: home.x, y: home.y, addr: home.addr } : null, homeShared: false, household: members,
    kids: arr(h?.kids), schools: arr(h?.schools), activities: arr(h?.activities), interests: arr(u.interests), openTo: arr(u.open_to), about: u.about || '', prompts: obj(u.prompts), profileVis: u.profile_vis };
}
// the shareable profile details, from a row that joins users x + households h
const crewOut = r => ({ kids: arr(r.kids), schools: arr(r.schools), activities: arr(r.activities), interests: arr(r.interests), openTo: arr(r.open_to), about: r.about, prompts: obj(r.prompts) });
async function userHoods(uid) { const u=(await q(`SELECT u.also_hoods,coalesce(u.primary_hood,h.hood) AS hood FROM users u LEFT JOIN households h ON h.id=u.household_id WHERE u.id=$1`,[uid]))[0]; return [...new Set([u?.hood,...arr(u?.also_hoods)].filter(Boolean))]; }
async function friendIds(uid) { return (await q(`SELECT CASE WHEN a = $1 THEN b ELSE a END AS id FROM friendships WHERE (a = $1 OR b = $1) AND status = 'accepted'`, [uid])).map(r => r.id); }
async function blockedEither(uid) { return new Set((await q(`SELECT blocked AS id FROM blocks WHERE blocker = $1 UNION SELECT blocker FROM blocks WHERE blocked = $1`, [uid])).map(r => r.id)); }
async function befriend(x, y, by) { if (x === y) return; const [a, b] = pair(x, y); await q(`INSERT INTO friendships (a, b, requested_by, status) VALUES ($1,$2,$3,'accepted') ON CONFLICT (a, b) DO UPDATE SET status = 'accepted'`, [a, b, by]); }


// Single authorization rule for plans, including direct links, profile teasers, replies and alerts.
// All-friends audiences follow current accepted friendships. Selected audiences are explicit snapshots.
function postAccess(alias = 'p', viewer = '$1') {
  return `NOT ${alias}.removed AND EXISTS (SELECT 1 FROM users host WHERE host.id = ${alias}.user_id AND NOT host.banned)
    AND NOT EXISTS (SELECT 1 FROM blocks bl WHERE (bl.blocker = ${viewer} AND bl.blocked = ${alias}.user_id) OR (bl.blocked = ${viewer} AND bl.blocker = ${alias}.user_id))
    AND (${alias}.user_id = ${viewer} OR ${alias}.visibility = 'public'
      OR (${alias}.visibility = 'friends' AND EXISTS (SELECT 1 FROM friendships fr WHERE fr.status = 'accepted' AND ((fr.a = ${viewer} AND fr.b = ${alias}.user_id) OR (fr.b = ${viewer} AND fr.a = ${alias}.user_id))))
      OR (${alias}.visibility = 'neighborhoods' AND EXISTS (SELECT 1 FROM users neighbor LEFT JOIN households nh ON nh.id=neighbor.household_id WHERE neighbor.id=${viewer} AND EXISTS(SELECT 1 FROM jsonb_array_elements_text(${alias}.audience_hoods::jsonb) ah(name) WHERE ah.name=coalesce(neighbor.primary_hood,nh.hood) OR neighbor.also_hoods::jsonb ? ah.name)))
      OR (${alias}.visibility = 'selected' AND EXISTS (SELECT 1 FROM post_recipients pr WHERE pr.post_id = ${alias}.id AND pr.user_id = ${viewer})))`;
}
function areaAccess(alias='t',viewer='$1') {
  return `(${alias}.visibility='area' AND EXISTS(SELECT 1 FROM users au LEFT JOIN households hh ON hh.id=au.household_id
    WHERE au.id=${viewer} AND (coalesce(au.primary_hood,hh.hood)=${alias}.hood OR au.also_hoods::jsonb ? ${alias}.hood)))`;
}
function threadAccess(alias='t',viewer='$1') { return `NOT ${alias}.removed AND EXISTS(SELECT 1 FROM users host WHERE host.id=${alias}.user_id AND NOT host.banned)
  AND NOT EXISTS(SELECT 1 FROM blocks bl WHERE (bl.blocker=${viewer} AND bl.blocked=${alias}.user_id) OR (bl.blocked=${viewer} AND bl.blocker=${alias}.user_id))
  AND (${alias}.visibility='members' OR ${alias}.user_id=${viewer} OR ${areaAccess(alias,viewer)} OR (${alias}.visibility='friends' AND EXISTS(SELECT 1 FROM friendships fr WHERE fr.status='accepted' AND ((fr.a=${viewer} AND fr.b=${alias}.user_id) OR (fr.b=${viewer} AND fr.a=${alias}.user_id)))))
  AND (${alias}.post_id IS NULL OR EXISTS(SELECT 1 FROM posts p WHERE p.id=${alias}.post_id AND ${postAccess('p',viewer)}))`; }
async function visibleThread(id,uid) { return (await q(`SELECT t.id,t.title FROM threads t WHERE t.id=$2 AND ${threadAccess()}`,[uid,id]))[0]||null; }
async function visiblePost(id, uid) { return (await q(`SELECT p.*, x.display_name, x.avatar, coalesce(x.primary_hood,h.hood) AS hood,
      (SELECT response FROM post_recipients WHERE post_id=p.id AND user_id=$1) AS response,
  (SELECT count(*)::int FROM rsvps r JOIN users ru ON ru.id=r.user_id AND NOT ru.banned WHERE r.post_id=p.id) AS going,
  EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=$1) AS mine_going
  FROM posts p JOIN users x ON x.id=p.user_id LEFT JOIN households h ON h.id=x.household_id
  WHERE p.id=$2 AND ${postAccess()}`, [uid,id]))[0] || null; }
const postOut = (r,uid) => ({ id:r.id,kind:r.kind,title:r.title,body:r.body,place:r.place_label,x:r.x,y:r.y,atHome:false,visibility:r.visibility,neighborhoods:arr(r.audience_hoods),
  startsAt:r.starts_at,endsAt:r.ends_at,author:{id:r.user_id,name:r.display_name,avatar:r.avatar,hood:r.hood},going:r.going || 0,imGoing:!!r.mine_going,mine:r.user_id===uid,townId:r.town_id || null,
  invitation:r.mine_going?'going':r.response||null,cancelled:r.cancelled,cancelReason:r.cancel_reason || '',updatedAt:r.updated_at,seriesId:r.series_id || null });
async function postAudience(id) { return (await q(`SELECT v.id FROM users v JOIN posts p ON p.id=$1 WHERE NOT v.banned AND ${postAccess('p','v.id')}`, [id])).map(r=>r.id); }
async function postFollowers(id,includeInvited=false) { const allowed = new Set(await postAudience(id)); return (await q(`SELECT user_id FROM rsvps WHERE post_id=$1 UNION SELECT user_id FROM posts WHERE id=$1 UNION SELECT user_id FROM post_recipients WHERE post_id=$1 AND $2 AND response='pending'`, [id,includeInvited])).map(r=>r.user_id).filter(id=>allowed.has(id)); }
function chatAccess(post,viewer,since='now()'){
  return `(${post}.user_id=${viewer} OR EXISTS(SELECT 1 FROM rsvps cr WHERE cr.post_id=${post}.id AND cr.user_id=${viewer}
    AND (cr.chat_start IS NULL OR cr.chat_start<=${since})))`;
}
async function canReceivePlan(link,uid,kind){
  const p=await visiblePost(+link.post,uid);
  if(!p)return false;
  if(kind==='chat'||kind==='replies')return p.mine_going||p.user_id===uid;
  if(kind==='reminders')return !!p.mine_going&&!p.cancelled&&new Date(p.ends_at)>new Date();
  if(kind==='invites')return p.response==='pending'&&!p.mine_going&&!p.cancelled&&new Date(p.ends_at)>new Date();
  return true;
}
async function postDetail(id, uid, before = 0) {
  const p = await visiblePost(id,uid); if (!p) return null;
  const blocked = [...await blockedEither(uid)], allowed = await postAudience(id);
  const participants = (await q(`SELECT x.id,x.display_name,x.avatar FROM rsvps r JOIN users x ON x.id=r.user_id WHERE r.post_id=$1 AND x.id=ANY($2::int[]) AND NOT(x.id=ANY($3::int[])) ORDER BY x.display_name`, [id,allowed,blocked])).map(r=>({id:r.id,name:r.display_name,avatar:r.avatar}));
  const rows = await q(`SELECT c.*,x.display_name,x.avatar FROM post_comments c JOIN users x ON x.id=c.user_id JOIN posts chatplan ON chatplan.id=c.post_id WHERE c.post_id=$1 AND ${chatAccess('chatplan','$4','c.created_at')} AND NOT c.removed AND NOT x.banned AND NOT(c.user_id=ANY($2::int[])) AND ($3::int=0 OR c.id<$3) ORDER BY c.id DESC LIMIT 101`, [id,blocked,before,uid]);
  const more = rows.length>100, page=rows.slice(0,100).reverse();
  const recipients = p.user_id===uid ? (await q(`SELECT x.id,x.display_name,x.avatar,pr.response FROM post_recipients pr JOIN users x ON x.id=pr.user_id WHERE pr.post_id=$1 AND NOT(x.id=ANY($2::int[])) ORDER BY x.display_name`,[id,blocked])).map(r=>({id:r.id,name:r.display_name,avatar:r.avatar,response:r.response})) : [];
  return {post:{...postOut(p,uid),going:participants.length,...(p.user_id===uid ? {recipientIds:recipients.map(r=>r.id)} : {})},participants,recipients,
    comments:page.map(r=>({id:r.id,body:r.body,at:r.created_at,mine:r.user_id===uid,author:{id:r.user_id,name:r.display_name,avatar:r.avatar}})),
    nextBefore:more ? page[0].id : null, muted:!!(await q(`SELECT 1 FROM post_mutes WHERE post_id=$1 AND user_id=$2`,[id,uid])).length};
}
async function meetingPlace(place,uid) {
  if(place?.key?.startsWith('community:')) {const p=await placeCommunity.resolve(place,uid);if(!p)throw Object.assign(new Error('This place is unavailable.'),{code:400});if(p.status==='pending'&&onAHouse(p.x,p.y))throw Object.assign(new Error('This location needs review before hosting. For now, drop a meeting pin at a nearby public spot.'),{code:400});return {x:p.x,y:p.y,label:p.name};}
  if (place?.home) throw Object.assign(new Error('Choose a public meeting spot, not a home.'),{code:400});
  if (place?.key && PLACES.has(place.key)) { const p=PLACES.get(place.key); return {x:p.x,y:p.y,label:p.label}; }
  if (typeof place?.x!=='number' || typeof place?.y!=='number' || !Number.isFinite(place.x) || !Number.isFinite(place.y) || !inMap(place.x,place.y)) throw Object.assign(new Error('Pick a listed place or drop a meeting pin within the map.'),{code:400});
  if (onAHouse(place.x, place.y)) throw Object.assign(new Error('Choose a public meeting spot, not a private home.'),{code:400});
  const label=str(place.label,60); if (label.length<3 || label==='Dropped pin') throw Object.assign(new Error('Give the meeting spot a short name so people can find you.'),{code:400});
  return {x:place.x,y:place.y,label};
}
async function planInput(b,uid,existing=null) {
  const kind=b.kind===undefined ? existing?.kind || 'event' : b.kind==='joinme' ? 'joinme' : 'event';
  const visibility=b.visibility===undefined ? existing?.visibility || 'friends' : b.visibility;
  if (!['public','friends','selected','neighborhoods'].includes(visibility)) throw Object.assign(new Error('Choose who can see this plan.'),{code:400});
  const title=str(b.title===undefined ? existing?.title : b.title,80); if(title.length<3) throw Object.assign(new Error('Give the plan a short title.'),{code:400});
  const place=b.place===undefined && existing ? {x:existing.x,y:existing.y,label:existing.place_label} : await meetingPlace(b.place,uid);
  const now=Date.now(), start=b.startsAt!==undefined ? Date.parse(b.startsAt) : existing ? +new Date(existing.starts_at) : kind==='joinme' ? now : NaN;
  const end=b.endsAt!==undefined ? Date.parse(b.endsAt) : existing && b.startsAt===undefined ? +new Date(existing.ends_at) : start+(kind==='joinme' ? Math.min(6,Math.max(1,+b.hours || 2)) : 2)*3600e3;
  if(!Number.isFinite(start)||start>now+60*86400e3||(!existing && start<now-60000)||(existing && b.startsAt!==undefined && start<now-60000)) throw Object.assign(new Error('Choose a future start time within the next 60 days.'),{code:400});
  if(!Number.isFinite(end)||end<=start||end-start>14*3600e3) throw Object.assign(new Error('The plan must end after it starts and last no more than 14 hours.'),{code:400});
  let neighborhoods=[];
  if(visibility==='neighborhoods') {
    const allowed=await userHoods(uid);
    neighborhoods=b.neighborhoods===undefined ? (existing?.visibility==='neighborhoods' ? arr(existing.audience_hoods) : allowed) : [...new Set(Array.isArray(b.neighborhoods)?b.neighborhoods:[])];
    if(!neighborhoods.length || neighborhoods.some(h=>!allowed.includes(h))) throw Object.assign(new Error('Choose your neighborhoods under You before sharing with them.'),{code:400});
  }
  let recipients=[];
  if(visibility==='selected') {
    recipients=b.recipientIds===undefined && existing ? (await q(`SELECT user_id FROM post_recipients WHERE post_id=$1`,[existing.id])).map(r=>r.user_id) : [...new Set((Array.isArray(b.recipientIds)?b.recipientIds:[]).map(Number))];
    if(!recipients.length||recipients.length>100||recipients.some(id=>!Number.isInteger(id)||id===uid)) throw Object.assign(new Error('Select between 1 and 100 friends.'),{code:400});
    // An unchanged snapshot stays readable even if a friendship ends; new selections must be current friends.
    if(b.recipientIds!==undefined || !existing) { const friends=new Set(await friendIds(uid)),blocked=await blockedEither(uid); const valid=(await q(`SELECT id FROM users WHERE id=ANY($1::int[]) AND NOT banned`,[recipients])).map(r=>r.id);
      if(recipients.some(id=>!friends.has(id)||blocked.has(id)||!valid.includes(id))) throw Object.assign(new Error('Choose current friends who are available to receive this plan.'),{code:400}); }
  }
  return {kind,visibility,title,body:String(b.body===undefined ? existing?.body || '' : b.body).replace(/\r/g,'').trim().slice(0,500),place,start,end,recipients,neighborhoods};
}
function weeklyStart(ms,weeks) {
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(ms)).map(p=>[p.type,p.value]));
  const local=new Date(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`); local.setUTCDate(local.getUTCDate()+weeks*7);
  return +nyToDate(local.toISOString().slice(0,19).replace('T',' '));
}
function cleanSavedEvents(events) {
  if(!Array.isArray(events)||events.length>100) throw Object.assign(new Error('Save up to 100 events.'),{code:400});
  const out=new Map();
  for(const e of events) { if(!e||typeof e.id!=='string'||!/^[a-z][\w-]{1,80}$/.test(e.id)||e.dad||e.post||!Number.isFinite(Date.parse(e.start))) continue;
    const url=typeof e.url==='string' && /^https?:\/\//i.test(e.url) ? e.url.slice(0,1000) : '';
    out.set(e.id,{id:e.id,title:str(e.title,200),place:str(e.place,200),start:new Date(e.start).toISOString(),end:Number.isFinite(Date.parse(e.end))?new Date(e.end).toISOString():null,allDay:!!e.allDay,url,cancelled:!!e.cancelled,src:str(e.src,40)}); }
  return [...out.values()];
}

// rate limits per client address and bucket
const hits = new Map();
const clientIp = req => { const xf = (req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean); return xf.length ? xf[xf.length - 1] : req.socket.remoteAddress; };
const limited = (req, bucket, n) => { const k = bucket + '|' + clientIp(req), now = Date.now(), h = (hits.get(k) || []).filter(t => now - t < 60000); h.push(now); hits.set(k, h); return h.length > n; };
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (!h.some(t => now - t < 60000)) hits.delete(k); }, 300000).unref();

async function activeReviewAccess() {
  if (process.env.APP_REVIEW_CODE && process.env.APP_REVIEW_CODE.trim().length >= 12) {
    return { codeHash: sha(process.env.APP_REVIEW_CODE.trim()), expiresAt: null, env: true };
  }
  const row = (await q(`SELECT v FROM meta WHERE k = 'app_review_access'`))[0];
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.v);
    if (!parsed?.codeHash || (parsed.expiresAt && Date.parse(parsed.expiresAt) <= Date.now())) return null;
    return parsed;
  } catch { return null; }
}
async function isReviewCode(code) {
  if (!code || typeof code !== 'string' || code.length < 10 || code.length > 40) return false;
  const rev = await activeReviewAccess();
  if (!rev?.codeHash || rev.codeHash.length !== 64) return false;
  return timingSafeEqual(Buffer.from(sha(code)), Buffer.from(rev.codeHash));
}
async function findInvite(code) {
  if (!code) return null;
  const inv = (await q(`SELECT i.*, u.display_name AS from_name FROM invites i LEFT JOIN users u ON u.id = i.created_by WHERE (u.id IS NULL OR (NOT u.banned AND (u.suspended_until IS NULL OR u.suspended_until<=now()))) AND i.code = $1 AND i.expires_at > now() AND i.uses < i.max_uses`, [code]))[0] || null;
  if (inv) return inv;
  if (await isReviewCode(code)) return { code: '__review__', household_id: null, created_by: null, from_name: 'Lebo Dads Organizer' };
  return null;
}
async function joinHousehold(u, inv) {
  const n = (await q(`SELECT count(*)::int AS n FROM users WHERE household_id = $1`, [inv.household_id]))[0].n;
  if (n >= HOUSEHOLD_MAX) throw Object.assign(new Error('That household is full.'), { code: 400 });
  const old = u.household_id;
  await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [inv.household_id, u.id]);
  await q(`UPDATE invites SET uses = uses + 1 WHERE code = $1`, [inv.code]);
  if (old && old !== inv.household_id && !(await q(`SELECT 1 FROM users WHERE household_id = $1`, [old])).length) await q(`DELETE FROM households WHERE id = $1`, [old]);
  for (const m of await q(`SELECT id FROM users WHERE household_id = $1 AND id <> $2`, [inv.household_id, u.id])) await befriend(u.id, m.id, u.id);
}

async function signIn(req, res, { sub, email, name, avatar }, inviteCode, mobile = false, provider = 'google', refreshToken = null) {
  email = String(email || '').trim().toLowerCase();
  let u = provider === 'apple' ? (await q(`SELECT u.* FROM native_identities i JOIN users u ON u.id=i.user_id WHERE i.provider='apple' AND i.subject=$1`,[sub]))[0] : sub ? (await q(`SELECT * FROM users WHERE google_sub = $1`, [sub]))[0] : null;
  if (provider === 'apple' && !u) {
    if (!email) return fail(res,400,'Apple did not return an email. Please retry sign-in.');
    if ((await q('SELECT id FROM users WHERE lower(email)=$1',[email])).length) return fail(res,409,'Sign in with your existing method, then link Apple from your account settings.');
  }
  if (!u && provider === 'google') { u = (await q(`SELECT * FROM users WHERE lower(email) = $1`, [email]))[0]; if (u && sub && !u.google_sub) { await q(`UPDATE users SET google_sub = $1, avatar = coalesce(avatar, $2) WHERE id = $3`, [sub, avatar || null, u.id]); u.google_sub = sub; } }
  if (u && u.banned) return fail(res, 403, 'This account has been removed.');
  if (u?.suspended_until && new Date(u.suspended_until)>new Date()) return fail(res,403,'This account is temporarily suspended.');
  if (!u) {
    const claim = process.env.ADMIN_CLAIM_CODE && inviteCode === process.env.ADMIN_CLAIM_CODE && !(await q(`SELECT 1 FROM users WHERE is_admin LIMIT 1`)).length;
    const isAdmin = ADMIN_EMAILS.includes(String(email).toLowerCase()) || (DEV_LOGIN && sub === 'dev:admin') || !!claim;
    const inv = isAdmin ? null : (await findInvite(inviteCode)) || (await q(`SELECT i.*, x.display_name AS from_name FROM invites i LEFT JOIN users x ON x.id = i.created_by WHERE (x.id IS NULL OR (NOT x.banned AND (x.suspended_until IS NULL OR x.suspended_until<=now()))) AND lower(i.email) = $1 AND i.expires_at > now() AND i.uses < i.max_uses ORDER BY i.created_at DESC LIMIT 1`, [email]))[0];
    if (!isAdmin && !inv) return fail(res, 403, 'You need an invite from a dad who is already a member.');
    u = (await q(`INSERT INTO users (google_sub, email, display_name, avatar, is_admin, invited_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [provider === 'google' ? sub || null : null, email, str(name, 60) || email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 40) || 'Dad', avatar || null, isAdmin, inv?.created_by || null]))[0];
    await q(`UPDATE users SET notif_prefs=$1 WHERE id=$2`,[JSON.stringify(RECOMMENDED_PREFS),u.id]);
    if (inv) {
      if (inv.household_id) await joinHousehold(u, inv); else await q(`UPDATE invites SET uses = uses + 1 WHERE code = $1`, [inv.code]);
      if (inv.created_by) await befriend(inv.created_by, u.id, inv.created_by);
      u = (await q(`SELECT * FROM users WHERE id = $1`, [u.id]))[0];
    }
  }
  const token = randomBytes(32).toString('hex');
  if (provider === 'apple') await q("INSERT INTO native_identities(provider,subject,user_id,refresh_token) VALUES('apple',$1,$2,$3) ON CONFLICT(provider,subject) DO UPDATE SET refresh_token=coalesce($3,native_identities.refresh_token)",[sub,u.id,refreshToken]);
  await q(`INSERT INTO sessions (token, user_id, expires_at, kind) VALUES ($1, $2, now() + interval '30 days', $3)`, [sha(token), u.id, mobile ? 'native' : 'web']);
  if (!mobile) setSession(req, res, token, 30 * 86400);
  send(res, 200, { me: await meOut(u), isNew: !u.onboarded, ...(mobile ? { sessionToken: token } : {}) });
}

// ---------- API ----------
function sameOrigin(req) {
  const o = req.headers.origin; if (!o) return true; // same-origin fetches from older browsers may omit it; the custom header still applies
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
const moderation = await createModeration(q,{body,send,fail});
const placeCommunity = await createPlaceCommunity(q,{MAP,X,Y,PLACES,body,send,fail,limited,onAHouse});
async function api(req, res, url) {
  const m = req.method;
  if (m !== 'GET' && (req.headers['x-lebo'] !== '1' || !(nativeRequest(req) || sameOrigin(req)))) return fail(res, 403, 'Request refused.');
  if (limited(req, 'all', 240) || (m !== 'GET' && limited(req, 'write', 60))) return fail(res, 429, 'Slow down a little and try again.');
  if (url.startsWith('/api/native/')) return nativeRoutes(req,res,url,{q,native,currentUser,body,send,fail,limited,signIn});
  // Add to calendar: a standard .ics file Apple Calendar, Outlook and others open directly
  let im;
  if ((im = /^\/api\/town\/([a-z][\w-]{1,40})\/calendar\.ics$/.exec(url)) && m === 'GET') {
    const e = townEvents().find(x => x.id === im[1]); if (!e) return fail(res, 404, 'That event is over or no longer listed.');
    const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const utc = d => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = d => nyParts(new Date(d)).iso.replace(/-/g, ''), nextDay = d => day(+new Date(d) + 86400e3);
    const start = e.start, end = e.end && +new Date(e.end) > +new Date(e.start) ? e.end : new Date(+new Date(e.start) + 2 * 3600e3).toISOString();
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lebo Dads//Events//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
      `UID:${e.id}@lebodads`, `DTSTAMP:${utc(Date.now())}`,
      ...(e.allDay ? [`DTSTART;VALUE=DATE:${day(start)}`, `DTEND;VALUE=DATE:${nextDay(e.end || start)}`] : [`DTSTART:${utc(start)}`, `DTEND:${utc(end)}`]),
      `SUMMARY:${esc(e.title)}`, ...(e.place || e.addr ? [`LOCATION:${esc([e.place, e.addr].filter(Boolean).join(', '))}`] : []),
      `DESCRIPTION:${esc([e.about, e.url].filter(Boolean).join('\n\n').slice(0, 1500))}`, ...(e.url ? [`URL:${e.url}`] : []), 'END:VEVENT', 'END:VCALENDAR'];
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': `attachment; filename="${e.title.replace(/[^\w -]/g, '').trim().slice(0, 60) || 'event'}.ics"`, 'Cache-Control': 'private, max-age=300' });
    return res.end(lines.join('\r\n') + '\r\n');
  }
  if (url === '/api/town' && m === 'GET') {
    const ev = townEvents().map(withAi);
    res.setHeader('Cache-Control', 'private, max-age=300'); return send(res, 200, { events: ev, sources: TOWN.ok, sourceStatus: TOWN.sourceStatus, at: TOWN.at });
  }
  if (url === '/api/transit/near' && m === 'GET') {
    if (limited(req, 'transit', 60)) return fail(res, 429, 'Slow down a little.');
    const sp = new URL('http://x' + req.url).searchParams, x = +sp.get('x'), y = +sp.get('y'), r = Math.min(200, Math.max(20, +sp.get('r') || 60));
    if (!inMap(x, y)) return fail(res, 400, 'Outside the map.');
    if (!TR.at) return send(res, 200, { stops: [], arrivals: [], loading: true });
    await Promise.race([refreshRt(), new Promise(r2 => setTimeout(r2, 8000))]);
    return send(res, 200, { ...arrivalsNear(x, y, r), live: TR.rt.ok });
  }
  if (url === '/api/config') return send(res, 200, { googleClientId: GOOGLE_CLIENT_ID, devLogin: DEV_LOGIN, emailEnabled: EMAIL_ENABLED, appName: APP_NAME });
  if (url.startsWith('/api/auth/') && limited(req, 'auth', 10)) return fail(res, 429, 'Too many sign-in attempts. Wait a minute.');
  if (url === '/api/auth/google' && m === 'POST') {
    const b = await body(req); if (!GOOGLE_CLIENT_ID) return fail(res, 503, 'Google sign-in is not set up yet.');
    let p; try { p = await verifyGoogle(b.credential); } catch (e) { return fail(res, 401, 'Google sign-in failed: ' + e.message); }
    return signIn(req, res, { sub: p.sub, email: p.email, name: p.given_name ? `${p.given_name} ${(p.family_name || '').slice(0, 1)}.`.trim() : p.name, avatar: p.picture }, str(b.invite, 40));
  }
  if (url === '/api/auth/email/start' && m === 'POST') {
    if (!EMAIL_ENABLED) return fail(res, 503, 'Email sign-in is not set up yet.');
    const b = await body(req), email = str(b.email, 200).toLowerCase(), invite = str(b.invite, 40);
    if (!validEmail(email)) return fail(res, 400, 'That doesn\'t look like an email address.');
    if (limited(req, 'code-' + email, 3)) return fail(res, 429, 'We just sent a code. Give it a minute before asking for another.');
    const member = (await q(`SELECT banned,suspended_until FROM users WHERE lower(email) = $1`, [email]))[0];
    if (member?.banned) return fail(res, 403, 'This account has been removed.');
    if(member?.suspended_until && new Date(member.suspended_until)>new Date()) return fail(res,403,'This account is temporarily suspended.');
    const invited = (await findInvite(invite)) || (await q(`SELECT 1 FROM invites i LEFT JOIN users x ON x.id=i.created_by WHERE lower(i.email) = $1 AND i.expires_at > now() AND i.uses < i.max_uses AND (x.id IS NULL OR (NOT x.banned AND (x.suspended_until IS NULL OR x.suspended_until<=now())))`, [email]))[0];
    const claim = process.env.ADMIN_CLAIM_CODE && invite === process.env.ADMIN_CLAIM_CODE;
    if (!member && !invited && !claim && !ADMIN_EMAILS.includes(email)) return fail(res, 403, 'You need an invite from a dad who is already a member.');
    const code = String(100000 + (randomBytes(4).readUInt32BE() % 900000));
    await q(`INSERT INTO email_codes (email, code_hash, expires_at, invite) VALUES ($1, $2, now() + interval '10 minutes', $3) ON CONFLICT (email) DO UPDATE SET code_hash = $2, expires_at = now() + interval '10 minutes', attempts = 0, invite = $3`, [email, sha(email + ':' + code), invite || null]);
    await sendEmail({ to: email, subject: `${code} is your ${APP_NAME} code`, text: `Your ${APP_NAME} sign-in code is ${code}. It works for 10 minutes.`,
      html: emailShell('Your sign-in code', `<p style="font-size:15px">Enter this code to sign in. It works for 10 minutes.</p><div style="font:700 34px/1 ui-monospace,Menlo,monospace;letter-spacing:.2em;background:#fff;border-radius:10px;padding:16px;text-align:center">${code}</div>`) });
    return send(res, 200, { ok: true });
  }
  if (url === '/api/auth/email/verify' && m === 'POST') {
    const b = await body(req), email = str(b.email, 200).toLowerCase(), code = str(b.code, 10).replace(/\D/g, '');
    const row = (await q(`SELECT * FROM email_codes WHERE email = $1 AND expires_at > now()`, [email]))[0];
    if (!row) return fail(res, 400, 'That code has expired. Ask for a new one.');
    if (row.attempts >= 5) { await q(`DELETE FROM email_codes WHERE email = $1`, [email]); return fail(res, 429, 'Too many tries. Ask for a new code.'); }
    if (row.code_hash !== sha(email + ':' + code)) { await q(`UPDATE email_codes SET attempts = attempts + 1 WHERE email = $1`, [email]); return fail(res, 400, 'That code isn\'t right. Check the email and try again.'); }
    await q(`DELETE FROM email_codes WHERE email = $1`, [email]);
    return signIn(req, res, { sub: null, email, name: null, avatar: null }, row.invite || '');
  }
  if (url === '/api/auth/review' && m === 'POST') {
    const b = await body(req), code = str(b.code, 40);
    if (!code || !await isReviewCode(code)) return fail(res, 403, 'Invalid or expired App Review access code.');
    const email = 'app-reviewer@review.lebodads.invalid';
    let reviewer = (await q(`SELECT * FROM users WHERE lower(email) = $1`, [email]))[0];
    if (reviewer?.banned) await q(`UPDATE users SET banned = FALSE, suspended_until = NULL WHERE id = $1`, [reviewer.id]);
    if (!reviewer) {
      reviewer = (await q(`INSERT INTO users (email, display_name, is_admin, onboarded, discoverable, primary_hood, notif_prefs) VALUES ($1, 'Alex M.', FALSE, TRUE, FALSE, 'Uptown/Central Square', $2) RETURNING *`, [email, JSON.stringify(RECOMMENDED_PREFS)]))[0];
    } else {
      reviewer = (await q(`UPDATE users SET banned = FALSE, suspended_until = NULL, onboarded = TRUE, discoverable = FALSE, primary_hood = coalesce(primary_hood, 'Uptown/Central Square') WHERE id = $1 RETURNING *`, [reviewer.id]))[0];
    }
    const mobile = nativeRequest(req), token = randomBytes(32).toString('hex');
    await q(`INSERT INTO sessions (token, user_id, expires_at, kind) VALUES ($1, $2, now() + interval '30 days', $3)`, [sha(token), reviewer.id, mobile ? 'native' : 'web']);
    if (!mobile) setSession(req, res, token, 30 * 86400);
    return send(res, 200, { me: await meOut(reviewer), isNew: false, ...(mobile ? { sessionToken: token } : {}) });
  }
  if (url === '/api/dev/outbox' && m === 'GET' && DEV_LOGIN) return send(res, 200, { outbox });
  if (url === '/api/auth/dev' && m === 'POST' && DEV_LOGIN) { const b = await body(req), n = str(b.name, 30) || 'dad'; return signIn(req, res, { sub: 'dev:' + n.toLowerCase(), email: n + '@dev.test', name: n, avatar: null }, str(b.invite, 40), nativeRequest(req)); }
  if (url.startsWith('/api/invite-info') && m === 'GET') {
    if (limited(req, 'invinfo', 20)) return fail(res, 429, 'Slow down.');
    const code = str(new URL('http://x' + req.url).searchParams.get('code'), 40);
    const rev = await isReviewCode(code), inv = await findInvite(code);
    return send(res, 200, inv ? { valid: true, household: !!inv.household_id, from: inv.from_name || 'Lebo Dads Organizer', ...(rev ? { reviewDemo: true } : {}) } : { valid: false });
  }
  if (url === '/api/invite-requests' && m === 'POST') {
    if (limited(req, 'inv-req', 5)) return fail(res, 429, 'Too many requests. Please wait a minute.');
    const b = await body(req), name = str(b.name, 60), email = str(b.email, 200).toLowerCase(), hood = str(b.hood, 80), note = str(b.note, 300);
    if (name.length < 2) return fail(res, 400, 'Please enter your name.');
    if (!validEmail(email)) return fail(res, 400, 'That doesn\'t look like an email address.');
    if (limited(req, 'inv-req-' + email, 2)) return fail(res, 429, 'Your request was already sent. Hang tight!');
    const existing = (await q(`SELECT id FROM invite_requests WHERE lower(email) = $1 AND status = 'pending' AND created_at > now() - interval '7 days' ORDER BY id DESC LIMIT 1`, [email]))[0];
    if (existing) {
      await q(`UPDATE invite_requests SET name = $1, hood = $2, note = $3, created_at = now() WHERE id = $4`, [name, hood, note, existing.id]);
      return send(res, 200, { ok: true, alreadyPending: true });
    }
    const row = (await q(`INSERT INTO invite_requests (name, email, hood, note) VALUES ($1, $2, $3, $4) RETURNING *`, [name, email, hood, note]))[0];
    const admins = await q(`SELECT id, email FROM users WHERE is_admin AND NOT banned AND (suspended_until IS NULL OR suspended_until <= now())`);
    const summary = [hood, note].filter(Boolean).join(' · ') || email;
    if (admins.length) {
      fire(admins.map(a => a.id), { pref: 'invites', title: `Invite request from ${name}`, body: summary.slice(0, 160), link: { tab: 'you', organizer: 'invites' }, group: 'invreq:' + row.id });
    }
    if (EMAIL_ENABLED) {
      const origin = process.env.APP_URL || `${secure(req) ? 'https' : 'http'}://${req.headers.host}`;
      const reviewUrl = `${origin}/#go=${encodeURIComponent(JSON.stringify({ tab: 'you', organizer: 'invites' }))}`;
      const adminEmails = [...new Set([...admins.map(a => (a.email || '').toLowerCase()), ...ADMIN_EMAILS].filter(validEmail))];
      for (const to of adminEmails) {
        sendEmail({
          to,
          subject: `${APP_NAME}: Invite request from ${name}`,
          text: `${name} (${email}) asked for an invite to ${APP_NAME}.${hood ? '\nNeighborhood: ' + hood : ''}${note ? '\nNote: ' + note : ''}\n\nReview and approve here: ${reviewUrl}`,
          html: emailShell(`Invite request from ${name}`, `<p style="font-size:15px;line-height:1.5"><b>${escHtml(name)}</b> (${escHtml(email)}) wants to join ${escHtml(APP_NAME)}.</p>${hood ? `<p style="font-size:14px;margin:6px 0"><b>Neighborhood:</b> ${escHtml(hood)}</p>` : ''}${note ? `<blockquote style="margin:12px 0;padding:10px 14px;background:#fff;border-radius:8px;font-style:italic">${escHtml(note)}</blockquote>` : ''}<p><a href="${reviewUrl}" style="display:inline-block;background:#1f2a44;color:#f3ecdd;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:999px">Review in Organizer</a></p>`)
        }).catch(e => console.error('invite request email failed', e.message));
      }
    }
    return send(res, 200, { ok: true });
  }

  if (url === '/api/parks' && m === 'GET') { res.setHeader('Cache-Control', 'public, max-age=3600'); return send(res, 200, PARKS); }
  const u = await currentUser(req);
  if(await moderation(req,res,url,u))return;
  if(await placeCommunity.route(req,res,url,u))return;
  if (url === '/api/playgrounds' && m === 'GET') return send(res, 200, await playFacts(u?.id));
  if (url === '/api/playgrounds/fact' && m === 'POST') {
    if (!u) return fail(res, 401, 'Sign in to add what you\'ve seen.');
    const b = await body(req), spot = str(b.spot, 80), item = String(b.item || '');
    if (!spot || !/^[\w .'&-]+$/.test(spot) || !PLAY_ITEMS.includes(item)) return fail(res, 400, 'Unknown playground detail.');
    if (b.has === true || b.has === false) await q(`INSERT INTO play_facts (spot, user_id, item, has) VALUES ($1, $2, $3, $4) ON CONFLICT (spot, user_id, item) DO UPDATE SET has = $4, at = now()`, [spot, u.id, item, b.has]);
    else await q(`DELETE FROM play_facts WHERE spot = $1 AND user_id = $2 AND item = $3`, [spot, u.id, item]);
    return send(res, 200, await playFacts(u.id));
  }
  if (url === '/api/me' && m === 'GET') return u ? send(res, 200, { me: await meOut(u) }) : fail(res, 401, 'Not signed in.');
  if (!u) return fail(res, 401, 'Please sign in.');

  if (url === '/api/logout' && m === 'POST') { await q(`DELETE FROM sessions WHERE token = $1`, [sha(nativeRequest(req) ? bearer(req) : cookies(req).sid)]); setSession(req, res, '', 0); return send(res, 200, { ok: true }); }
  if (url === '/api/logout-everywhere' && m === 'POST') { await q(`DELETE FROM sessions WHERE user_id = $1`, [u.id]); await q(`DELETE FROM push_subs WHERE user_id = $1`, [u.id]); setSession(req, res, '', 0); return send(res, 200, { ok: true }); }
  if (url === '/api/me' && m === 'PATCH') {
    const b = await body(req), f = {};
    if ('name' in b) f.display_name = str(b.name, 40) || u.display_name;
    if ('discoverable' in b) f.discoverable = !!b.discoverable;
    if ('onboarded' in b) f.onboarded = !!b.onboarded;
    if ('checklistDismissed' in b) f.checklist_dismissed = b.checklistDismissed===true;
    if ('interests' in b) f.interests = JSON.stringify(pickTags(b.interests, INTERESTS));
    if ('openTo' in b) f.open_to = JSON.stringify(pickTags(b.openTo, OPEN_TO));
    if ('about' in b) f.about = str(b.about, 160);
    if ('prompts' in b) { const o = {}; for (const k of PROMPTS) { const t = str(b.prompts?.[k], 100); if (t) o[k] = t; } f.prompts = JSON.stringify(o); }
    if ('primaryHood' in b) {
      if (b.primaryHood !== null && !COMMUNITY_AREAS.includes(b.primaryHood)) return fail(res,400,'Choose a listed neighborhood.');
      f.primary_hood = b.primaryHood;
    }
    if ('alsoHoods' in b) f.also_hoods = JSON.stringify(pick(b.alsoHoods, COMMUNITY_AREAS, COMMUNITY_AREAS.length));
    if ('profileVis' in b) f.profile_vis = b.profileVis === 'friends' ? 'friends' : 'members';
    if ('avatarImage' in b) {
      if (b.avatarImage === null) f.avatar = null;
      else { const img = (await q(`SELECT id FROM images WHERE id = $1 AND user_id = $2 AND kind = 'avatar'`, [String(b.avatarImage), u.id]))[0]; if (!img) return fail(res, 400, 'That photo upload expired. Try again.'); f.avatar = '/img/' + img.id; }
      // tidy away previous uploaded avatars
      for (const r of await q(`DELETE FROM images WHERE user_id = $1 AND kind = 'avatar' AND ($2::text IS NULL OR id <> $2) RETURNING id`, [u.id, f.avatar ? f.avatar.slice(5) : null])) await rmImg(r.id);
    }
    const keys = Object.keys(f); if (keys.length) await q(`UPDATE users SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [u.id, ...keys.map(k => f[k])]);
    // home + sharing live on the household (created on first home)
    if ('kids' in b || 'schools' in b || 'activities' in b) { let hid = u.household_id; if (!hid) { hid = (await q(`INSERT INTO households DEFAULT VALUES RETURNING id`))[0].id; await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [hid, u.id]); u.household_id = hid; }
      if ('kids' in b) await q(`UPDATE households SET kids = $1 WHERE id = $2`, [JSON.stringify(pick(b.kids, KID_BANDS)), hid]);
      if ('schools' in b) await q(`UPDATE households SET schools = $1 WHERE id = $2`, [JSON.stringify(pickTags(b.schools, SCHOOLS, 8)), hid]);
      if ('activities' in b) await q(`UPDATE households SET activities = $1 WHERE id = $2`, [JSON.stringify(pickTags(b.activities, ACTIVITIES)), hid]); }
    if ('home' in b || 'homeShared' in b || 'hood' in b) {
      let hid = u.household_id;
      if (!hid && b.home) { hid = (await q(`INSERT INTO households DEFAULT VALUES RETURNING id`))[0].id; await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [hid, u.id]); }
      if (hid) {
        if ('home' in b) { if (b.home === null) await q(`UPDATE households SET home_enc = NULL, home_shared = FALSE, hood = NULL WHERE id = $1`, [hid]);
          else { const x = +b.home.x, y = +b.home.y; if (!inMap(x, y)) return fail(res, 400, 'That address is outside the map.'); await q(`UPDATE households SET home_enc = $1 WHERE id = $2`, [seal({ x, y, addr: str(b.home.addr, 80) }), hid]); } }
        if ('hood' in b) await q(`UPDATE households SET hood = $1 WHERE id = $2`, [str(b.hood, 40) || null, hid]);
      }
    }
    return send(res, 200, { me: await meOut((await q(`SELECT * FROM users WHERE id = $1`, [u.id]))[0]) });
  }
  if (url === '/api/me' && m === 'DELETE') {
    try { await native.revokeUser(u.id); } catch (e) { return fail(res, 502, e.message || 'Could not revoke Sign in with Apple access. Please retry.'); }
    for (const r of await q(`SELECT id FROM images WHERE user_id = $1`, [u.id])) await rmImg(r.id);
    await q(`DELETE FROM favorite_places WHERE user_id = $1`, [u.id]);
    await q(`DELETE FROM place_ratings WHERE user_id = $1`, [u.id]);
    await q(`DELETE FROM community_places WHERE user_id = $1 AND status <> 'approved'`, [u.id]);
    await q(`UPDATE community_places SET user_id = NULL WHERE user_id = $1`, [u.id]);
    const hid = u.household_id; await q(`DELETE FROM users WHERE id = $1`, [u.id]);
    if (hid && !(await q(`SELECT 1 FROM users WHERE household_id = $1`, [hid])).length) await q(`DELETE FROM households WHERE id = $1`, [hid]);
    setSession(req, res, '', 0); return send(res, 200, { ok: true });
  }

  // household
  if (url === '/api/household/invite' && m === 'POST') {
    let hid = u.household_id; if (!hid) { hid = (await q(`INSERT INTO households DEFAULT VALUES RETURNING id`))[0].id; await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [hid, u.id]); }
    const n = (await q(`SELECT count(*)::int AS n FROM users WHERE household_id = $1`, [hid]))[0].n; if (n >= HOUSEHOLD_MAX) return fail(res, 400, 'Your household is full.');
    const code = randomBytes(9).toString('base64url');
    await q(`INSERT INTO invites (code, created_by, household_id, max_uses, expires_at) VALUES ($1, $2, $3, 1, now() + interval '3 days')`, [code, u.id, hid]);
    return send(res, 200, { code, expiresInDays: 3 });
  }
  if (url === '/api/household/join' && m === 'POST') {
    const inv = await findInvite(str((await body(req)).code, 40)); if (!inv || !inv.household_id) return fail(res, 400, 'That household invite is no longer valid.');
    if (inv.household_id === u.household_id) return send(res, 200, { me: await meOut(u) });
    try { await joinHousehold(u, inv); } catch (e) { return fail(res, e.code || 500, e.message); }
    return send(res, 200, { me: await meOut((await q(`SELECT * FROM users WHERE id = $1`, [u.id]))[0]) });
  }
  if (url === '/api/household/leave' && m === 'POST') {
    const hid = u.household_id; if (!hid) return send(res, 200, { me: await meOut(u) });
    await q(`UPDATE users SET household_id = NULL WHERE id = $1`, [u.id]);
    if (!(await q(`SELECT 1 FROM users WHERE household_id = $1`, [hid])).length) await q(`DELETE FROM households WHERE id = $1`, [hid]);
    return send(res, 200, { me: await meOut((await q(`SELECT * FROM users WHERE id = $1`, [u.id]))[0]) });
  }

  // people + friends
  // dads' own tags, with how many dads use each, so the app can suggest them (and stop near-duplicates)
  if (url === '/api/tags' && m === 'GET') {
    const rows = await q(`SELECT x.interests, x.open_to, h.activities, h.schools FROM users x LEFT JOIN households h ON h.id = x.household_id
      WHERE NOT x.banned AND ((x.discoverable AND x.profile_vis = 'members') OR x.id = $1)`, [u.id]);
    const tally = col => { const t = new Map(); for (const r of rows) for (const k of arr(r[col])) if (String(k).startsWith('~')) { const lk = k.toLowerCase(), e = t.get(lk) || { k, n: 0 }; e.n++; t.set(lk, e); }
      return [...t.values()].sort((a, b) => b.n - a.n || a.k.localeCompare(b.k)).slice(0, 200); };
    return send(res, 200, { interests: tally('interests'), openTo: tally('open_to'), activities: tally('activities'), schools: tally('schools') });
  }
  // one member's profile, with the same privacy rules as search: details only if they share them with members, or you're friends
  let pm;
  if ((pm = /^\/api\/people\/(\d+)$/.exec(url)) && m === 'GET') {
    const id = +pm[1], blocked = await blockedEither(u.id);
    if (blocked.has(id)) return fail(res, 404, 'That dad isn\'t available.');
    const x = (await q(`SELECT x.id, x.display_name, x.avatar, x.interests, x.open_to, x.about, x.prompts, x.profile_vis, x.discoverable, x.household_id, x.created_at, coalesce(x.primary_hood,h.hood) AS hood, h.kids, h.schools, h.activities
      FROM users x LEFT JOIN households h ON h.id = x.household_id WHERE x.id = $1 AND NOT x.banned`, [id]))[0];
    if (!x) return fail(res, 404, 'That dad isn\'t available.');
    const myF = new Set(await friendIds(u.id)), theirF = await friendIds(id), self = id === u.id, sameHouse = !!(x.household_id && x.household_id === u.household_id);
    const friend = myF.has(id), open = self || friend || sameHouse || (x.discoverable && x.profile_vis === 'members');
    const [a, c] = pair(u.id, id), fr = self ? null : (await q(`SELECT status, requested_by FROM friendships WHERE a = $1 AND b = $2`, [a, c]))[0];
    const status = self ? 'self' : !fr ? 'none' : fr.status === 'accepted' ? 'friends' : fr.requested_by === u.id ? 'requested' : 'wants-you';
    const mutual = (await q(`SELECT id, display_name, avatar FROM users WHERE id = ANY($1::int[]) AND NOT banned ORDER BY display_name LIMIT 12`, [theirF.filter(f => myF.has(f) && !blocked.has(f))]))
      .map(r => ({ id: r.id, name: r.display_name, avatar: r.avatar }));
    // "Going to": plans they host or joined, limited to ones the viewer is allowed to see
    const plans = await q(`SELECT p.*, host.display_name AS host_name,
        (SELECT count(*)::int FROM rsvps r WHERE r.post_id=p.id) AS going,
        EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=$1) OR EXISTS(SELECT 1 FROM posts m WHERE m.user_id=$1 AND m.town_id=p.town_id AND p.town_id IS NOT NULL AND NOT m.removed AND NOT m.cancelled) AS viewer_going
      FROM posts p JOIN users host ON host.id=p.user_id
      WHERE (p.user_id=$2 OR EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=$2)) AND p.ends_at>now() AND NOT p.cancelled AND ${postAccess()} ORDER BY p.starts_at LIMIT 12`,[u.id,id]);
    const threads = (await q(`SELECT count(*)::int AS n FROM threads WHERE user_id = $1 AND NOT removed AND (visibility = 'members' OR $2)`, [id, friend || self]))[0].n;
    return send(res, 200, { profile: { id, name: x.display_name, avatar: x.avatar, hood: x.hood, since: x.created_at, status, household: sameHouse && !self,
      ...(open ? crewOut(x) : { private: true }),
      mutual, plans: plans.map(p => ({ id: p.id, kind: p.kind, title: p.title, place: p.place_label, startsAt: p.starts_at, endsAt: p.ends_at, visibility: p.visibility, townId: p.town_id,
        hosted: p.user_id === id, host: { id: p.user_id, name: p.host_name }, going: p.going, youGoing: !!p.viewer_going })), threads } });
  }
  // "I'm going" on a town calendar event: makes a plan your friends (or everyone) can see and join; tap again to take it back
  if ((pm = /^\/api\/town\/([a-z][\w-]{1,40})\/going$/.exec(url)) && m === 'POST') {
    if (limited(req, 'going-' + u.id, 20)) return fail(res, 429, 'Slow down a little.');
    const tid = pm[1], b = await body(req), mine = (await q(`SELECT id FROM posts WHERE user_id = $1 AND town_id = $2 AND NOT removed`, [u.id, tid]))[0];
    if (mine) { await q(`UPDATE posts SET removed = TRUE WHERE id = $1`, [mine.id]); return send(res, 200, { going: false }); }
    const e = townEvents().find(x => x.id === tid); if (!e) return fail(res, 404, 'That event is over or no longer listed.');
    if (e.cancelled) return fail(res, 409, 'The organizer cancelled this event. Check the original listing for updates.');
    const visibility = ['public', 'selected'].includes(b.visibility) ? b.visibility : 'friends', start = new Date(e.start), end = new Date(e.end || e.start);
    let recipients = [];
    if (visibility === 'selected') {
      recipients = [...new Set((Array.isArray(b.recipientIds) ? b.recipientIds : []).map(Number))];
      const friends = new Set(await friendIds(u.id)), blocked = await blockedEither(u.id);
      if (!recipients.length || recipients.length > 100 || recipients.some(id => !Number.isInteger(id) || !friends.has(id) || blocked.has(id))) return fail(res, 400, 'Choose between 1 and 100 of your friends.');
    }
    const r = (await q(`INSERT INTO posts (user_id, kind, title, body, place_label, x, y, at_home, visibility, starts_at, ends_at, town_id) VALUES ($1, 'event', $2, $3, $4, $5, $6, FALSE, $7, $8, $9, $10) RETURNING id`,
      [u.id, e.title.slice(0, 80), str(b.note, 300), (e.place || e.title).slice(0, 60), e.x, e.y, visibility, start, end > start ? end : new Date(+start + 2 * 3600e3), tid]))[0];
    await q(`INSERT INTO rsvps VALUES ($1, $2) ON CONFLICT DO NOTHING`, [r.id, u.id]);
    if (recipients.length) await q(`INSERT INTO post_recipients(post_id,user_id) SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [r.id, recipients]);
    const who = visibility === 'public' ? (await q(`SELECT id FROM users WHERE NOT banned`)).map(r2 => r2.id) : visibility === 'selected' ? recipients : await friendIds(u.id);
    fire(who, { pref: visibility==='selected'?'invites':'events', actor: u.id, hood: e.x != null ? hoodAt(e.x, e.y) : null, title: `${u.display_name} is going: ${e.title}`, body: `${whenTxt(start)}${e.place ? ' · ' + e.place : ''} · tap to join`, link: { post: r.id } });
    return send(res, 200, { going: true, id: r.id });
  }
  if (url.startsWith('/api/people') && m === 'GET') {
    if (limited(req, 'search', 30)) return fail(res, 429, 'Slow down a little.');
    const sp = new URL('http://x' + req.url).searchParams, term = str(sp.get('q'), 40).toLowerCase().replace(/[%_\\]/g, '');
    // each filter takes several values (matches any of them); different filters must all match
    const many = (v, ok, sep = ',') => [...new Set(String(v || '').split(sep).filter(ok))].slice(0, 30);
    const hoods = many(str(sp.get('hood'), 1200), h => h && h.length <= 40, '|'), kids = many(sp.get('kid'), k => KID_BANDS.includes(k)), ints = many(sp.get('interest'), tagOk(INTERESTS)), opens = many(sp.get('open'), tagOk(OPEN_TO));
    const schools = many(sp.get('school'), tagOk(SCHOOLS)), acts = many(sp.get('act'), tagOk(ACTIVITIES));
    const PER = 20, pageN = Math.max(1, Math.min(500, parseInt(sp.get('page')) || 1));
    const anyOf = (list, have) => { if (!list.length) return true; const h = arr(have).map(k => String(k).toLowerCase()); return list.some(k => h.includes(k.toLowerCase())); };
    const blocked = await blockedEither(u.id), fids = new Set(await friendIds(u.id));
    // the search box matches names and neighborhoods, plus tags, "about" and prompt answers on profiles you're allowed to see
    const words = term.length >= 2 ? term.replace(/[~-]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const hay = r => [r.display_name, r.hood, ...(r.open ? [r.about, ...arr(r.interests), ...arr(r.open_to), ...arr(r.schools), ...arr(r.activities), ...Object.values(obj(r.prompts))] : [])].join(' | ').toLowerCase().replace(/[~-]/g, ' ');
    // filters on profile details only match people who show those details to members (or are already friends)
    const rows = (await q(`SELECT x.id, x.display_name, x.avatar, x.interests, x.open_to, x.about, x.prompts, x.profile_vis, x.also_hoods, coalesce(x.primary_hood,h.hood) AS hood, h.kids, h.schools, h.activities FROM users x LEFT JOIN households h ON h.id = x.household_id
      WHERE x.discoverable AND NOT x.banned AND x.id <> $1 AND (cardinality($2::text[]) = 0 OR coalesce(x.primary_hood,h.hood) = ANY($2::text[]))
      ORDER BY (coalesce(x.primary_hood,h.hood) = $3) DESC NULLS LAST,lower(x.display_name), x.id LIMIT 5000`, [u.id, hoods, u.primary_hood||null]))
      .filter(r => !blocked.has(r.id)).map(r => ({ ...r, open: r.profile_vis === 'members' || fids.has(r.id) }))
      .filter(r => !words || hay(r).includes(words))
      .filter(r => (!kids.length || (r.open && anyOf(kids, r.kids))) && (!ints.length || (r.open && anyOf(ints, r.interests))) && (!opens.length || (r.open && anyOf(opens, r.open_to)))
        && (!schools.length || (r.open && anyOf(schools, r.schools))) && (!acts.length || (r.open && anyOf(acts, r.activities))));
    const total = rows.length, pages = Math.max(1, Math.ceil(total / PER)), page = Math.min(pageN, pages), slice = rows.slice((page - 1) * PER, page * PER);
    const fr = await q(`SELECT a, b, status, requested_by FROM friendships WHERE a = $1 OR b = $1`, [u.id]);
    const st = new Map(fr.map(r => [r.a === u.id ? r.b : r.a, r.status === 'accepted' ? 'friends' : r.requested_by === u.id ? 'requested' : 'wants-you']));
    return send(res, 200, { total, page, pages, people: slice.map(r => ({ id: r.id, name: r.display_name, avatar: r.avatar, hood: r.hood, status: st.get(r.id) || 'none',
      ...(r.open ? crewOut(r) : {}) })) });
  }
  if (url === '/api/friends' && m === 'GET') {
    const rows = await q(`SELECT f.status, f.requested_by, f.introduction, x.id, x.display_name, x.avatar, x.household_id, x.interests, x.open_to, x.about, x.prompts, coalesce(x.primary_hood,h.hood) AS hood, h.kids, h.schools, h.activities
      FROM friendships f JOIN users x ON x.id = CASE WHEN f.a = $1 THEN f.b ELSE f.a END LEFT JOIN households h ON h.id = x.household_id
      WHERE (f.a = $1 OR f.b = $1) AND NOT x.banned ORDER BY x.display_name`, [u.id]);
    const out = { friends: [], incoming: [], outgoing: [] };
    for (const r of rows) { const base = { id: r.id, name: r.display_name, avatar: r.avatar, hood: r.hood };
      if (r.status === 'accepted') { const sameHouse = r.household_id && r.household_id === u.household_id;
        out.friends.push({ ...base, household: !!sameHouse, home: null, ...crewOut(r) }); }
      else (r.requested_by === u.id ? out.outgoing : out.incoming).push({...base,introduction:r.introduction}); }
    return send(res, 200, out);
  }
  if (url === '/api/friends/request' && m === 'POST') {
    if(limited(req,'introduce-'+u.id,15))return fail(res,429,'Try again in a minute.');
    const b = await body(req), other = +b.userId; if (!other || other === u.id) return fail(res, 400, 'Pick someone else.');
    if ((await blockedEither(u.id)).has(other)) return fail(res, 404, 'That dad is not discoverable.');
    const t = (await q(`SELECT id, discoverable FROM users WHERE id = $1 AND NOT banned`, [other]))[0];
    const [a, c] = pair(u.id, other), ex = (await q(`SELECT * FROM friendships WHERE a = $1 AND b = $2`, [a, c]))[0];
    if (ex && ex.status === 'pending' && ex.requested_by !== u.id) { await q(`UPDATE friendships SET status = 'accepted' WHERE a = $1 AND b = $2`, [a, c]); fire([other], { pref: 'friends', actor: u.id, title: `${u.display_name} accepted your friend request`, link: { tab: 'friends' } }); }
    else if (!ex) { if (!t || !t.discoverable) return fail(res, 404, 'That dad is not discoverable.'); await q(`INSERT INTO friendships (a, b, requested_by, introduction) VALUES ($1, $2, $3, $4)`, [a, c, u.id, str(b.introduction,200)]); fire([other], { pref: 'friends', actor: u.id, title: `${u.display_name} sent you a friend request`, link: { tab: 'friends' }, group: 'freq:' + u.id }); }
    return send(res, 200, { ok: true });
  }
  if (url === '/api/friends/respond' && m === 'POST') {
    const b = await body(req), [a, c] = pair(u.id, +b.userId);
    if (b.accept) { const ok = await q(`UPDATE friendships SET status = 'accepted' WHERE a = $1 AND b = $2 AND requested_by <> $3 AND status = 'pending' RETURNING 1`, [a, c, u.id]);
      if (ok.length) fire([+b.userId], { pref: 'friends', actor: u.id, title: `${u.display_name} accepted your friend request`, link: { tab: 'friends' } }); }
    else await q(`DELETE FROM friendships WHERE a = $1 AND b = $2 AND status = 'pending'`, [a, c]);
    return send(res, 200, { ok: true });
  }
  if (url === '/api/friends/remove' && m === 'POST') { const [a, c] = pair(u.id, +(await body(req)).userId); await q(`DELETE FROM friendships WHERE a = $1 AND b = $2`, [a, c]); return send(res, 200, { ok: true }); }
  if(url==='/api/blocks' && m==='GET')return send(res,200,{people:await q('SELECT x.id,x.display_name AS name FROM blocks b JOIN users x ON x.id=b.blocked WHERE b.blocker=$1 ORDER BY x.display_name',[u.id])});
  if(url==='/api/block' && m==='DELETE'){
    await q('DELETE FROM blocks WHERE blocker=$1 AND blocked=$2',[u.id,+(await body(req)).userId]);
    return send(res,200,{ok:true});
  }
  if (url === '/api/block' && m === 'POST') { const other = +(await body(req)).userId; if (!other || other === u.id) return fail(res, 400, 'Pick someone else.'); const [a, c] = pair(u.id, other); await q(`INSERT INTO blocks VALUES ($1, $2) ON CONFLICT DO NOTHING`, [u.id, other]); await q(`DELETE FROM friendships WHERE a = $1 AND b = $2`, [a, c]); return send(res, 200, { ok: true }); }

  if (url === '/api/invites/email' && m === 'POST') {
    if (!EMAIL_ENABLED) return fail(res, 503, 'Email invites are not set up yet. Share the link instead.');
    if (limited(req, 'inv-mail-' + u.id, 10)) return fail(res, 429, 'That is a lot of invites at once. Try again in a minute.');
    const b = await body(req), email = str(b.email, 200).toLowerCase(), note = str(b.note, 300), forHouse = !!b.household;
    if (!validEmail(email)) return fail(res, 400, 'That doesn\'t look like an email address.');
    const existing = (await q(`SELECT id FROM users WHERE lower(email) = $1`, [email]))[0];
    if (existing && !forHouse) return fail(res, 400, 'They\'re already a member. Find them under Find dads, or ask them to make themselves findable.');
    let hid = null;
    if (forHouse) { hid = u.household_id; if (!hid) { hid = (await q(`INSERT INTO households DEFAULT VALUES RETURNING id`))[0].id; await q(`UPDATE users SET household_id = $1 WHERE id = $2`, [hid, u.id]); }
      if ((await q(`SELECT count(*)::int AS n FROM users WHERE household_id = $1`, [hid]))[0].n >= HOUSEHOLD_MAX) return fail(res, 400, 'Your household is full.'); }
    const code = randomBytes(9).toString('base64url');
    await q(`INSERT INTO invites (code, created_by, household_id, email, max_uses, expires_at) VALUES ($1, $2, $3, $4, 1, now() + interval '${forHouse ? 3 : 14} days')`, [code, u.id, hid, email]);
    const origin = process.env.APP_URL || `${secure(req) ? 'https' : 'http'}://${req.headers.host}`, link = `${origin}/?invite=${code}`;
    const who = escHtml(u.display_name);
    await sendEmail({ to: email, subject: forHouse ? `${u.display_name} added you to their household on ${APP_NAME}` : `${u.display_name} invited you to ${APP_NAME}`,
      text: `${u.display_name} invited you to ${APP_NAME}${forHouse ? ' as part of their household' : ''}.${note ? '\n\n"' + note + '"' : ''}\n\nJoin here: ${link}\n\nThis invite works once.`,
      html: emailShell(forHouse ? `Join ${who}'s household` : `${who} invited you`, `<p style="font-size:15px;line-height:1.5">${forHouse ? `${who} wants you on their household on ${escHtml(APP_NAME)}, so you share one home on the map and see each other's plans.` : `${escHtml(APP_NAME)} is a private map of Mt. Lebanon for local dads: walking routes, parks, and "join me" meetups with friends.`}</p>${note ? `<blockquote style="margin:12px 0;padding:10px 14px;background:#fff;border-radius:8px;font-style:italic">${escHtml(note)}</blockquote>` : ''}<p><a href="${link}" style="display:inline-block;background:#1f2a44;color:#f3ecdd;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:999px">${forHouse ? 'Join the household' : 'Accept the invite'}</a></p>`) });
    return send(res, 200, { ok: true });
  }
  if (url === '/api/stats' && m === 'GET') {
    const rows = await q(`SELECT h.id, h.hood, h.kids, (SELECT count(*)::int FROM users x WHERE x.household_id = h.id AND NOT x.banned) AS members FROM households h WHERE h.hood IS NOT NULL`);
    const by = new Map(); let households = 0, members = 0;
    for (const r of rows) { if (!r.members) continue; households++; members += r.members; const s2 = by.get(r.hood) || { households: 0, members: 0, kids: {} }; s2.households++; s2.members += r.members;
      for (const k of arr(r.kids)) s2.kids[k] = (s2.kids[k] || 0) + 1; by.set(r.hood, s2); }
    const floor = n => n >= STAT_FLOOR ? n : 0; // 0 = "fewer than 3"
    const hoods = {}; for (const [hn, s2] of by) { const kids = {}; for (const k in s2.kids) if (s2.kids[k] >= STAT_FLOOR) kids[k] = s2.kids[k]; hoods[hn] = { households: floor(s2.households), members: floor(s2.members), kids }; }
    const all = (await q(`SELECT count(*)::int AS n FROM users WHERE NOT banned`))[0].n;
    return send(res, 200, { floor: STAT_FLOOR, total: { members: all, households: floor(households) }, hoods });
  }
  if (url.startsWith('/api/images') && m === 'POST') {
    if (limited(req, 'img-' + u.id, 30)) return fail(res, 429, 'Too many photos at once. Wait a minute.');
    const kindQ = new URL('http://x' + req.url).searchParams.get('kind'), kind = ['avatar', 'dm', 'bug'].includes(kindQ) ? kindQ : 'board';
    if (!/^image\/jpeg/.test(req.headers['content-type'] || '')) return fail(res, 400, 'Photos must be sent as JPEG.');
    if ((await q(`SELECT count(*)::int AS n FROM images WHERE user_id = $1`, [u.id]))[0].n >= IMG_QUOTA) return fail(res, 400, 'You\'ve reached the photo limit. Remove some old posts first.');
    const chunks = []; let n = 0; for await (const ch of req) { n += ch.length; if (n > IMG_MAX_BYTES) return fail(res, 413, 'That photo is too large.'); chunks.push(ch); }
    const clean = stripJpeg(Buffer.concat(chunks)); if (!clean) return fail(res, 400, 'That file isn\'t a photo we can use.');
    const id = randomBytes(16).toString('hex');
    await writeFile(imgPath(id), clean);
    await q(`INSERT INTO images (id, user_id, kind, bytes) VALUES ($1, $2, $3, $4)`, [id, u.id, kind, clean.length]);
    return send(res, 200, { id, url: '/img/' + id });
  }
  // "Send to dads": an event or plan sent to picked friends as a message card, with a notification
  if (url === '/api/share' && m === 'POST') {
    if (limited(req, 'share-' + u.id, 15)) return fail(res, 429, 'Slow down a little.');
    const b = await body(req), note = String(b.note ?? '').replace(/\r/g, '').trim().slice(0, 500);
    const ids = [...new Set((Array.isArray(b.userIds) ? b.userIds : []).map(Number))];
    if (!ids.length || ids.length > 20) return fail(res, 400, 'Pick between 1 and 20 friends.');
    const friends = new Set(await friendIds(u.id)), blocked = await blockedEither(u.id);
    const people = await q(`SELECT id, display_name FROM users WHERE id = ANY($1::int[]) AND NOT banned`, [ids]);
    if (people.length !== ids.length || ids.some(id => !friends.has(id) || blocked.has(id))) return fail(res, 400, 'You can send to your friends only.');
    let share;
    if (b.kind === 'town') {
      const e = townEvents().find(x => x.id === String(b.id)); if (!e) return fail(res, 404, 'That event is over or no longer listed.');
      share = { kind: 'town', id: e.id, title: e.title, start: e.start, end: e.end || e.start, allDay: !!e.allDay, place: e.place || '' };
    } else if (b.kind === 'post') {
      const p = await visiblePost(+b.id, u.id); if (!p || p.cancelled || +new Date(p.ends_at) < Date.now()) return fail(res, 404, 'That plan is over or no longer available.');
      const canSee = new Set((await q(`SELECT x.id FROM users x JOIN posts p ON p.id = $2 WHERE x.id = ANY($1::int[]) AND ${postAccess('p', 'x.id')}`, [ids, p.id])).map(r => r.id));
      const missing = ids.filter(id => !canSee.has(id));
      if(b.invite===true){
        if(p.user_id!==u.id)return fail(res,403,'Only the host can invite someone.');
        if(missing.length && p.visibility!=='selected')return fail(res,403,'Some dads cannot see this plan. Review the audience first.');
        const invited=await q(`INSERT INTO post_recipients(post_id,user_id)
          SELECT p.id,x.id FROM posts p CROSS JOIN users x WHERE p.id=$1 AND p.user_id=$2 AND NOT p.cancelled AND p.ends_at>now()
          AND x.id=ANY($3::int[]) AND NOT EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=x.id)
          AND (p.visibility='selected' OR (${postAccess('p','x.id')})) ON CONFLICT DO NOTHING RETURNING user_id`,[p.id,u.id,ids]);
        if(!invited.length)return fail(res,409,'These friends already have an invitation or are going.');
        fire(invited.map(r=>r.user_id),{pref:'invites',actor:u.id,title:`${u.display_name} invited you to ${p.title}`,body:whenTxt(p.starts_at),link:{post:p.id}});
        return send(res,200,{ok:true,sent:invited.length});
      }
      if(missing.length)return fail(res,403,'One or more friends cannot see this plan. Ask the host to invite them.');
      share = { kind: 'post', id: p.id, title: p.title, start: p.starts_at, end: p.ends_at, allDay: false, place: p.place_label || '', townId: p.town_id || null };
    } else return fail(res, 400, 'Choose an event or plan to send.');
    for (const rid of ids) {
      const [a, c] = pair(u.id, rid);
      const convo = (await q(`INSERT INTO convos (a, b) VALUES ($1, $2) ON CONFLICT (a, b) DO UPDATE SET last_at = now() RETURNING id`, [a, c]))[0];
      const msg = (await q(`INSERT INTO messages (convo_id, sender, body, share) VALUES ($1, $2, $3, $4) RETURNING id`, [convo.id, u.id, note, JSON.stringify(share)]))[0];
      await q(`UPDATE convos SET last_at = now() WHERE id = $1`, [convo.id]);
      await q(`INSERT INTO convo_reads (convo_id, user_id, read_id) VALUES ($1, $2, $3) ON CONFLICT (convo_id, user_id) DO UPDATE SET read_id = $3`, [convo.id, u.id, msg.id]);
      fire([rid], { pref: 'dm', actor: u.id, title: `${u.display_name} sent you ${share.title}`, body: note || `${whenTxt(new Date(share.start))}${share.place ? ' · ' + share.place : ''}`, link: { dm: convo.id }, group: 'dm:' + convo.id });
    }
    return send(res, 200, { ok: true, sent: ids.length });
  }
  // ---- direct messages ----
  if (url.startsWith('/api/dm')) {
    const blocked = await blockedEither(u.id);
    const myConvo = async id => (await q(`SELECT * FROM convos WHERE id = $1 AND (a = $2 OR b = $2)`, [id, u.id]))[0];
    const other = c => c.a === u.id ? c.b : c.a;
    if (url === '/api/dm' && m === 'GET') {
      const offset=Math.max(0,Math.min(10000,parseInt(new URL('http://x'+req.url).searchParams.get('offset'))||0));
      const rows = await q(`SELECT c.*, x.id AS oid, x.display_name, x.avatar, x.banned,
          (SELECT coalesce(nullif(body, ''), CASE WHEN share IS NOT NULL THEN 'Sent: ' || (share->>'title') END) FROM messages WHERE convo_id = c.id ORDER BY id DESC LIMIT 1) AS last_body, (SELECT sender FROM messages WHERE convo_id = c.id ORDER BY id DESC LIMIT 1) AS last_sender,
          (SELECT count(*)::int FROM messages mm WHERE mm.convo_id = c.id AND mm.sender <> $1 AND mm.id > coalesce((SELECT read_id FROM convo_reads r WHERE r.convo_id = c.id AND r.user_id = $1), 0)) AS unread,
          (SELECT t.title FROM threads t WHERE t.id=c.thread_id AND ${threadAccess('t','$1')}) AS about
        FROM convos c JOIN users x ON x.id = CASE WHEN c.a = $1 THEN c.b ELSE c.a END WHERE (c.a = $1 OR c.b = $1) AND EXISTS (SELECT 1 FROM messages WHERE convo_id = c.id) AND NOT x.banned AND NOT(x.id=ANY($2::int[])) ORDER BY c.last_at DESC,c.id DESC LIMIT 101 OFFSET $3`, [u.id,[...blocked],offset]);
      return send(res, 200, { hasMore:rows.length>100,nextOffset:rows.length>100?offset+100:null,convos: rows.slice(0,100).filter(r => !r.banned && !blocked.has(r.oid)).map(r => ({ id: r.id, with: { id: r.oid, name: r.display_name, avatar: r.avatar }, about: r.about, lastAt: r.last_at, last: r.last_body ? (r.last_sender === u.id ? 'You: ' : '') + r.last_body.slice(0, 80) : '📷 Photo', unread: r.unread })) });
    }
    if (url === '/api/dm/unread' && m === 'GET') {
      const r = (await q(`SELECT count(*)::int AS n FROM messages mm JOIN convos c ON c.id = mm.convo_id WHERE (c.a = $1 OR c.b = $1) AND mm.sender <> $1 AND NOT (mm.sender = ANY($2::int[]))
        AND mm.id > coalesce((SELECT read_id FROM convo_reads r WHERE r.convo_id = c.id AND r.user_id = $1), 0)`, [u.id, [...blocked]]))[0];
      return send(res, 200, { unread: r.n });
    }
    if (url === '/api/dm/start' && m === 'POST') {
      const b = await body(req), oid = +b.userId, tid = +b.threadId || null;
      if (!oid || oid === u.id) return fail(res, 400, 'Pick someone else.');
      const t = (await q(`SELECT id, banned FROM users WHERE id = $1`, [oid]))[0]; if (!t || t.banned || blocked.has(oid)) return fail(res, 404, 'You can\'t message this person.');
      const [a, c] = pair(u.id, oid), existing = (await q(`SELECT id FROM convos WHERE a = $1 AND b = $2`, [a, c]))[0];
      if (existing) return send(res, 200, { id: existing.id });
      // allowed: friends, or about a board post one of you wrote that the other can see
      const friends = (await friendIds(u.id)).includes(oid);
      let ok = friends;
      if (!ok && tid) { const th = (await q(`SELECT user_id, visibility, removed FROM threads WHERE id = $1`, [tid]))[0];
        ok = !!th && !th.removed && (th.user_id === oid || th.user_id === u.id) && (th.visibility === 'members' || (await friendIds(th.user_id)).includes(th.user_id === oid ? u.id : oid)); }
      if (!ok) return fail(res, 403, 'You can message friends, or someone about their Board post.');
      const r = (await q(`INSERT INTO convos (a, b, thread_id) VALUES ($1, $2, $3) ON CONFLICT (a, b) DO UPDATE SET a = EXCLUDED.a RETURNING id`, [a, c, tid]))[0];
      return send(res, 200, { id: r.id });
    }
    let dm;
    if ((dm = /^\/api\/dm\/(\d+)$/.exec(url))) {
      const c = await myConvo(+dm[1]); if (!c) return fail(res, 404, 'Conversation not found.');
      const oid = other(c), ou = (await q(`SELECT id, display_name, avatar, banned FROM users WHERE id = $1`, [oid]))[0];
      if (m === 'GET') {
        const before=Math.max(0,parseInt(new URL('http://x'+req.url).searchParams.get('before'))||0);
        const page=await q(`SELECT id,sender,body,share,created_at FROM messages WHERE convo_id=$1 AND ($2::int=0 OR id<$2) ORDER BY id DESC LIMIT 101`,[c.id,before]); const hasMore=page.length>100, msgs=page.slice(0,100).reverse();
        const imgs = msgs.length ? await q(`SELECT id, message_id FROM images WHERE message_id = ANY($1::int[])`, [msgs.map(x => x.id)]) : [];
        const last = msgs.length ? msgs[msgs.length - 1].id : 0;
        await q(`INSERT INTO convo_reads (convo_id, user_id, read_id) VALUES ($1, $2, $3) ON CONFLICT (convo_id, user_id) DO UPDATE SET read_id = GREATEST(convo_reads.read_id, $3)`, [c.id, u.id, last]);
        const theirRead = (await q(`SELECT read_id FROM convo_reads WHERE convo_id = $1 AND user_id = $2`, [c.id, oid]))[0]?.read_id || 0;
        return send(res, 200, { id: c.id, hasMore,nextBefore:hasMore?msgs[0].id:null, with: { id: oid, name: ou?.display_name || 'Former member', avatar: ou?.avatar || null }, blocked: blocked.has(oid) || !!ou?.banned,
          about: c.thread_id ? await visibleThread(c.thread_id,u.id) : null, theirRead,
          messages: msgs.map(x => ({ id: x.id, mine: x.sender === u.id, body: x.body, at: x.created_at, share: x.share || null, images: imgs.filter(i => i.message_id === x.id).map(i => '/img/' + i.id) })) });
      }
      if (m === 'POST') {
        if (blocked.has(oid) || !ou || ou.banned) return fail(res, 403, 'You can\'t message this person.');
        if (limited(req, 'dm-' + u.id, 30)) return fail(res, 429, 'Slow down a little.');
        const b = await body(req), text = String(b.body ?? '').replace(/\r/g, '').slice(0, 2000).trim(), imgs = (Array.isArray(b.images) ? b.images : []).map(String).slice(0, 4);
        if (!text && !imgs.length) return fail(res, 400, 'Write something first.');
        const r = (await q(`INSERT INTO messages (convo_id, sender, body) VALUES ($1, $2, $3) RETURNING id`, [c.id, u.id, text]))[0];
        if (imgs.length) await q(`UPDATE images SET message_id = $1 WHERE id = ANY($2::text[]) AND user_id = $3 AND kind = 'dm' AND message_id IS NULL`, [r.id, imgs, u.id]);
        await q(`UPDATE convos SET last_at = now() WHERE id = $1`, [c.id]);
        await q(`INSERT INTO convo_reads (convo_id, user_id, read_id) VALUES ($1, $2, $3) ON CONFLICT (convo_id, user_id) DO UPDATE SET read_id = $3`, [c.id, u.id, r.id]);
        fire([oid], { pref: 'dm', actor: u.id, title: u.display_name, body: text || '📷 Photo', link: { dm: c.id }, group: 'dm:' + c.id });
        return send(res, 200, { id: r.id });
      }
    }
    if ((dm = /^\/api\/dm\/messages\/(\d+)\/report$/.exec(url)) && m === 'POST') {
      // only the recipient can report, and the organizer then sees just that one message
      const msg = (await q(`SELECT mm.* FROM messages mm JOIN convos c ON c.id = mm.convo_id WHERE mm.id = $1 AND (c.a = $2 OR c.b = $2) AND mm.sender <> $2`, [+dm[1], u.id]))[0];
      if (!msg) return fail(res, 404, 'Message not found.');
      await q(`INSERT INTO reports (reporter, user_id, message_id, message_text, reason) VALUES ($1, $2, $3, $4, 'Reported message')`, [u.id, msg.sender, msg.id, msg.body.slice(0, 500)]);
      return send(res, 200, { ok: true });
    }
    return fail(res, 404, 'Not found.');
  }

  // ---- notifications ----
  if (url === '/api/notifications' && m === 'GET') {
    const recent = await q(`SELECT id,link,kind FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 60`, [u.id]);
    const stale = [];
    for (const n of recent) {
      const link = obj(n.link);
      if ((link.post && !await canReceivePlan(link, u.id, n.kind)) || (link.thread && !await visibleThread(+link.thread, u.id))) stale.push(n.id);
    }
    if (stale.length) await q(`DELETE FROM notifications WHERE user_id=$1 AND id = ANY($2::int[])`, [u.id, stale]);
    const rows = await q(`SELECT n.*, x.display_name, x.avatar FROM notifications n LEFT JOIN users x ON x.id = n.actor_id WHERE n.user_id = $1 ORDER BY n.created_at DESC LIMIT 60`, [u.id]);
    return send(res, 200, { unread: rows.filter(r => !r.read).length, items: rows.map(r => { let link = {}; try { link = JSON.parse(r.link); } catch {}
      return { id: r.id, kind: r.kind, title: r.title, body: r.body, link, at: r.created_at, read: r.read, actor: r.actor_id ? { name: r.display_name, avatar: r.avatar } : null }; }) });
  }
  if (url === '/api/notifications/unread' && m === 'GET') return send(res, 200, { unread: (await q(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND NOT read`, [u.id]))[0].n });
  if (url === '/api/notifications/read' && m === 'POST') { const b = await body(req), ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Boolean).slice(0, 100) : [], val = !b.unread;
    if (b.all) await q(`UPDATE notifications SET read = $2 WHERE user_id = $1 AND read != $2`, [u.id, val]); else if (ids.length) await q(`UPDATE notifications SET read = $3 WHERE user_id = $1 AND id = ANY($2::int[])`, [u.id, ids, val]);
    return send(res, 200, { ok: true }); }
  if (url === '/api/notifications/clear' && m === 'POST') { const b = await body(req), ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Boolean).slice(0, 100) : [];
    let rows = [];
    if (b.readOnly) rows = await q(`DELETE FROM notifications WHERE user_id = $1 AND read RETURNING id`, [u.id]);
    else if (b.all) rows = await q(`DELETE FROM notifications WHERE user_id = $1 RETURNING id`, [u.id]);
    else if (ids.length) rows = await q(`DELETE FROM notifications WHERE user_id = $1 AND id = ANY($2::int[]) RETURNING id`, [u.id, ids]);
    return send(res, 200, { ok: true, deleted: rows.length }); }
  if (url === '/api/notifications/settings') {
    if (m === 'PATCH') { const b = await body(req), cur = prefsOf(u.notif_prefs); for (const [k, d] of Object.entries(PREF_DEFAULTS)) { const v = b.prefs?.[k]; if (validPref(k,v)) cur[k] = v; }
      await q(`UPDATE users SET notif_prefs = $1 WHERE id = $2`, [JSON.stringify(cur), u.id]); u.notif_prefs = JSON.stringify(cur); }
    return send(res, 200, { prefs: prefsOf(u.notif_prefs), pushKey: VAPID_PUBLIC, devices: (await q(`SELECT count(*)::int AS n FROM push_subs WHERE user_id = $1`, [u.id]))[0].n });
  }
  if (url === '/api/push/subscribe' && m === 'POST') {
    if (limited(req, 'pushsub-' + u.id, 10)) return fail(res, 429, 'Slow down.');
    const b = await body(req), ep = str(b.endpoint, 1000), p256dh = str(b.keys?.p256dh, 200), auth = str(b.keys?.auth, 100);
    let okUrl = false; try { okUrl = new URL(ep).protocol === 'https:'; } catch {}
    if (!okUrl || !p256dh || !auth) return fail(res, 400, 'That device can\'t receive alerts.');
    // one device belongs to whoever signed in on it last
    await q(`INSERT INTO push_subs (endpoint, user_id, p256dh, auth) VALUES ($1, $2, $3, $4) ON CONFLICT (endpoint) DO UPDATE SET user_id = $2, p256dh = $3, auth = $4`, [ep, u.id, p256dh, auth]);
    if ((await q(`SELECT count(*)::int AS n FROM push_subs WHERE user_id = $1`, [u.id]))[0].n > 10) await q(`DELETE FROM push_subs WHERE endpoint IN (SELECT endpoint FROM push_subs WHERE user_id = $1 ORDER BY created_at LIMIT 1)`, [u.id]);
    return send(res, 200, { ok: true });
  }
  if (url === '/api/push/unsubscribe' && m === 'POST') { await q(`DELETE FROM push_subs WHERE endpoint = $1 AND user_id = $2`, [str((await body(req)).endpoint, 1000), u.id]); return send(res, 200, { ok: true }); }
  if (url === '/api/push/test' && m === 'POST') {
    if (limited(req, 'pushtest-' + u.id, 3)) return fail(res, 429, 'Slow down.');
    await pushTo(u.id, { title: 'Lebo Dads alerts are on', body: 'This is what an alert looks like. 👋', url: '/#go=' + encodeURIComponent('{"tab":"notifs"}') }); return send(res, 200, { ok: true });
  }
  // ---- bug reports: private between the reporter and the organizer ----
  if (url.startsWith('/api/bugs')) {
    const BSTAT = ['new', 'looking', 'fixed', 'cant-repro'];
    const out = async rows => { const imgs = rows.length ? await q(`SELECT id, bug_id FROM images WHERE bug_id = ANY($1::int[])`, [rows.map(r => r.id)]) : [];
      return rows.map(r => ({ id: r.id, title: r.title, body: r.body, status: r.status, note: r.organizer_note, mine: r.user_id === u.id, by: r.display_name || 'Former member', createdAt: r.created_at, updatedAt: r.updated_at,
        images: imgs.filter(i => i.bug_id === r.id).map(i => '/img/' + i.id), ...(u.is_admin ? { device: r.device, errors: r.errors } : {}) })); };
    if (url === '/api/bugs' && m === 'GET') {
      const mine = await q(`SELECT b.*, x.display_name FROM bugs b LEFT JOIN users x ON x.id = b.user_id WHERE b.user_id = $1 ORDER BY b.created_at DESC LIMIT 100`, [u.id]);
      const all = u.is_admin ? await q(`SELECT b.*, x.display_name FROM bugs b LEFT JOIN users x ON x.id = b.user_id ORDER BY (b.status IN ('new', 'looking')) DESC, b.created_at DESC LIMIT 300`) : null;
      return send(res, 200, { mine: await out(mine), ...(all ? { all: await out(all), open: all.filter(r => r.status === 'new').length } : {}) });
    }
    if (url === '/api/bugs' && m === 'POST') {
      if (limited(req, 'bug-' + u.id, 5)) return fail(res, 429, 'That is a lot of reports at once. Try again in a minute.');
      const b = await body(req), title = str(b.title, 120), text = str(b.body, 3000);
      if (!title && !text) return fail(res, 400, 'Say what went wrong.');
      const dev = b.device && typeof b.device === 'object' ? Object.fromEntries(Object.entries(b.device).slice(0, 12).map(([k, v]) => [str(k, 20), str(String(v), 300)])) : null;
      const errs = Array.isArray(b.errors) ? b.errors.slice(0, 10).map(e => str(String(e), 400)).filter(Boolean) : [];
      const r = (await q(`INSERT INTO bugs (user_id, title, body, device, errors) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [u.id, title || text.slice(0, 80), text, dev ? JSON.stringify(dev) : '', errs.join('\n')]))[0];
      const imgs = Array.isArray(b.images) ? b.images.slice(0, 3).map(String) : [];
      if (imgs.length) await q(`UPDATE images SET bug_id = $1 WHERE id = ANY($2::text[]) AND user_id = $3 AND kind = 'bug' AND bug_id IS NULL`, [r.id, imgs, u.id]);
      return send(res, 200, { id: r.id });
    }
    let bm;
    if ((bm = /^\/api\/bugs\/(\d+)$/.exec(url))) {
      const id = +bm[1], bug = (await q(`SELECT * FROM bugs WHERE id = $1`, [id]))[0]; if (!bug || (bug.user_id !== u.id && !u.is_admin)) return fail(res, 404, 'Not found.');
      if (m === 'PATCH') { if (!u.is_admin) return fail(res, 403, 'Only the organizer can change the status.'); const b = await body(req);
        if ('status' in b && BSTAT.includes(b.status)) await q(`UPDATE bugs SET status = $1, updated_at = now() WHERE id = $2`, [b.status, id]);
        if ('note' in b) await q(`UPDATE bugs SET organizer_note = $1, updated_at = now() WHERE id = $2`, [str(b.note, 500), id]);
        if (('status' in b && b.status !== bug.status) || ('note' in b && str(b.note, 500) && str(b.note, 500) !== bug.organizer_note)) {
          const nb = (await q(`SELECT status, organizer_note FROM bugs WHERE id = $1`, [id]))[0], lab = { new: 'New', looking: 'Looking into it', fixed: 'Fixed', 'cant-repro': 'Couldn\'t reproduce' }[nb.status];
          fire([bug.user_id], { pref: 'updates', actor: u.id, title: `Your bug report "${bug.title}": ${lab}`, body: nb.organizer_note, link: { tab: 'bugs' }, group: 'bug:' + id }); }
        return send(res, 200, { ok: true }); }
      if (m === 'DELETE') { for (const r of await q(`DELETE FROM images WHERE bug_id = $1 RETURNING id`, [id])) await rmImg(r.id); await q(`DELETE FROM bugs WHERE id = $1`, [id]); return send(res, 200, { ok: true }); }
    }
    return fail(res, 404, 'Not found.');
  }
  // ---- ideas (feature requests) ----
  if (url.startsWith('/api/ideas')) {
    const STAT = ['new', 'planned', 'in-progress', 'done', 'not-planned'];
    if (url === '/api/ideas' && m === 'GET') {
      const rows = await q(`SELECT i.*, x.display_name, (SELECT count(*)::int FROM idea_votes v WHERE v.idea_id = i.id) AS votes, EXISTS (SELECT 1 FROM idea_votes v WHERE v.idea_id = i.id AND v.user_id = $1) AS voted
        FROM ideas i LEFT JOIN users x ON x.id = i.user_id WHERE NOT i.removed ORDER BY votes DESC, i.created_at DESC LIMIT 300`, [u.id]);
      return send(res, 200, { ideas: rows.map(r => ({ id: r.id, title: r.title, body: r.body, status: r.status, note: r.organizer_note, votes: r.votes, voted: r.voted, mine: r.user_id === u.id, by: r.display_name || 'Former member', createdAt: r.created_at })) });
    }
    if (url === '/api/ideas' && m === 'POST') {
      if (limited(req, 'idea-' + u.id, 5)) return fail(res, 429, 'That is a lot of ideas at once. Try again in a minute.');
      const b = await body(req), title = str(b.title, 100), text = String(b.body ?? '').replace(/\r/g, '').slice(0, 1500).trim();
      if (title.length < 4) return fail(res, 400, 'Give your idea a short title.');
      const r = (await q(`INSERT INTO ideas (user_id, title, body) VALUES ($1, $2, $3) RETURNING id`, [u.id, title, text]))[0];
      await q(`INSERT INTO idea_votes VALUES ($1, $2) ON CONFLICT DO NOTHING`, [r.id, u.id]);
      return send(res, 200, { id: r.id });
    }
    let im;
    if ((im = /^\/api\/ideas\/(\d+)\/vote$/.exec(url)) && m === 'POST') {
      const id = +im[1]; if (!(await q(`SELECT 1 FROM ideas WHERE id = $1 AND NOT removed`, [id])).length) return fail(res, 404, 'Not found.');
      const had = (await q(`DELETE FROM idea_votes WHERE idea_id = $1 AND user_id = $2 RETURNING 1`, [id, u.id])).length;
      if (!had) await q(`INSERT INTO idea_votes VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, u.id]);
      return send(res, 200, { voted: !had });
    }
    if ((im = /^\/api\/ideas\/(\d+)$/.exec(url))) {
      const id = +im[1], idea = (await q(`SELECT * FROM ideas WHERE id = $1`, [id]))[0]; if (!idea) return fail(res, 404, 'Not found.');
      if (m === 'PATCH') { if (!u.is_admin) return fail(res, 403, 'Only the organizer can change the status.'); const b = await body(req);
        if ('status' in b && STAT.includes(b.status) && b.status !== idea.status) { await q(`UPDATE ideas SET status = $1 WHERE id = $2`, [b.status, id]);
          const who = [idea.user_id, ...(await q(`SELECT user_id FROM idea_votes WHERE idea_id = $1`, [id])).map(r => r.user_id)];
          const lab = { new: 'back to New', planned: 'Planned', 'in-progress': 'In progress', done: 'Done', 'not-planned': 'Not planned' }[b.status];
          fire(who, { pref: 'updates', actor: u.id, title: `Idea update: "${idea.title}" is ${lab}`, body: idea.organizer_note || '', link: { tab: 'ideas' }, group: 'idea:' + id }); }
        if ('note' in b) await q(`UPDATE ideas SET organizer_note = $1 WHERE id = $2`, [str(b.note, 300), id]);
        return send(res, 200, { ok: true }); }
      if (m === 'DELETE') { if (idea.user_id !== u.id && !u.is_admin) return fail(res, 403, 'Only the person who suggested it can remove it.'); await q(`UPDATE ideas SET removed = TRUE WHERE id = $1`, [id]); return send(res, 200, { ok: true }); }
    }
    return fail(res, 404, 'Not found.');
  }

  // ---- board ----
  if (url.startsWith('/api/board')) {
    const fids = await friendIds(u.id), blocked = [...await blockedEither(u.id)];
    // a thread is visible if it's for all members, or it's yours, or the author is your friend; never from someone you blocked
    const VIS = `(t.post_id IS NULL OR EXISTS(SELECT 1 FROM posts p WHERE p.id=t.post_id AND ${postAccess('p','$1')})) AND NOT t.removed AND NOT x.banned AND (t.visibility = 'members' OR t.user_id = $1 OR ${areaAccess()} OR (t.visibility='friends' AND t.user_id = ANY($2::int[]))) AND NOT (t.user_id = ANY($3::int[]))`;
    const thOut = r => ({ id: r.id, cat: r.cat, title: r.title, body: r.body, hood: r.hood, visibility: r.visibility, status: r.status, createdAt: r.created_at, activeAt: r.active_at, editedAt:r.edited_at, postId:r.post_id || null,
      replies: r.replies, mine: r.user_id === u.id, author: { id: r.user_id, name: r.display_name, avatar: r.avatar }, unread: !!r.unread, thumb: r.thumb ? '/img/' + r.thumb : null });
    if (url === '/api/board' && m === 'GET') {
      const offset=Math.max(0,Math.min(10000,parseInt(new URL('http://x'+req.url).searchParams.get('offset'))||0));
      const sp = new URL('http://x' + req.url).searchParams, cat = BOARD_CATS.includes(sp.get('cat')) ? sp.get('cat') : '', hood = str(sp.get('hood'), 600), open = sp.get('open') === '1', term = str(sp.get('q'), 60).toLowerCase().replace(/[%_\\]/g, '');
      const rows = await q(`SELECT t.*, x.display_name, x.avatar, (SELECT count(*)::int FROM replies r WHERE r.thread_id = t.id AND NOT r.removed) AS replies, (SELECT i.id FROM images i WHERE i.thread_id = t.id AND i.reply_id IS NULL ORDER BY i.created_at LIMIT 1) AS thumb, (t.active_at > $7 AND (t.user_id <> $1 OR EXISTS (SELECT 1 FROM replies r2 WHERE r2.thread_id = t.id AND r2.user_id <> $1 AND r2.created_at > $7 AND NOT r2.removed))) AS unread
        FROM threads t JOIN users x ON x.id = t.user_id WHERE ${VIS} AND ($4 = '' OR t.cat = $4) AND ($5 = '' OR t.hood = ANY(string_to_array($5, '|'))) AND (NOT $6 OR t.status = 'open')
          AND ($8 = '' OR lower(t.title) LIKE $9 OR lower(t.body) LIKE $9) ORDER BY t.active_at DESC,t.id DESC LIMIT 101 OFFSET $10`, [u.id, fids, blocked, cat, hood, open, u.board_seen_at, term.length >= 2 ? term : '', `%${term}%`,offset]);
      return send(res, 200, { threads: rows.slice(0,100).map(thOut),hasMore:rows.length>100,nextOffset:rows.length>100?offset+100:null });
    }
    if (url === '/api/board/unread' && m === 'GET') {
      const r = (await q(`SELECT count(*)::int AS n FROM threads t JOIN users x ON x.id = t.user_id WHERE ${VIS} AND (t.active_at > $4 AND (t.user_id <> $1 OR EXISTS (SELECT 1 FROM replies r2 WHERE r2.thread_id = t.id AND r2.user_id <> $1 AND r2.created_at > $4 AND NOT r2.removed)))`, [u.id, fids, blocked, u.board_seen_at]))[0];
      return send(res, 200, { unread: r.n });
    }
    if (url === '/api/board/seen' && m === 'POST') { await q(`UPDATE users SET board_seen_at = now() WHERE id = $1`, [u.id]); return send(res, 200, { ok: true }); }
    if (url === '/api/board' && m === 'POST') {
      if (limited(req, 'thread-' + u.id, 5)) return fail(res, 429, 'That is a lot of posts. Try again in a minute.');
      const b = await body(req), cat = BOARD_CATS.includes(b.cat) ? b.cat : null, title = str(b.title, 100), text = String(b.body ?? '').replace(/\r/g, '').slice(0, 2000).trim();
      if (!cat) return fail(res, 400, 'Pick a category.'); if (title.length < 3) return fail(res, 400, 'Give it a short title.');
      const homeHood=u.primary_hood || (await household(u.household_id))?.hood || null,allowedHoods=[homeHood,...arr(u.also_hoods)].filter(Boolean);
      const hood=b.showHood===false?null:typeof b.hood==='string'&&allowedHoods.includes(b.hood)?b.hood:homeHood||allowedHoods[0]||null;
      if(b.visibility==='area' && (!hood || hood!==b.hood))return fail(res,400,'Choose one of your neighborhoods.');
      const r = (await q(`INSERT INTO threads (user_id, cat, title, body, hood, visibility) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [u.id, cat, title, text, hood, ['area','friends'].includes(b.visibility) ? b.visibility : 'members']))[0];
      const imgs = (Array.isArray(b.images) ? b.images : []).map(String).slice(0, 4);
      if (imgs.length) await q(`UPDATE images SET thread_id = $1 WHERE id = ANY($2::text[]) AND user_id = $3 AND kind = 'board' AND thread_id IS NULL`, [r.id, imgs, u.id]);
      { const who = (await q(`SELECT v.id FROM users v JOIN threads t ON t.id=$1 WHERE NOT v.banned AND ${threadAccess('t','v.id')}`,[r.id])).map(r2 => r2.id);
        const CL = { free: 'Free stuff', wanted: 'Looking for', question: 'Question', recs: 'Recommendation', 'heads-up': 'Heads up', 'lost-found': 'Lost & found' };
        fire(who, { pref: 'board', actor: u.id, hood, title: `${CL[cat] || 'New post'} on the Board: ${title}`, body: `${u.display_name}${hood ? ' · ' + hood : ''}`, link: { thread: r.id } }); }
      return send(res, 200, { id: r.id });
    }
    let bm;
    if ((bm = /^\/api\/board\/(\d+)$/.exec(url))) {
      const id = +bm[1], t = (await q(`SELECT t.*, x.display_name, x.avatar, 0 AS replies FROM threads t JOIN users x ON x.id = t.user_id WHERE t.id = $4 AND ${VIS}`, [u.id, fids, blocked, id]))[0];
      if (!t) return fail(res, 404, 'That post is gone or not shared with you.');
      if (m === 'GET') {
        const reps = await q(`SELECT r.id, r.body, r.created_at, r.edited_at, r.user_id, x.display_name, x.avatar FROM replies r JOIN users x ON x.id = r.user_id
          WHERE r.thread_id = $1 AND NOT r.removed AND NOT x.banned AND NOT (r.user_id = ANY($2::int[])) ORDER BY r.created_at`, [id, blocked]);
        t.replies = reps.length;
        const imgs = await q(`SELECT id, reply_id FROM images WHERE thread_id = $1 ORDER BY created_at`, [id]);
        const forReply = rid => imgs.filter(i => i.reply_id === rid).map(i => '/img/' + i.id);
        return send(res, 200, { thread: { ...thOut(t), images: forReply(null) }, replies: reps.map(r => ({ id: r.id, body: r.body, createdAt: r.created_at, editedAt:r.edited_at, mine: r.user_id === u.id, op: r.user_id === t.user_id, author: { id: r.user_id, name: r.display_name, avatar: r.avatar }, images: forReply(r.id) })) });
      }
      const mineOrAdmin = t.user_id === u.id || u.is_admin;
      if (m === 'PATCH') { if (!mineOrAdmin) return fail(res, 403, 'Only the person who posted can change this.'); const b = await body(req);
        if ('status' in b) await q(`UPDATE threads SET status = $1 WHERE id = $2`, [b.status === 'done' ? 'done' : 'open', id]);
        if ('title' in b || 'body' in b) { if (t.user_id!==u.id) return fail(res,403,'Only the author can edit the text.');
          const title=str(b.title===undefined?t.title:b.title,100),text=String(b.body===undefined?t.body:b.body).replace(/\r/g,'').trim().slice(0,2000);
          if(title.length<3) return fail(res,400,'Give it a short title.');
          await q(`UPDATE threads SET title=$2,body=$3,edited_at=now(),active_at=now() WHERE id=$1`,[id,title,text]); }
        return send(res, 200, { ok: true }); }
      if (m === 'DELETE') { if (!mineOrAdmin) return fail(res, 403, 'Only the person who posted can remove this.'); await q(`UPDATE threads SET removed = TRUE WHERE id = $1`, [id]); return send(res, 200, { ok: true }); }
    }
    if ((bm = /^\/api\/board\/(\d+)\/replies$/.exec(url)) && m === 'POST') {
      if (limited(req, 'reply-' + u.id, 15)) return fail(res, 429, 'Slow down a little.');
      const id = +bm[1], t = (await q(`SELECT t.id,t.post_id FROM threads t JOIN users x ON x.id = t.user_id WHERE t.id = $4 AND ${VIS}`, [u.id, fids, blocked, id]))[0];
      if (!t) return fail(res, 404, 'That post is gone or not shared with you.');
      if(t.post_id) return fail(res,409,'Open the linked plan to join its discussion.');
      const rb = await body(req), text = String(rb.body ?? '').replace(/\r/g, '').slice(0, 1000).trim(), imgs = (Array.isArray(rb.images) ? rb.images : []).map(String).slice(0, 2);
      if (!text && !imgs.length) return fail(res, 400, 'Write something first.');
      const nr = (await q(`INSERT INTO replies (thread_id, user_id, body) VALUES ($1, $2, $3) RETURNING id`, [id, u.id, text]))[0];
      if (imgs.length) await q(`UPDATE images SET thread_id = $1, reply_id = $2 WHERE id = ANY($3::text[]) AND user_id = $4 AND kind = 'board' AND thread_id IS NULL`, [id, nr.id, imgs, u.id]); await q(`UPDATE threads SET active_at = now() WHERE id = $1`, [id]);
      { const th = (await q(`SELECT id, user_id, title, visibility FROM threads WHERE id = $1`, [id]))[0], snippet = text || '📷 Photo';
        fire([th.user_id], { pref: 'replies', actor: u.id, title: `${u.display_name} replied to "${th.title}"`, body: snippet, link: { thread: id }, group: 'thread:' + id });
        let others = (await q(`SELECT DISTINCT user_id FROM replies WHERE thread_id = $1 AND NOT removed`, [id])).map(r => r.user_id).filter(x => x !== th.user_id);
        if (th.visibility === 'friends') { const af = new Set(await friendIds(th.user_id)); others = others.filter(x => af.has(x)); }
        fire(others, { pref: 'replies', actor: u.id, title: `New reply on "${th.title}"`, body: `${u.display_name}: ${snippet}`, link: { thread: id }, group: 'thread:' + id }); }
      return send(res, 200, { ok: true });
    }
    if ((bm = /^\/api\/board\/replies\/(\d+)$/.exec(url)) && m === 'PATCH') {
      const r=(await q(`SELECT r.* FROM replies r JOIN threads t ON t.id=r.thread_id JOIN users x ON x.id=t.user_id WHERE r.id=$4 AND NOT r.removed AND ${VIS}`,[u.id,fids,blocked,+bm[1]]))[0];
      if(!r) return fail(res,404,'Reply not found.'); if(r.user_id!==u.id) return fail(res,403,'Only the author can edit this reply.');
      const text=String((await body(req)).body??'').replace(/\r/g,'').trim().slice(0,1000);
      if(!text && !(await q(`SELECT 1 FROM images WHERE reply_id=$1`,[r.id])).length) return fail(res,400,'Write something first.');
      await q(`UPDATE replies SET body=$2,edited_at=now() WHERE id=$1`,[r.id,text]); return send(res,200,{ok:true});
    }
    if ((bm = /^\/api\/board\/replies\/(\d+)$/.exec(url)) && m === 'DELETE') {
      await q(`UPDATE replies SET removed = TRUE WHERE id = $1 AND (user_id = $2 OR $3)`, [+bm[1], u.id, u.is_admin]); return send(res, 200, { ok: true });
    }
    return fail(res, 404, 'Not found.');
  }
  // network invites
  if (url === '/api/invites' && m === 'POST') {
    const active = (await q(`SELECT count(*)::int AS n FROM invites WHERE created_by = $1 AND household_id IS NULL AND expires_at > now() AND uses < max_uses`, [u.id]))[0].n;
    if (active >= 10) return fail(res, 429, 'You already have 10 open invites.');
    const code = randomBytes(9).toString('base64url');
    await q(`INSERT INTO invites (code, created_by, expires_at) VALUES ($1, $2, now() + interval '14 days')`, [code, u.id]);
    return send(res, 200, { code, expiresInDays: 14, maxUses: 5 });
  }


  // Saved public-calendar snapshots follow the account, never private meetup data.
  if (url === '/api/saved-events') {
    if(m==='GET') return send(res,200,{events:arr((await q(`SELECT events FROM saved_events WHERE user_id=$1`,[u.id]))[0]?.events)});
    if(m==='PUT') { const events=cleanSavedEvents((await body(req)).events); await q(`INSERT INTO saved_events(user_id,events) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET events=$2`,[u.id,JSON.stringify(events)]); return send(res,200,{events}); }
  }
  if ((url === '/api/posts' || url === '/api/my-plans') && m==='GET') {
    const mine=url==='/api/my-plans';
    const rows=await q(`SELECT p.*,x.display_name,x.avatar,coalesce(x.primary_hood,h.hood) AS hood,
      (SELECT response FROM post_recipients WHERE post_id=p.id AND user_id=$1) AS response,
      (SELECT count(*)::int FROM rsvps r JOIN users ru ON ru.id=r.user_id AND NOT ru.banned WHERE r.post_id=p.id AND ${postAccess('p','ru.id')}) AS going,
      EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=$1) AS mine_going
      FROM posts p JOIN users x ON x.id=p.user_id LEFT JOIN households h ON h.id=x.household_id
      WHERE ${postAccess()} AND ${mine ? "(p.user_id=$1 OR EXISTS(SELECT 1 FROM rsvps r WHERE r.post_id=p.id AND r.user_id=$1) OR EXISTS(SELECT 1 FROM post_recipients pr WHERE pr.post_id=p.id AND pr.user_id=$1 AND response='pending')) AND p.ends_at>now()-interval '180 days'" : "p.ends_at>now() AND p.starts_at<now()+interval '60 days' AND NOT p.cancelled"}
      ORDER BY p.starts_at ${mine ? 'DESC' : 'ASC'} LIMIT 500`,[u.id]);
    return send(res,200,{posts:rows.map(r=>postOut(r,u.id))});
  }
  if(url==='/api/posts' && m==='POST') {
    if(limited(req,'post',10)) return fail(res,429,'That is a lot of plans. Try again in a minute.');
    const b=await body(req),draft=await planInput(b,u.id),weeks=b.repeatWeeks===undefined?1:Number(b.repeatWeeks);
    if(!Number.isInteger(weeks)||weeks<1||weeks>8||weeks>1&&draft.kind!=='event') return fail(res,400,'Choose one plan or up to eight weekly occurrences.');
    if(weeklyStart(draft.start,weeks-1)>Date.now()+60*86400e3) return fail(res,400,'All occurrences must start within the next 60 days.');
    const series=weeks>1?randomBytes(12).toString('hex'):null,ids=[];
    // Each occurrence is independent; all inputs are validated before inserting any occurrence.
    for(let i=0;i<weeks;i++) {
      const r=(await q(`WITH plan AS (INSERT INTO posts(user_id,kind,title,body,place_label,x,y,visibility,starts_at,ends_at,series_id,audience_hoods)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$13) RETURNING id), recipients AS (
        INSERT INTO post_recipients(post_id,user_id) SELECT plan.id,r FROM plan CROSS JOIN unnest($12::int[]) r), attendance AS (
        INSERT INTO rsvps(post_id,user_id) SELECT plan.id,$1 FROM plan) SELECT id FROM plan`,[u.id,draft.kind,draft.title,draft.body,draft.place.label,draft.place.x,draft.place.y,draft.visibility,new Date(weeklyStart(draft.start,i)),new Date(weeklyStart(draft.start,i)+draft.end-draft.start),series,draft.recipients,JSON.stringify(draft.neighborhoods)]))[0]; ids.push(r.id);
    }
    fire(await postAudience(ids[0]),{pref:draft.visibility==='selected'?'invites':'events',actor:u.id,hood:hoodAt(draft.place.x,draft.place.y),title:`${draft.visibility==='selected'?u.display_name+' invited you':weeks>1?'Weekly plan':'New plan'}: ${draft.title}`,body:`${whenTxt(draft.start)}${weeks>1?` · ${weeks} weeks`:''}`,link:{post:ids[0]}});
    return send(res,200,{id:ids[0],ids});
  }
  let mm;
  if((mm=/^\/api\/posts\/(\d+)(?:\/(rsvp|cancel|comments|mute|share-board|arrival))?$/.exec(url))) {
    const id=+mm[1],action=mm[2],p=await visiblePost(id,u.id); if(!p) return fail(res,404,'That plan is unavailable or is not shared with you.');
    if(action==='arrival'){
      if(m==='DELETE'){
        await q('DELETE FROM arrival_points WHERE post_id=$1 AND user_id=$2',[id,u.id]);
        return send(res,200,{ok:true});
      }
      if(p.cancelled || +new Date(p.ends_at)<=Date.now() || p.town_id && townEvents().some(e=>e.id===p.town_id && eventCancelled(e)))
        return fail(res,409,'This plan is no longer active.');
      if(m==='GET'){
        // A shared position is private to the sender and the current host.
        const rows=await q(`SELECT a.user_id,a.expires,a.point_enc,r.display_name FROM arrival_points a
          JOIN users r ON r.id=a.user_id JOIN posts p ON p.id=a.post_id
          WHERE a.post_id=$1 AND (p.user_id=$2 OR a.user_id=$2) AND a.expires>now()
          AND NOT r.banned AND (r.suspended_until IS NULL OR r.suspended_until<=now())
          AND ${postAccess('p','r.id')}`,[id,u.id]);
        return send(res,200,{points:rows.map(r=>({id:r.user_id,name:r.display_name,expires:r.expires,point:unseal(r.point_enc)})).filter(r=>r.point)});
      }
      if(m!=='POST'||!p.mine_going||p.user_id===u.id)return fail(res,403,'Join the plan first.');
      if(limited(req,'arrival-'+u.id,6))return fail(res,429,'Please wait before sending again.');
      const {x,y,accuracy}=await body(req);
      if(!inMap(x,y)||!Number.isFinite(accuracy)||accuracy<0||accuracy>200)return fail(res,400,'Wait for a more accurate position inside the local map.');
      const [sent]=await q(`INSERT INTO arrival_points(post_id,user_id,point_enc,expires)
         SELECT id,$2,$3,least(ends_at,now()+interval '15 minutes') FROM posts p
         WHERE id=$1 AND NOT cancelled AND ends_at>now() AND ${postAccess('p','$2')}
         ON CONFLICT(post_id,user_id) DO UPDATE SET point_enc=excluded.point_enc,expires=excluded.expires RETURNING expires`,[id,u.id,seal({x,y,accuracy})]);
      if(!sent)return fail(res,409,'This plan changed. Refresh to check it.');
      fire([p.user_id],{pref:'updates',actor:u.id,title:'A dad shared a temporary meeting location',body:'Open the plan to view it.',link:{post:id},group:'arrival:'+id+':'+u.id});
      return send(res,200,{expires:sent.expires});
    }
    if(!action && m==='GET') { const before=Math.max(0,parseInt(new URL('http://x'+req.url).searchParams.get('before'))||0); return send(res,200,await postDetail(id,u.id,before)); }
    if(!action && m==='PATCH') {
      if(p.user_id!==u.id) return fail(res,403,'Only the host can edit this plan.');
      if(p.cancelled) return fail(res,409,'This plan is canceled. Create a new plan instead.');
      const b=await body(req),d=await planInput(b,u.id,p),previousAudience=new Set(await postAudience(id));
      if(p.town_id && (b.place!==undefined||b.startsAt!==undefined||b.endsAt!==undefined)) return fail(res,400,'The organizer sets this calendar event’s time and place. You can edit your invitation and audience.');
      await q(`WITH updated AS (UPDATE posts SET kind=$2,title=$3,body=$4,place_label=$5,x=$6,y=$7,visibility=$8,starts_at=$9,ends_at=$10,audience_hoods=$12,updated_at=now(),reminded=CASE WHEN starts_at<>$9 THEN FALSE ELSE reminded END WHERE id=$1 RETURNING id), removed_recipients AS (
        DELETE FROM post_recipients WHERE post_id=$1 AND $8='selected' AND NOT(user_id=ANY($11::int[])))
        INSERT INTO post_recipients(post_id,user_id) SELECT updated.id,r FROM updated CROSS JOIN unnest($11::int[]) r ON CONFLICT DO NOTHING`,[id,d.kind,d.title,d.body,d.place.label,d.place.x,d.place.y,d.visibility,new Date(d.start),new Date(d.end),d.recipients,JSON.stringify(d.neighborhoods)]);
      // Remove stale public Board shares when a host narrows the audience.
      if(d.visibility!=='public') await q(`UPDATE threads SET removed=TRUE WHERE post_id=$1`,[id]);
      else await q(`UPDATE threads SET title=$2,active_at=now() WHERE post_id=$1 AND NOT removed`,[id,d.title]);
      const allowed=await postAudience(id);
      if(d.visibility!=='selected')await q('DELETE FROM post_recipients WHERE post_id=$1 AND NOT(user_id=ANY($2::int[]))',[id,allowed]);
      fire(allowed.filter(uid=>!previousAudience.has(uid)),{pref:d.visibility==='selected'?'invites':'events',actor:u.id,title:`You’re invited: ${d.title}`,body:`${whenTxt(d.start)}`,link:{post:id}});
      await q(`DELETE FROM rsvps WHERE post_id=$1 AND NOT(user_id=ANY($2::int[]))`,[id,allowed]);
      const changed=d.title!==p.title||d.body!==p.body||d.place.label!==p.place_label||d.place.x!==p.x||d.place.y!==p.y||d.start!==+new Date(p.starts_at)||d.end!==+new Date(p.ends_at)||d.visibility!==p.visibility;
      if(changed) fire(await postFollowers(id,true),{pref:'updates',actor:u.id,title:`Plan updated: ${d.title}`,body:`${whenTxt(d.start)}. Check the latest details.`,link:{post:id},group:'post-update:'+id});
      return send(res,200,await postDetail(id,u.id));
    }
    if((action==='cancel' && m==='POST')||(!action && m==='DELETE')) {
      if(p.user_id!==u.id && !u.is_admin) return fail(res,403,'Only the host can cancel this plan.');
      const b=await body(req),reason=str(b.reason,300);
      if(!p.cancelled) { await q('DELETE FROM arrival_points WHERE post_id=$1',[id]); await q(`UPDATE posts SET cancelled=TRUE,cancel_reason=$2,updated_at=now() WHERE id=$1`,[id,reason]);
        await q(`UPDATE threads SET status='done',title=$2,active_at=now() WHERE post_id=$1 AND NOT removed`,[id,('Canceled: '+p.title).slice(0,100)]);
        fire(await postFollowers(id,true),{pref:'updates',actor:u.id,title:`Canceled: ${p.title}`,body:reason||'The host canceled this plan.',link:{post:id},group:'post-cancel:'+id}); }
      return send(res,200,{ok:true,cancelled:true,post:postOut(await visiblePost(id,u.id),u.id)});
    }
    if(action==='rsvp' && m==='POST') {
      const b=await body(req); if(typeof b.going!=='boolean') return fail(res,400,'Choose whether you are joining or leaving.');
      if(b.going && (p.cancelled||+new Date(p.ends_at)<Date.now()||p.town_id && townEvents().some(e=>e.id===p.town_id && eventCancelled(e)))) return fail(res,409,'This plan has ended or was canceled.');
      if(!b.going && p.user_id===u.id)return fail(res,400,'Cancel your plan to stop hosting.');
      if(b.going) { const inserted=await q(`INSERT INTO rsvps(post_id,user_id) SELECT p.id,$2 FROM posts p WHERE p.id=$1 AND NOT p.cancelled AND p.ends_at>now() AND ${postAccess('p','$2')} ON CONFLICT DO NOTHING RETURNING user_id`,[id,u.id]);
        if(inserted.length) fire([p.user_id],{pref:'joins',actor:u.id,title:`${u.display_name} is in for "${p.title}"`,link:{post:id},group:'joins:'+id});
      } else {
        await q(`DELETE FROM rsvps WHERE post_id=$1 AND user_id=$2`,[id,u.id]);
        await q('DELETE FROM notifications WHERE user_id=$1 AND group_key=$2',[u.id,'post-comments:'+id]);
      }
      await q('UPDATE post_recipients SET response=$3 WHERE post_id=$1 AND user_id=$2',[id,u.id,b.going?'going':'declined']);
      return send(res,200,{going:b.going});
    }
    if((action==='comments'||action==='mute') && !p.mine_going && p.user_id!==u.id)return fail(res,403,'Join this plan to use group chat.');
    if(action==='comments' && m==='POST') {
      if(p.cancelled||+new Date(p.ends_at)<=Date.now())return fail(res,409,'Chat is closed for this plan.');
      if(limited(req,'post-comment-'+u.id,20)) return fail(res,429,'Give the discussion a moment before posting again.');
      const text=String((await body(req)).body??'').replace(/\r/g,'').trim().slice(0,2000); if(!text) return fail(res,400,'Write a comment first.');
      const r=(await q(`INSERT INTO post_comments(post_id,user_id,body) SELECT p.id,$2,$3 FROM posts p WHERE p.id=$1 AND NOT p.cancelled AND p.ends_at>now() AND ${postAccess('p','$2')} AND ${chatAccess('p','$2')} RETURNING id`,[id,u.id,text]))[0];
      if(!r) return fail(res,404,'That plan is no longer shared with you.');
      const muted=new Set((await q(`SELECT user_id FROM post_mutes WHERE post_id=$1`,[id])).map(r=>r.user_id));
      fire((await postFollowers(id)).filter(uid=>!muted.has(uid)),{pref:'chat',actor:u.id,title:`Group chat · ${p.title}`,body:`${u.display_name} sent a message.`,link:{post:id},group:'post-comments:'+id});
      return send(res,200,{id:r.id,comment:{id:r.id,body:text,at:new Date().toISOString(),mine:true,author:{id:u.id,name:u.display_name,avatar:u.avatar}}});
    }
    if(action==='mute' && m==='POST') { const b=await body(req); if(typeof b.muted!=='boolean') return fail(res,400,'Choose whether to mute discussion replies.');
      if(b.muted) await q(`INSERT INTO post_mutes VALUES($1,$2) ON CONFLICT DO NOTHING`,[id,u.id]); else await q(`DELETE FROM post_mutes WHERE post_id=$1 AND user_id=$2`,[id,u.id]); return send(res,200,{muted:b.muted}); }
    if(action==='share-board' && m==='POST') {
      if(p.user_id!==u.id) return fail(res,403,'Only the host can share this plan to the Board.');
      if(p.visibility!=='public'||p.cancelled) return fail(res,400,'Only an active plan shared with all members can be shared to the Board.');
      const old=(await q(`SELECT id FROM threads WHERE post_id=$1 AND NOT removed LIMIT 1`,[id]))[0]; if(old) return send(res,200,{id:old.id,threadId:old.id});
      const r=(await q(`INSERT INTO threads(user_id,cat,title,body,hood,visibility,post_id) VALUES($1,'heads-up',$2,$3,$4,'members',$5) RETURNING id`,[u.id,p.title,`Join the plan and its discussion: /#go=${encodeURIComponent(JSON.stringify({post:id}))}`,hoodAt(p.x,p.y),id]))[0];
      return send(res,200,{id:r.id,threadId:r.id});
    }
    return fail(res,405,'That action is not available.');
  }
  if((mm=/^\/api\/posts\/(\d+)\/comments\/(\d+)(?:\/(report))?$/.exec(url))) {
    const id=+mm[1],cid=+mm[2],p=await visiblePost(id,u.id); if(!p) return fail(res,404,'That plan is unavailable or is not shared with you.');
    const c=(await q(`SELECT pc.* FROM post_comments pc JOIN posts cp ON cp.id=pc.post_id WHERE pc.id=$1 AND pc.post_id=$2 AND NOT pc.removed AND (pc.user_id=$3 OR ${chatAccess('cp','$3','pc.created_at')})`,[cid,id,u.id]))[0]; if(!c) return fail(res,404,'Comment not found.');
    if(!mm[3] && m==='DELETE') { if(c.user_id!==u.id && p.user_id!==u.id && !u.is_admin) return fail(res,403,'Only the author, host or organizer can remove this comment.'); await q(`UPDATE post_comments SET removed=TRUE WHERE id=$1`,[cid]); return send(res,200,{ok:true}); }
    if(mm[3]==='report' && m==='POST') { const reason=str((await body(req)).reason,300)||'Reported event comment'; await q(`INSERT INTO reports(reporter,user_id,post_id,post_comment_id,message_text,reason) VALUES($1,$2,$3,$4,$5,$6)`,[u.id,c.user_id,id,cid,c.body.slice(0,500),reason]); return send(res,200,{ok:true}); }
  }
  if (url === '/api/report' && m === 'POST') {
    if (limited(req, 'report', 10)) return fail(res, 429, 'Slow down.');
    const b = await body(req);
    const postId = Number.isInteger(+b.postId) && +b.postId > 0 ? +b.postId : null;
    const userId = Number.isInteger(+b.userId) && +b.userId > 0 ? +b.userId : null;
    const threadId = Number.isInteger(+b.threadId) && +b.threadId > 0 ? +b.threadId : null;
    const replyId = Number.isInteger(+b.replyId) && +b.replyId > 0 ? +b.replyId : null;
    if (!postId && !userId && !threadId && !replyId) return fail(res, 400, 'Specify what you are reporting.');
    if (postId && !await visiblePost(postId, u.id)) return fail(res, 404, 'Plan not found.');
    if (threadId && !await visibleThread(threadId, u.id)) return fail(res, 404, 'Post not found.');
    if (userId && !(await q(`SELECT 1 FROM users WHERE id = $1`, [userId])).length) return fail(res, 404, 'Member not found.');
    if (replyId && !(await q(`SELECT 1 FROM replies WHERE id = $1`, [replyId])).length) return fail(res, 404, 'Reply not found.');
    await q(`INSERT INTO reports (reporter, post_id, user_id, thread_id, reply_id, reason) VALUES ($1, $2, $3, $4, $5, $6)`, [u.id, postId, userId, threadId, replyId, str(b.reason, 300) || 'No reason given']);
    return send(res, 200, { ok: true });
  }

  // admin (never sees homes or emails)
  if (url === '/api/admin/reports' && m === 'GET' && u.is_admin) return send(res, 200, { reports: await q(`SELECT r.id, r.post_id, r.user_id, r.thread_id, r.reply_id, r.post_comment_id, r.message_text, r.reason, r.created_at, coalesce(p.title, t.title, 'Reply: ' || left(rp.body, 60), 'Message: ' || left(r.message_text, 80)) AS title, x.display_name AS about_user FROM reports r LEFT JOIN posts p ON p.id = r.post_id LEFT JOIN threads t ON t.id = r.thread_id LEFT JOIN replies rp ON rp.id = r.reply_id LEFT JOIN users x ON x.id = r.user_id WHERE NOT r.resolved ORDER BY r.created_at DESC LIMIT 100`) });
  if (url === '/api/admin/cancel-plan' && m === 'POST' && u.is_admin) {
    const id=+(await body(req)).postId;
    const p=(await q(`SELECT p.id,p.title FROM posts p WHERE p.id=$1 AND EXISTS(SELECT 1 FROM reports r WHERE r.post_id=p.id)`,[id]))[0];
    if(!p) return fail(res,404,'Reported plan not found.');
    await q(`UPDATE posts SET cancelled=TRUE,cancel_reason='Canceled by the organizer after a report.',updated_at=now() WHERE id=$1`,[id]);
    await q(`UPDATE threads SET status='done',title=$2 WHERE post_id=$1`,[id,('Canceled: '+p.title).slice(0,100)]);
    fire(await postFollowers(id,true),{pref:'updates',actor:u.id,title:`Canceled: ${p.title}`,body:'The organizer canceled this plan.',link:{post:id},group:'post-cancel:'+id});
    return send(res,200,{ok:true});
  }
  if (url === '/api/admin/remove-comment' && m === 'POST' && u.is_admin) {
    const id=+(await body(req)).commentId;
    if(!(await q(`SELECT 1 FROM reports WHERE post_comment_id=$1`,[id])).length) return fail(res,404,'Reported comment not found.');
    await q(`UPDATE post_comments SET removed=TRUE WHERE id=$1`,[id]); return send(res,200,{ok:true});
  }
  if (url === '/api/admin/ban' && m === 'POST' && u.is_admin) return fail(res,410,'Use the Organizer dashboard to record a reason for this action.');
  if (url === '/api/admin/resolve' && m === 'POST' && u.is_admin) { await q(`UPDATE reports SET resolved = TRUE WHERE id = $1`, [+(await body(req)).id]); return send(res, 200, { ok: true }); }
  if (url === '/api/admin/review-access' && m === 'GET' && u.is_admin) {
    const rev = await activeReviewAccess();
    return send(res, 200, { active: !!rev, expiresAt: rev?.expiresAt || null, env: !!rev?.env });
  }
  if (url === '/api/admin/review-access' && m === 'POST' && u.is_admin) {
    const code = 'rev_' + randomBytes(12).toString('base64url');
    const expiresAt = new Date(Date.now() + 60 * 86400e3).toISOString();
    await q(`DELETE FROM invites WHERE code LIKE 'rev_%'`);
    await q(`INSERT INTO invites (code, created_by, max_uses, expires_at) VALUES ($1, $2, 50, $3)`, [code, u.id, expiresAt]);
    await q(`INSERT INTO meta (k, v) VALUES ('app_review_access', $1) ON CONFLICT (k) DO UPDATE SET v = $1`, [JSON.stringify({ codeHash: sha(code), expiresAt, createdBy: u.id })]);
    return send(res, 200, { code, expiresAt });
  }
  if (url === '/api/admin/review-access' && m === 'DELETE' && u.is_admin) {
    await q(`DELETE FROM meta WHERE k = 'app_review_access'`);
    await q(`DELETE FROM invites WHERE code LIKE 'rev_%'`);
    await q(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE lower(email) = 'app-reviewer@review.lebodads.invalid')`);
    return send(res, 200, { ok: true });
  }
  if (url === '/api/admin/invite-requests' && m === 'GET' && u.is_admin) {
    const rows = await q(`SELECT r.id, r.name, r.email, r.hood, r.note, r.status, r.invite_code, r.created_at, r.handled_at, x.display_name AS handled_by_name FROM invite_requests r LEFT JOIN users x ON x.id = r.handled_by ORDER BY (r.status = 'pending') DESC, r.created_at DESC LIMIT 100`);
    const origin = process.env.APP_URL || `${secure(req) ? 'https' : 'http'}://${req.headers.host}`;
    const requests = rows.map(r => ({ ...r, invite_link: r.invite_code ? `${origin}/?invite=${r.invite_code}` : null }));
    return send(res, 200, { requests, pendingCount: requests.filter(r => r.status === 'pending').length });
  }
  let ir;
  if ((ir = /^\/api\/admin\/invite-requests\/(\d+)\/(approve|dismiss)$/.exec(url)) && m === 'POST' && u.is_admin) {
    const id = +ir[1], action = ir[2];
    const reqRow = (await q(`SELECT * FROM invite_requests WHERE id = $1`, [id]))[0];
    if (!reqRow) return fail(res, 404, 'Invite request not found.');
    if (action === 'dismiss') {
      await q(`UPDATE invite_requests SET status = 'dismissed', handled_by = $1, handled_at = now() WHERE id = $2`, [u.id, id]);
      return send(res, 200, { ok: true });
    }
    const code = randomBytes(9).toString('base64url');
    await q(`INSERT INTO invites (code, created_by, email, max_uses, expires_at) VALUES ($1, $2, $3, 1, now() + interval '14 days')`, [code, u.id, reqRow.email]);
    await q(`UPDATE invite_requests SET status = 'approved', invite_code = $1, handled_by = $2, handled_at = now() WHERE id = $3`, [code, u.id, id]);
    const origin = process.env.APP_URL || `${secure(req) ? 'https' : 'http'}://${req.headers.host}`, link = `${origin}/?invite=${code}`;
    let emailed = false;
    if (EMAIL_ENABLED && validEmail(reqRow.email)) {
      const who = escHtml(u.display_name);
      try {
        await sendEmail({
          to: reqRow.email,
          subject: `Your invite to ${APP_NAME}`,
          text: `${u.display_name} approved your invite request for ${APP_NAME}!\n\nJoin here: ${link}\nOr paste this invite code: ${code}\n\nThis invite works once and expires in 14 days.`,
          html: emailShell(`You're invited to ${APP_NAME}`, `<p style="font-size:15px;line-height:1.5">${who} approved your request to join ${escHtml(APP_NAME)} — a private map and community for Mt. Lebanon dads.</p><p><a href="${link}" style="display:inline-block;background:#1f2a44;color:#f3ecdd;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:999px">Accept your invite</a></p><p style="font-size:13px;color:#5b6275">Or paste this code on the sign-in screen: <b style="font-family:ui-monospace,Menlo,monospace">${escHtml(code)}</b></p>`)
        });
        emailed = true;
      } catch (e) { console.error('approve invite email failed', e.message); }
    }
    return send(res, 200, { ok: true, code, link, emailed });
  }
  return fail(res, 404, 'Not found.');
}

async function serveImage(req, res, id) {
  const deny = () => { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); res.end('Not found'); };
  if (!/^[a-f0-9]{32}$/.test(id)) return deny();
  const u = await currentUser(req);
  if (!u) return deny();
  const img = (await q(`SELECT * FROM images WHERE id = $1`, [id]))[0]; if (!img) return deny();
  const blocked = await blockedEither(u.id); if (blocked.has(img.user_id)) return deny();
  if (img.kind === 'dm') {
    if (!img.message_id) { if (img.user_id !== u.id) return deny(); }
    else { const ok = (await q(`SELECT 1 FROM messages m JOIN convos c ON c.id = m.convo_id WHERE m.id = $1 AND (c.a = $2 OR c.b = $2)`, [img.message_id, u.id])).length; if (!ok) return deny(); }
  }
  if (img.kind === 'bug') {
    if (img.user_id !== u.id && !u.is_admin) return deny();
  }
  if (img.kind === 'board') {
    if (!img.thread_id) { if (img.user_id !== u.id) return deny(); }
    else {
      const ok = await visibleThread(img.thread_id, u.id);
      if (!ok) return deny(); }
  }
  let data; try { data = await readFile(imgPath(id)); } catch { return deny(); }
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' }); res.end(data);
}

// ---------- server ----------
const PAGES = { '/': 'guide.html', '/guide': 'guide.html', '/privacy': 'privacy.html', '/support': 'support.html' };
if (process.env.RAILWAY_ENVIRONMENT_NAME === 'staging') PAGES['/android'] = 'android-test.html';
for (const route of ['/beta','/beta/','/android','/iphone']) PAGES[route] ||= 'beta.html';
function securityHeaders(req, nonce) {
  const h = {
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Content-Security-Policy': [
      `default-src 'self'`, `script-src 'self' 'nonce-${nonce}' https://accounts.google.com/gsi/client`,
      `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style`, `font-src https://fonts.gstatic.com`,
      `img-src 'self' data: blob: https://*.googleusercontent.com https://basemap.nationalmap.gov https://imagery.pasda.psu.edu`, `connect-src 'self' https://accounts.google.com/gsi/`,
      `frame-src https://accounts.google.com/gsi/`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`, `object-src 'none'`].join('; ')
  };
  if (secure(req)) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}
const head = nonce => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/icon-192.png"><meta name="theme-color" content="#1f2a44"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Lebo Dads"><meta name="apple-mobile-web-app-status-bar-style" content="default"><style>:root{padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>`;

const server = createServer(async (req, res) => {
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('Bad request'); }
  try {
    if (url === '/healthz') { await q('SELECT 1'); return send(res, 200, { ok: true }); }
    if (url === '/.well-known/apple-app-site-association') {
      const team = (process.env.APPLE_TEAM_ID || process.env.APNS_TEAM_ID || '').trim();
      const apps = team ? [`${team}.app.lebodads`, `${team}.app.lebodads.preview`] : [];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return res.end(JSON.stringify({ applinks: { apps: [], details: apps.map(appID => ({ appID, paths: ['/', '/guide', '/beta'] })) } }));
    }
    if (url === '/.well-known/assetlinks.json') {
      const fps = String(process.env.ANDROID_SHA256_FINGERPRINTS || '').split(',').map(s => s.trim()).filter(Boolean);
      const list = fps.length ? [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'app.lebodads', sha256_cert_fingerprints: fps } }] : [];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return res.end(JSON.stringify(list));
    }
    if(await mobileReleaseRoute(req,res,url,placesFile))return;
    if ((url.startsWith('/api/') || url.startsWith('/img/')) && nativeCors(req,res)) return;
    if (url.startsWith('/api/')) return await api(req, res, url);
    if (url.startsWith('/img/')) return await serveImage(req, res, url.slice(5));
    if (!ON_RAILWAY) {
      if (url === '/tools/trace') { res.writeHead(200, { 'Content-Type': TYPES['.html'] }); return res.end(await readFile('tools/trace-hoods.html')); }
      if (url === '/src/neighborhood-map-2017.pdf') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(await readFile('src/neighborhood-map-2017.pdf')); }
      if (url === '/save-hoods' && req.method === 'POST') { let b = ''; for await (const ch of req) b += ch; JSON.parse(b); await writeFile('data/hoods.json', b); res.writeHead(200); return res.end('wrote data/hoods.json ' + b.length + ' bytes'); }
    }
    if (PAGES[url]) {
      const nonce = randomBytes(16).toString('base64');
      let page = (await readFile(PAGES[url], 'utf8')).replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);
      if (PAGES[url] === 'beta.html') {
        const code = process.env.PUBLIC_ANDROID_BETA_CODE?.trim();
        page = page.replace('ANDROID_TEST_INVITE', /^[a-f0-9]{24}$/.test(code || '') ? code : '');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      }
      res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache', ...securityHeaders(req, nonce) });
      return res.end(head(nonce) + page + '</body></html>');
    }
    if (url === '/sw.js') { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/', 'X-Content-Type-Options': 'nosniff' }); return res.end(await readFile('sw.js')); }
    if (url === '/icon-192.png') { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' }); return res.end(await readFile('icon-192.png')); }
    if (url === '/manifest.webmanifest' || url === '/icon.svg') { res.writeHead(200, { 'Content-Type': url.endsWith('svg') ? 'image/svg+xml' : 'application/manifest+json', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' }); return res.end(await readFile(url.slice(1))); }
    const file = normalize(join('.', url));
    const normFile = file.replace(/\\/g, '/');
    if (normFile !== 'data' && !normFile.startsWith('data/')) throw new Error('not found');
    const type = TYPES[extname(file)] || 'application/octet-stream', data = normFile === 'data/places.json' ? await placesFile() : await readFile(file);
    const common = { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
    if (type === 'application/json' && /gzip/.test(req.headers['accept-encoding'] || '')) {
      const gz = gzCache.get(file) || gzCache.set(file, gzipSync(data, { level: 9 })).get(file);
      res.writeHead(200, { ...common, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' }); return res.end(gz);
    }
    res.writeHead(200, common); res.end(data);
  } catch (e) {
    if (url.startsWith('/api/')) { if (Number.isInteger(e.code) && e.code >= 400 && e.code < 500) return fail(res,e.code,e.message); console.error('api error', url, e.message); return fail(res, 500, 'Something went wrong.'); }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
  }
});
server.listen(process.env.PORT || 5178, process.env.HOST || undefined, () => console.log('listening on', server.address().port));
// Railway stops the old copy with SIGTERM when a new deploy goes live: finish in-flight requests, then exit cleanly
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  console.log(sig, 'received, shutting down');
  server.close(() => Promise.resolve(pgPool?.end()).catch(() => {}).finally(() => process.exit(0)));
  setTimeout(() => process.exit(0), 8000).unref();
});

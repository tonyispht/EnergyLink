// EnergyLink API. The server decides everything: distances, timers, XP, tokens, orbs and link validity.
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} from '@simplewebauthn/server';
import config from '../../config.json';
import catalog from '../../shared/catalog.json';
import {
  RULES, M_PER_DEG, LONG_CELL, distanceM, destroySeconds, drainAt, segmentsCross, triangleAreaHa, fieldXp,
  cellOf, cellsFor, bboxAround, localDay
} from '../../shared/rules.js';
import { b64u, unb64u, newVapidKeys, sendPush, allowedEndpoint } from './push.js';

const DAY = 86_400_000;
const SESSION_MS = 90 * DAY;
const PUSH_CHUNK = 10;      // recipients encrypted per invocation, to stay inside the free CPU limit
const MAX_CHUNKS = 40;      // service binding calls from one invocation (50 subrequests in total)
const REAL = 0, TEST = 1;

class Fail extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); Object.assign(this, { code, status, extra }); }
}

const now = () => Date.now();
const random = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const J = JSON.stringify;
const origin = (env) => env.ORIGIN || config.siteOrigin;
const rpId = (env) => env.RP_ID || config.rpId;

/* ---------- small database helpers ---------- */
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const first = (env, sql, ...args) => q(env, sql, ...args).first();
const all = async (env, sql, ...args) => (await q(env, sql, ...args).all()).results;
const run = (env, sql, ...args) => q(env, sql, ...args).run();

/** Marks map areas as changed so that polling clients fetch them again. */
const bump = (env, world, cells) => q(env,
  'INSERT INTO regions (world, c, v) SELECT ?1, value, 1 FROM json_each(?2) WHERE true ON CONFLICT(world, c) DO UPDATE SET v = v + 1',
  world, J([...new Set(cells)]));

// Secrets the Worker makes for itself on first use, so none have to be set up by hand.
const secrets = new WeakMap();
async function metaValue(env, key, make) {
  let cache = secrets.get(env.DB);
  if (!cache) secrets.set(env.DB, (cache = {}));
  if (cache[key]) return cache[key];
  let row = await first(env, 'SELECT v FROM meta WHERE k=?', key);
  if (!row) {
    await run(env, 'INSERT OR IGNORE INTO meta VALUES (?, ?)', key, J(await make()));
    row = await first(env, 'SELECT v FROM meta WHERE k=?', key);
  }
  return (cache[key] = JSON.parse(row.v));
}
const vapid = (env) => metaValue(env, 'vapid', newVapidKeys);
const salt = (env) => metaValue(env, 'salt', async () => random());
const internalSecret = (env) => metaValue(env, 'internal', async () => random());

async function ipHash(req, env) {
  return sha((await salt(env)) + (req.headers.get('CF-Connecting-IP') || 'local'));
}
async function rateLimit(env, kind, who, max) {
  const row = await first(env, 'SELECT COUNT(*) AS n FROM events WHERE kind=? AND who=? AND at>?', kind, who, now() - DAY);
  if (row.n >= max) throw new Fail('rate', 'Too many tries today. Try again tomorrow.', 429);
  await run(env, 'INSERT INTO events VALUES (?,?,?)', kind, who, now());
}

/* ---------- accounts ---------- */
function cleanName(name) {
  const s = typeof name === 'string' ? name.trim() : '';
  if (!/^[A-Za-z0-9_]{3,20}$/.test(s)) throw new Fail('name', 'Use 3 to 20 letters, numbers or underscores.');
  return s;
}
function cleanZone(tz) {
  try { localDay(0, tz); if (typeof tz === 'string' && tz.length < 60) return tz; } catch {}
  return 'UTC';
}
async function saveChallenge(env, kind, challenge, data = {}) {
  const id = random(18);
  await run(env, 'INSERT INTO challenges VALUES (?,?,?,?,?)', id, kind, challenge, J(data), now() + 5 * 60_000);
  return id;
}
async function takeChallenge(env, id, kind) {
  const row = await first(env, 'DELETE FROM challenges WHERE id=? AND kind=? RETURNING challenge, data, expires_at', String(id), kind);
  if (!row || row.expires_at < now()) throw new Fail('expired', 'That took too long. Try again.');
  return { challenge: row.challenge, data: JSON.parse(row.data) };
}
async function newSession(env, userId) {
  const token = random();
  await run(env, 'INSERT INTO sessions VALUES (?,?,?)', await sha(token), userId, now() + SESSION_MS);
  return token;
}
function newRecoveryCode() {
  const abc = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b, i) => (i && i % 4 === 0 ? '-' : '') + abc[b % abc.length]).join('');
}
const recoveryHash = (code) => sha('recovery:' + String(code).toUpperCase().replace(/[^A-Z0-9]/g, ''));

async function userFor(env, token) {
  if (typeof token !== 'string' || !token) return null;
  return first(env, 'SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?', await sha(token), now());
}

async function registrationOptions(env, username, excluded = []) {
  return generateRegistrationOptions({
    rpName: config.rpName, rpID: rpId(env), userName: username, userDisplayName: username, attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    excludeCredentials: excluded.map((id) => ({ id }))
  });
}
async function verifyNewPasskey(env, response, challenge) {
  let result;
  try {
    result = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: origin(env), expectedRPID: rpId(env), requireUserVerification: false
    });
  } catch (e) { throw new Fail('passkey', 'That passkey could not be verified. ' + e.message); }
  if (!result.verified) throw new Fail('passkey', 'That passkey could not be verified.');
  return result.registrationInfo.credential;
}
const storeCredential = (env, userId, c) => q(env, 'INSERT INTO credentials VALUES (?,?,?,?,?)', c.id, userId, b64u(c.publicKey), c.counter, J(c.transports || []));

const AUTH = {
  async 'register/options'(env, body, req) {
    const username = cleanName(body.username);
    await rateLimit(env, 'register', await ipHash(req, env), 30);
    if (await first(env, 'SELECT 1 AS x FROM users WHERE username=?', username)) throw new Fail('taken', 'That username is taken.', 409);
    const options = await registrationOptions(env, username);
    return { cid: await saveChallenge(env, 'register', options.challenge, { username, tz: cleanZone(body.tz) }), options };
  },
  async 'register/verify'(env, body) {
    const { challenge, data } = await takeChallenge(env, body.cid, 'register');
    const credential = await verifyNewPasskey(env, body.response, challenge);
    const code = newRecoveryCode();
    let user;
    try {
      // The first account ever made owns the game (visitor stats, backup key, test world).
      user = await first(env,
        `INSERT INTO users (username, tz, recovery_hash, is_owner, created_at)
         SELECT ?1, ?2, ?3, NOT EXISTS (SELECT 1 FROM users WHERE is_owner=1), ?4 RETURNING id`,
        data.username, data.tz, await recoveryHash(code), now());
    } catch (e) {
      if (/unique/i.test(e.message)) throw new Fail('taken', 'That username is taken.', 409);
      throw e;
    }
    await storeCredential(env, user.id, credential).run();
    return { token: await newSession(env, user.id), recoveryCode: code };
  },
  async 'login/options'(env, body, req) {
    await rateLimit(env, 'login', await ipHash(req, env), 100);
    const options = await generateAuthenticationOptions({ rpID: rpId(env), userVerification: 'preferred' });
    return { cid: await saveChallenge(env, 'login', options.challenge), options };
  },
  async 'login/verify'(env, body) {
    const { challenge } = await takeChallenge(env, body.cid, 'login');
    const row = await first(env, 'SELECT * FROM credentials WHERE id=?', String(body.response?.id));
    if (!row) throw new Fail('passkey', 'No account uses that passkey.', 404);
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: body.response, expectedChallenge: challenge, expectedOrigin: origin(env), expectedRPID: rpId(env),
        credential: { id: row.id, publicKey: unb64u(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) },
        requireUserVerification: false
      });
    } catch (e) { throw new Fail('passkey', 'Sign-in failed. ' + e.message); }
    if (!result.verified) throw new Fail('passkey', 'Sign-in failed.');
    await run(env, 'UPDATE credentials SET counter=? WHERE id=?', result.authenticationInfo.newCounter, row.id);
    return { token: await newSession(env, row.user_id) };
  },
  async 'recover/options'(env, body, req) {
    const username = cleanName(body.username);
    await rateLimit(env, 'recover', await ipHash(req, env), 10);
    const user = await first(env, 'SELECT id, username, recovery_hash FROM users WHERE username=?', username);
    if (!user || user.recovery_hash !== (await recoveryHash(body.code))) throw new Fail('recovery', 'That username and recovery code do not match.', 401);
    const options = await registrationOptions(env, user.username);
    return { cid: await saveChallenge(env, 'recover', options.challenge, { userId: user.id, hash: user.recovery_hash }), options };
  },
  async 'recover/verify'(env, body) {
    const { challenge, data } = await takeChallenge(env, body.cid, 'recover');
    const credential = await verifyNewPasskey(env, body.response, challenge);
    const code = newRecoveryCode();
    // The old code works once. Old passkeys and sessions end here, in case the lost phone is in someone else's hands.
    const used = await run(env, 'UPDATE users SET recovery_hash=? WHERE id=? AND recovery_hash=?', await recoveryHash(code), data.userId, data.hash);
    if (!used.meta.changes) throw new Fail('recovery', 'That recovery code was already used.', 401);
    await env.DB.batch([
      q(env, 'DELETE FROM credentials WHERE user_id=?', data.userId),
      q(env, 'DELETE FROM sessions WHERE user_id=?', data.userId),
      q(env, 'DELETE FROM push_subs WHERE user_id=?', data.userId),
      storeCredential(env, data.userId, credential)
    ]);
    return { token: await newSession(env, data.userId), recoveryCode: code };
  }
};

/* ---------- position checks ---------- */
function readPos(p) {
  const lat = Number(p?.lat), lng = Number(p?.lng), acc = Number(p?.acc);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180 || !(acc >= 0))
    throw new Fail('no_gps', 'Waiting for a GPS fix.');
  const speed = Number(p.speed);
  return { lat, lng, acc, speed: Number.isFinite(speed) && speed > 0 ? speed : 0 };
}

/**
 * Records where a player was last seen and judges how they got there.
 * Returns the recent speed in m/s. Throws on a jump no real movement could make.
 */
async function move(env, user, world, pos, always) {
  const t = now();
  const last = await first(env, 'SELECT * FROM presence WHERE user_id=? AND world=?', user.id, world);
  let speed = 0;
  let anchor = { lat: pos.lat, lng: pos.lng, at: t };
  if (last) {
    const moved = distanceM(last, pos);
    const seconds = Math.max(1, (t - last.at) / 1000);
    if (world === REAL && moved > 200 && (moved - last.acc - pos.acc) / seconds > RULES.JUMP_SPEED_MPS)
      throw new Fail('jump', 'Your position jumped too far to be real. Wait for GPS to settle.');
    const age = t - last.pat;
    if (age >= 3000 && age < 120_000) speed = Math.max(0, distanceM({ lat: last.plat, lng: last.plng }, pos) - Math.max(pos.acc, 8)) / (age / 1000);
    anchor = age > 10_000 ? { lat: last.lat, lng: last.lng, at: last.at } : { lat: last.plat, lng: last.plng, at: last.pat };
    if (!always && t - last.at < 30_000 && moved < 30) return speed;
  }
  // A poor fix is not a place we know the player was.
  if (pos.acc <= 100) {
    await run(env,
      `INSERT INTO presence VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(user_id, world) DO UPDATE SET
       c=?3, lat=?4, lng=?5, acc=?6, at=?7, plat=?8, plng=?9, pat=?10`,
      user.id, world, cellOf(pos.lat, pos.lng), pos.lat, pos.lng, pos.acc, t, anchor.lat, anchor.lng, anchor.at);
  }
  return speed;
}

async function actable(env, user, world, body) {
  const pos = readPos(body.pos);
  if (pos.acc > RULES.MAX_ACCURACY_M) throw new Fail('weak_gps', 'GPS is too weak to act. You need about 65 ft accuracy or better.');
  const speed = await move(env, user, world, pos, true);
  if (world === REAL && (speed > RULES.MAX_SPEED_MPS || pos.speed > RULES.MAX_SPEED_MPS))
    throw new Fail('too_fast', 'You are moving too fast. Stop or walk, then try again.');
  return pos;
}

/* ---------- reading the map ---------- */
const cellsInBox = (b) => cellsFor([{ lat: b.s, lng: b.w }, { lat: b.n, lng: b.e }], 4000);
const cellsAround = (p, meters) => cellsInBox(bboxAround(p, meters));
const nearBalls = (env, world, p, meters) => all(env,
  'SELECT id, lat, lng, owner FROM balls WHERE world=?1 AND c IN (SELECT value FROM json_each(?2))',
  world, J(cellsAround(p, meters)));

async function blockers(env, world, pos, radius = 1500) {
  return (await nearBalls(env, world, pos, radius)).map((b) => ({ id: b.id, lat: b.lat, lng: b.lng }));
}
async function nearestBall(env, world, pos) {
  let best = null;
  for (const b of await nearBalls(env, world, pos, RULES.SPACING_M)) {
    const d = distanceM(pos, b);
    if (d < RULES.SPACING_M && (!best || d < best.d)) best = { ...b, d };
  }
  return best;
}

const meView = (u) => ({
  id: u.id, name: u.username, xp: u.xp, tokens: u.tokens, orbs: u.orbs, track: u.track,
  icon: u.icon, style: u.style, owned: JSON.parse(u.owned), owner: !!u.is_owner, tz: u.tz,
  claimedToday: u.last_day === localDay(now(), u.tz)
});
const freshUser = (env, id) => first(env, 'SELECT * FROM users WHERE id=?', id);

async function sync(env, user, world, body) {
  let pos = null;
  if (body.pos) {
    pos = readPos(body.pos);
    try { await move(env, user, world, pos, false); } catch (e) { if (!(e instanceof Fail)) throw e; }
  }
  const v = body.view || {};
  const nums = [v.s, v.w, v.n, v.e].map(Number);
  if (!nums.every(Number.isFinite)) throw new Fail('view', 'No map area given.');
  const half = RULES.MAX_VIEW_DEG / 2;
  const clamp = (a, b) => { const mid = (a + b) / 2, r = Math.min(Math.abs(b - a) / 2, half); return [mid - r, mid + r]; };
  const [s, n] = clamp(nums[0], nums[2]);
  const [w, e] = clamp(nums[1], nums[3]);
  const viewCells = cellsFor([{ lat: s, lng: w }, { lat: n, lng: e }], 4000);
  const nearCells = pos ? cellsAround(pos, RULES.NOTIFY_M) : [];
  const cells = [...new Set([...viewCells, ...nearCells])];
  const sum = await first(env, 'SELECT COALESCE(SUM(v),0) AS v FROM regions WHERE world=?1 AND c IN (SELECT value FROM json_each(?2))',
    world, J([...cells, LONG_CELL]));
  const ver = `${world}:${cells.length}:${Math.min(...cells)}:${Math.max(...cells)}:${sum.v}`;
  const attacks = await attacksOn(env, user, world);
  if (ver === body.ver) return { ver, same: true, attacks, me: meView(user) };

  const wanted = J([...viewCells, LONG_CELL]);
  const [balls, links, fields, latest, nearby] = (await env.DB.batch([
    q(env, `SELECT b.id, b.lat, b.lng, b.owner, b.created_at, u.username AS name, u.icon,
              (SELECT COUNT(*) FROM links WHERE a=b.id) + (SELECT COUNT(*) FROM links WHERE b=b.id) AS links
            FROM balls b JOIN users u ON u.id=b.owner
            WHERE b.world=?1 AND b.c IN (SELECT value FROM json_each(?2)) LIMIT 600`, world, J(cells)),
    q(env, `SELECT l.id, l.owner, l.a, l.b, x.lat AS alat, x.lng AS alng, y.lat AS blat, y.lng AS blng
            FROM links l JOIN balls x ON x.id=l.a JOIN balls y ON y.id=l.b
            WHERE l.id IN (SELECT link_id FROM link_cells WHERE world=?1 AND c IN (SELECT value FROM json_each(?2))) LIMIT 900`, world, wanted),
    q(env, `SELECT f.id, f.owner, x.lat AS alat, x.lng AS alng, y.lat AS blat, y.lng AS blng, z.lat AS clat, z.lng AS clng
            FROM fields f JOIN balls x ON x.id=f.b1 JOIN balls y ON y.id=f.b2 JOIN balls z ON z.id=f.b3
            WHERE f.id IN (SELECT field_id FROM field_cells WHERE world=?1 AND c IN (SELECT value FROM json_each(?2))) LIMIT 600`, world, wanted),
    q(env, 'SELECT COALESCE(MAX(id),0) AS id FROM balls'),
    q(env, `SELECT b.id, b.lat, b.lng, b.owner, u.username AS name FROM balls b JOIN users u ON u.id=b.owner
            WHERE b.world=?1 AND b.c IN (SELECT value FROM json_each(?2)) AND b.id>?3 AND b.owner<>?4 LIMIT 20`,
      world, J(nearCells), Number.isInteger(body.since) ? body.since : Number.MAX_SAFE_INTEGER, user.id)
  ])).map((r) => r.results);
  const alerts = pos
    ? nearby.map((b) => ({ id: b.id, lat: b.lat, lng: b.lng, by: b.name, dist: distanceM(pos, b) })).filter((a) => a.dist <= RULES.NOTIFY_M)
    : [];
  return { ver, balls, links, fields, alerts, attacks, latest: latest[0].id, me: meView(user) };
}

/* ---------- defending ---------- */
const linkCount = '(SELECT COUNT(*) FROM links WHERE a=b.id) + (SELECT COUNT(*) FROM links WHERE b=b.id)';

/** The meter as it stands now, without writing anything. */
async function peek(env, ballId, full) {
  const t = now();
  const row = await first(env, 'SELECT drained, at FROM battles WHERE ball_id=?', ballId);
  const holds = await all(env, "SELECT type, started_at, last_tick FROM actions WHERE ball_id=? AND type IN ('destroy','recharge')", ballId);
  const live = holds.filter((h) => t - h.last_tick <= RULES.MAX_TICK_GAP_MS);
  const attackers = live.filter((h) => h.type === 'destroy').length;
  const at = row?.at ?? Math.min(t, ...holds.filter((h) => h.type === 'destroy').map((h) => h.started_at));
  const drained = attackers ? drainAt(row?.drained ?? 0, at, holds.map((h) => ({
    side: h.type === 'destroy' ? 1 : -1, from: h.started_at, until: h.last_tick + RULES.MAX_TICK_GAP_MS
  })), t, full) : 0; // nobody attacking: the ball is full again
  return { row, t, drained, full, attackers, defenders: live.length - attackers };
}

/** Saves the meter. Call before and after anyone joins or leaves, so each second is counted at the right rate. */
async function settle(env, ballId, full) {
  for (let tries = 0; ; tries++) {
    const s = await peek(env, ballId, full);
    if (!s.attackers) {
      if (s.row) await run(env, 'DELETE FROM battles WHERE ball_id=?', ballId);
      return s;
    }
    const saved = s.row
      ? await run(env, 'UPDATE battles SET drained=?, at=? WHERE ball_id=? AND at=? AND drained=?', s.drained, s.t, ballId, s.row.at, s.row.drained)
      : await run(env, 'INSERT OR IGNORE INTO battles VALUES (?,?,?)', ballId, s.drained, s.t);
    if (saved.meta.changes || tries > 2) return s; // someone else saved first: go again from their figure
  }
}

const view = (s) => ({ drained: Math.round(s.drained), full: s.full, attackers: s.attackers, defenders: s.defenders });

/** Ends a player's hold, counting their seconds up to this moment first. */
async function leave(env, userId) {
  const a = await first(env, 'SELECT type, ball_id FROM actions WHERE user_id=?', userId);
  if (!a) return;
  const ball = (a.type === 'destroy' || a.type === 'recharge')
    && await first(env, `SELECT id, ${linkCount} AS links FROM balls b WHERE id=?`, a.ball_id);
  if (ball) await settle(env, ball.id, destroySeconds(ball.links) * 1000);
  await cancelAction(env, userId);
  if (ball) await settle(env, ball.id, destroySeconds(ball.links) * 1000);
}

/** The player's balls that someone is holding Deactivate on right now. Never says who. */
async function attacksOn(env, user, world) {
  // CROSS JOIN starts from the few holds in progress, not from every ball the player owns.
  const balls = await all(env,
    `SELECT DISTINCT b.id, b.lat, b.lng, ${linkCount} AS links FROM actions a CROSS JOIN balls b ON b.id=a.ball_id
     WHERE a.type='destroy' AND a.world=?1 AND a.last_tick>?2 AND b.owner=?3`,
    world, now() - RULES.MAX_TICK_GAP_MS, user.id);
  const out = [];
  for (const b of balls) {
    const s = await peek(env, b.id, destroySeconds(b.links) * 1000);
    if (s.attackers) out.push({ id: b.id, lat: b.lat, lng: b.lng, ...view(s) });
  }
  return out;
}

/** Tells the owner at once, at most every 10 seconds per ball so a tapped button cannot flood them. */
async function warnOwner(env, world, ball, battle) {
  const t = now();
  if (await first(env, "SELECT 1 AS x FROM events WHERE kind='warn' AND who=? AND at>?", String(ball.id), t - 10_000)) return;
  await run(env, 'INSERT INTO events VALUES (?,?,?)', 'warn', String(ball.id), t);
  const subs = await subsOf(env, ball.owner);
  const data = { type: 'attack', id: ball.id, lat: ball.lat, lng: ball.lng, ...battle, test: world === TEST };
  await fanOut(env, subs.map((sub) => ({ sub, data })));
}

/** The owner holds the button; letting go is simply a cancel. */
async function rechargeStart(env, user, world, body) {
  const ball = await first(env, `SELECT id, lat, lng, owner, ${linkCount} AS links FROM balls b WHERE id=? AND world=?`, Number(body.ball), world);
  if (!ball) throw new Fail('gone', 'Too late. That energy ball is gone.', 404);
  if (ball.owner !== user.id) throw new Fail('own', 'You can only recharge your own energy balls.');
  const full = destroySeconds(ball.links) * 1000;
  if (!(await settle(env, ball.id, full)).attackers) throw new Fail('safe', 'Nothing is deactivating that ball now. It is safe.', 409);
  await leave(env, user.id);
  const id = random(18), t = now();
  await run(env, 'INSERT OR REPLACE INTO actions VALUES (?,?,?,?,?,?,?,?,?)', user.id, id, world, 'recharge', ball.id, ball.lat, ball.lng, t, t);
  return { id, battle: view(await settle(env, ball.id, full)) };
}

/* ---------- push ---------- */
async function deliver(env, items) {
  const keys = await vapid(env);
  const gone = [];
  await Promise.all(items.map(async ({ sub, data }) => {
    try {
      const status = await sendPush(sub, data, keys, config.push.subject);
      if (status === 404 || status === 410) gone.push(sub.endpoint);
      else if (status >= 300) console.error('push refused', status, new URL(sub.endpoint).hostname);
    } catch (e) { console.error('push failed', e.message); }
  }));
  if (gone.length) await run(env, 'DELETE FROM push_subs WHERE endpoint IN (SELECT value FROM json_each(?))', J(gone));
}

/** Sends straight away, splitting large groups across invocations that run side by side. */
async function fanOut(env, items) {
  if (!items.length) return;
  const chunks = [];
  for (let i = 0; i < items.length; i += PUSH_CHUNK) chunks.push(items.slice(i, i + PUSH_CHUNK));
  const [mine, ...rest] = chunks;
  if (rest.length > MAX_CHUNKS) console.error('more recipients than one free-plan send can reach', items.length);
  const secret = rest.length ? await internalSecret(env) : '';
  await Promise.all([
    deliver(env, mine),
    ...rest.slice(0, MAX_CHUNKS).map((chunk) => env.SELF
      ? env.SELF.fetch('https://energylink/internal/push', { method: 'POST', body: J({ secret, items: chunk }) })
      : deliver(env, chunk))
  ]);
}

async function announceBall(env, world, ball, by) {
  const cells = cellsAround(ball, RULES.NOTIFY_M);
  const rows = await all(env,
    `SELECT p.lat, p.lng, s.endpoint, s.p256dh, s.auth FROM presence p JOIN push_subs s ON s.user_id=p.user_id
     WHERE p.world=?1 AND p.c IN (SELECT value FROM json_each(?2)) AND p.at>?3 AND p.user_id<>?4`,
    world, J(cells), now() - RULES.PRESENCE_TTL_MS, by.id);
  await fanOut(env, rows
    .map((r) => ({ d: distanceM(r, ball), sub: { endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth } }))
    .filter((r) => r.d <= RULES.NOTIFY_M)
    .map((r) => ({ sub: r.sub, data: { type: 'ball', id: ball.id, by: by.username, dist: Math.round(r.d), lat: ball.lat, lng: ball.lng } })));
}

const subsOf = async (env, userId) => all(env, 'SELECT endpoint, p256dh, auth FROM push_subs WHERE user_id=?', userId);

/* ---------- actions that take time ---------- */
async function actionStart(env, ctx, user, world, body) {
  if (body.type === 'recharge') return rechargeStart(env, user, world, body); // no GPS: it works from anywhere
  const pos = await actable(env, user, world, body);
  const t = now();
  let ball = null, needMs = RULES.CHARGE_MS;
  if (body.type === 'create') {
    const near = await nearestBall(env, world, pos);
    if (near) throw new Fail('too_close', 'Too close to another energy ball. Move outside the red zone.', 409, { blockers: await blockers(env, world, pos) });
  } else if (body.type === 'destroy') {
    ball = await first(env,
      `SELECT id, lat, lng, owner, (SELECT COUNT(*) FROM links WHERE a=balls.id) + (SELECT COUNT(*) FROM links WHERE b=balls.id) AS links
       FROM balls WHERE id=? AND world=?`, Number(body.ball), world);
    if (!ball) throw new Fail('gone', 'That energy ball is already gone.', 404);
    if (ball.owner === user.id) throw new Fail('own', 'You cannot deactivate your own energy ball.');
    if (distanceM(pos, ball) > RULES.REACH_M) throw new Fail('too_far', 'Stand on the energy ball (within 65 ft) to deactivate it.');
    if (world === REAL && user.orbs < 1) throw new Fail('no_orbs', 'You need a deactivation orb. You get one each day you log in.');
    needMs = destroySeconds(ball.links) * 1000;
  } else throw new Fail('type', 'Unknown action.');
  const id = random(18);
  await leave(env, user.id); // one hold at a time, ended only once the new one is allowed
  if (ball) await settle(env, ball.id, needMs); // clears the meter left by an earlier, abandoned attack
  await run(env, 'INSERT OR REPLACE INTO actions VALUES (?,?,?,?,?,?,?,?,?)', user.id, id, world, body.type, ball?.id ?? null, pos.lat, pos.lng, t, t);
  if (ball) {
    const battle = view(await settle(env, ball.id, needMs));
    ctx.waitUntil(warnOwner(env, world, ball, battle).catch((e) => console.error('warn', e.message)));
    return { id, needMs, battle };
  }
  return { id, needMs, blockers: body.type === 'create' ? await blockers(env, world, pos) : undefined };
}

const cancelAction = (env, userId) => run(env, 'DELETE FROM actions WHERE user_id=?', userId);

async function heldAction(env, user, world, body) {
  const a = await first(env, 'SELECT * FROM actions WHERE user_id=? AND id=? AND world=?', user.id, String(body.id), world);
  if (!a) throw new Fail('cancelled', 'That charge was cancelled.', 409);
  if (a.type === 'lost') {
    await cancelAction(env, user.id);
    throw new Fail('lost', 'Too late. Your energy ball was drained.', 409);
  }
  if (a.type === 'won') return { a, pos: null }; // someone else on your side finished it
  if (now() - a.last_tick > RULES.MAX_TICK_GAP_MS) {
    await leave(env, user.id);
    throw new Fail('interrupted', 'Contact was lost, so the hold was cancelled.', 409);
  }
  if (a.type === 'recharge') return { a, pos: null };
  const pos = readPos(body.pos);
  if (pos.acc <= RULES.MAX_ACCURACY_M && distanceM(pos, { lat: a.lat, lng: a.lng }) > RULES.WALK_AWAY_M) {
    await leave(env, user.id);
    throw new Fail('walked', 'You walked away, so the hold was cancelled.', 409);
  }
  return { a, pos };
}

async function won(env, user, a) {
  await cancelAction(env, user.id);
  return { destroyed: a.ball_id, me: meView(await freshUser(env, user.id)) };
}

async function actionTick(env, user, world, body) {
  const { a, pos } = await heldAction(env, user, world, body);
  if (a.type === 'won') return won(env, user, a);
  if (pos && pos.acc > RULES.MAX_ACCURACY_M) return { ok: false, weak: true };
  await run(env, 'UPDATE actions SET last_tick=? WHERE user_id=?', now(), user.id);
  if (a.type === 'create') return { ok: true };
  const ball = await first(env, `SELECT id, ${linkCount} AS links FROM balls b WHERE id=?`, a.ball_id);
  if (!ball) { await cancelAction(env, user.id); throw new Fail('gone', 'That energy ball is already gone.', 404); }
  const state = await settle(env, ball.id, destroySeconds(ball.links) * 1000);
  // Every attacker let go first: the defender wins.
  if (a.type === 'recharge' && !state.attackers) { await cancelAction(env, user.id); return { ok: true, saved: true }; }
  return { ok: true, battle: view(state) };
}

async function actionFinish(env, ctx, user, world, body) {
  const { a } = await heldAction(env, user, world, body);
  if (a.type === 'won') return won(env, user, a);
  if (a.type === 'recharge') throw new Fail('update', 'Close and reopen the game to get the latest version.', 409);
  const pos = await actable(env, user, world, body);
  const t = now();
  if (a.type === 'create') {
    const elapsed = t - a.started_at;
    if (elapsed < RULES.CHARGE_MS - 200) throw new Fail('too_soon', 'Keep holding.', 425, { needMs: RULES.CHARGE_MS - elapsed });
    // The ball goes where the hold began. One statement checks the spacing and inserts, so two players cannot race.
    const at = { lat: a.lat, lng: a.lng };
    const box = bboxAround(at, RULES.SPACING_M);
    const k = M_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
    const xp = world === REAL ? RULES.XP.ball : 0;
    const [made] = await env.DB.batch([
      q(env,
        `INSERT INTO balls (world, c, lat, lng, owner, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM actions WHERE user_id=?5 AND id=?7)
         AND NOT EXISTS (SELECT 1 FROM balls WHERE world=?1 AND c IN (SELECT value FROM json_each(?8))
           AND lat BETWEEN ?9 AND ?10 AND lng BETWEEN ?11 AND ?12
           AND (lat-?3)*(lat-?3)*?13 + (lng-?4)*(lng-?4)*?14 < ?15)
         RETURNING id`,
        world, cellOf(a.lat, a.lng), a.lat, a.lng, user.id, t, a.id, J(cellsInBox(box)),
        box.s, box.n, box.w, box.e, M_PER_DEG * M_PER_DEG, k * k, RULES.SPACING_M * RULES.SPACING_M),
      q(env, 'UPDATE users SET xp = xp + ? WHERE id=? AND changes() > 0', xp, user.id),
      bump(env, world, [cellOf(a.lat, a.lng)]),
      q(env, 'DELETE FROM actions WHERE user_id=?', user.id)
    ]);
    const id = made.results[0]?.id;
    if (!id) throw new Fail('too_close', 'Another energy ball appeared too close. Move and try again.', 409);
    const ball = { id, ...at };
    ctx.waitUntil(announceBall(env, world, ball, user).catch((e) => console.error('announce', e.message)));
    return { ball, xp, me: meView(await freshUser(env, user.id)) };
  }
  // Deactivation
  const ball = await first(env, 'SELECT id, lat, lng, c, owner FROM balls WHERE id=? AND world=?', a.ball_id, world);
  if (!ball) { await cancelAction(env, user.id); throw new Fail('gone', 'That energy ball is already gone. Your orb was not spent.', 404); }
  const links = await all(env, 'SELECT id, a, b FROM links WHERE a=?1 OR b=?1', ball.id);
  const state = await settle(env, ball.id, destroySeconds(links.length) * 1000);
  if (state.drained < state.full - 250) throw new Fail('too_soon', 'Keep holding.', 425, { battle: view(state) });
  if (distanceM(pos, ball) > RULES.REACH_M + 5) throw new Fail('too_far', 'Stand on the energy ball to deactivate it.');
  const touched = await all(env,
    `SELECT c FROM link_cells WHERE link_id IN (SELECT id FROM links WHERE a=?1 OR b=?1)
     UNION SELECT c FROM field_cells WHERE field_id IN (SELECT id FROM fields WHERE b1=?1 OR b2=?1 OR b3=?1)`, ball.id);
  const gone = 'NOT EXISTS (SELECT 1 FROM balls WHERE id=?1)';
  const spend = world === REAL;
  const live = t - RULES.MAX_TICK_GAP_MS;
  const [removed] = await env.DB.batch([
    q(env, `DELETE FROM balls WHERE id=?1 AND (?3=0 OR EXISTS (SELECT 1 FROM users WHERE id=?2 AND orbs>0))
            AND EXISTS (SELECT 1 FROM actions WHERE user_id=?2 AND id=?4 AND type='destroy')`, ball.id, user.id, spend ? 1 : 0, a.id),
    // Every attacker still holding at the end spends an orb.
    q(env, `UPDATE users SET orbs = orbs - ?2 WHERE changes() > 0 AND orbs > 0
            AND id IN (SELECT user_id FROM actions WHERE ball_id=?1 AND type='destroy' AND last_tick>=?3)`, ball.id, spend ? 1 : 0, live),
    q(env, `UPDATE actions SET type = CASE type WHEN 'destroy' THEN 'won' ELSE 'lost' END
            WHERE ${gone} AND ball_id=?1 AND type IN ('destroy','recharge') AND last_tick>=?2`, ball.id, live),
    q(env, `DELETE FROM battles WHERE ${gone} AND ball_id=?1`, ball.id),
    q(env, `DELETE FROM field_cells WHERE ${gone} AND field_id IN (SELECT id FROM fields WHERE b1=?1 OR b2=?1 OR b3=?1)`, ball.id),
    q(env, `DELETE FROM fields WHERE ${gone} AND (b1=?1 OR b2=?1 OR b3=?1)`, ball.id),
    q(env, `DELETE FROM link_cells WHERE ${gone} AND link_id IN (SELECT id FROM links WHERE a=?1 OR b=?1)`, ball.id),
    q(env, `DELETE FROM links WHERE ${gone} AND (a=?1 OR b=?1)`, ball.id),
    q(env, "UPDATE meta SET v = v + 1 WHERE k='link_v'"),
    bump(env, world, [ball.c, ...touched.map((r) => r.c)])
  ]);
  const hold = await first(env, 'SELECT type FROM actions WHERE user_id=?', user.id);
  await cancelAction(env, user.id);
  if (!removed.meta.changes && hold?.type !== 'won') throw new Fail('no_orbs', 'Nothing was deactivated and no orb was spent.', 409);
  return { destroyed: ball.id, me: meView(await freshUser(env, user.id)) };
}

/* ---------- linking ---------- */
async function link(env, user, world, body, attempt = 0) {
  const pos = await actable(env, user, world, body);
  const [lo, hi] = [Number(body.a), Number(body.b)].sort((x, y) => x - y);
  if (!(lo > 0) || !(hi > lo)) throw new Fail('pick', 'Pick two different energy balls.');
  const version = await first(env, "SELECT v FROM meta WHERE k='link_v'");
  const ends = await all(env, 'SELECT id, lat, lng, c, owner FROM balls WHERE world=?1 AND id IN (?2, ?3) ORDER BY id', world, lo, hi);
  if (ends.length !== 2 || ends.some((b) => b.owner !== user.id)) throw new Fail('own', 'You can only link your own energy balls.');
  const [p1, p2] = ends;
  if (Math.min(distanceM(pos, p1), distanceM(pos, p2)) > RULES.REACH_M) throw new Fail('too_far', 'Stand at one of the two balls (within 65 ft) to link them.');
  if (Math.abs(p1.lng - p2.lng) > 180) throw new Fail('long', 'That link is too long.');
  if (await first(env, 'SELECT 1 AS x FROM links WHERE a=? AND b=?', lo, hi)) throw new Fail('linked', 'Those balls are already linked.', 409);

  const cells = cellsFor([p1, p2]);
  const select = `SELECT u.username AS name, x.lat AS alat, x.lng AS alng, y.lat AS blat, y.lng AS blng
    FROM links l JOIN balls x ON x.id=l.a JOIN balls y ON y.id=l.b JOIN users u ON u.id=l.owner`;
  // A very long new link is checked against every link; a normal one only against those nearby and the long ones.
  const others = cells[0] === LONG_CELL
    ? await all(env, `${select} WHERE l.world=?`, world)
    : await all(env, `${select} WHERE l.id IN (SELECT link_id FROM link_cells WHERE world=?1 AND c IN (SELECT value FROM json_each(?2)))`, world, J([...cells, LONG_CELL]));
  const hit = others.find((o) => segmentsCross(p1, p2, { lat: o.alat, lng: o.alng }, { lat: o.blat, lng: o.blng }));
  if (hit) throw new Fail('crosses', `That link would cross a link made by ${hit.name}.`, 409);

  // Every ball already linked to both ends completes a field.
  const thirds = await all(env,
    `SELECT id, lat, lng FROM balls WHERE id IN (
       SELECT CASE WHEN a=?1 THEN b ELSE a END FROM links WHERE a=?1 OR b=?1
       INTERSECT SELECT CASE WHEN a=?2 THEN b ELSE a END FROM links WHERE a=?2 OR b=?2)`, lo, hi);
  const fields = thirds.map((third) => {
    const area = triangleAreaHa(p1, p2, third);
    const [b1, b2, b3] = [lo, hi, third.id].sort((x, y) => x - y);
    return { b1, b2, b3, area, xp: fieldXp(area), cells: cellsFor([p1, p2, third]) };
  });
  const xp = world === REAL ? RULES.XP.link + fields.reduce((n, f) => n + f.xp, 0) : 0;
  const t = now();
  const made = 'EXISTS (SELECT 1 FROM links WHERE a=?2 AND b=?3 AND created_at=?4)';
  const [inserted] = await env.DB.batch([
    q(env,
      `INSERT OR IGNORE INTO links (world, owner, a, b, created_at) SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT v FROM meta WHERE k='link_v')=?6 AND (SELECT COUNT(*) FROM balls WHERE id IN (?3, ?4) AND owner=?2)=2`,
      world, user.id, lo, hi, t, version.v),
    q(env, 'UPDATE users SET xp = xp + ? WHERE id=? AND changes() > 0', xp, user.id),
    q(env, `INSERT OR IGNORE INTO link_cells (world, c, link_id) SELECT ?1, j.value, l.id FROM links l, json_each(?5) j
            WHERE l.a=?2 AND l.b=?3 AND l.created_at=?4`, world, lo, hi, t, J(cells)),
    q(env, `INSERT OR IGNORE INTO fields (world, owner, b1, b2, b3, area_ha, created_at)
            SELECT ?1, ?5, j.value->>'b1', j.value->>'b2', j.value->>'b3', j.value->>'area', ?4 FROM json_each(?6) j WHERE ${made}`,
      world, lo, hi, t, user.id, J(fields)),
    q(env, `INSERT OR IGNORE INTO field_cells (world, c, field_id) SELECT ?1, k.value, f.id FROM json_each(?2) j
            JOIN fields f ON f.b1=j.value->>'b1' AND f.b2=j.value->>'b2' AND f.b3=j.value->>'b3',
            json_each(j.value->'cells') k`, world, J(fields)),
    q(env, "UPDATE meta SET v = v + 1 WHERE k='link_v'"),
    bump(env, world, [p1.c, p2.c, ...cells, ...fields.flatMap((f) => f.cells)])
  ]);
  if (!inserted.meta.changes) {
    if (attempt < 2) return link(env, user, world, body, attempt + 1);
    throw new Fail('busy', 'The map changed while linking. Try again.', 409);
  }
  // The corners of any new fields, so the player can watch them fill in.
  const formed = thirds.map((third) => [p1, p2, third].map(({ lat, lng }) => ({ lat, lng })));
  return { linked: [lo, hi], fields: fields.length, formed, xp, me: meView(await freshUser(env, user.id)) };
}

/* ---------- daily reward, shop ---------- */
async function daily(env, user) {
  const day = localDay(now(), user.tz);
  const r = await run(env,
    `UPDATE users SET orbs = orbs + 1, tokens = tokens + CASE WHEN track >= ?2 THEN ?3 ELSE 0 END,
       track = CASE WHEN track >= ?2 THEN 0 ELSE track + 1 END, last_day = ?4
     WHERE id=?1 AND last_day < ?4`,
    user.id, RULES.TRACK_LENGTH - 1, RULES.DAILY_TOKENS, day);
  const fresh = await freshUser(env, user.id);
  const claimed = r.meta.changes > 0;
  // `slot` is the square of the track just filled, 1 to 7.
  const slot = claimed && fresh.track === 0 ? RULES.TRACK_LENGTH : fresh.track;
  return { claimed, slot, tokens: claimed && slot === RULES.TRACK_LENGTH ? RULES.DAILY_TOKENS : 0, me: meView(fresh) };
}

const shopItem = (id) => [...catalog.icons, ...catalog.styles].find((i) => i.id === id);

async function buy(env, user, body) {
  const item = shopItem(body.item);
  if (!item) throw new Fail('item', 'That item does not exist.', 404);
  const r = await run(env,
    `UPDATE users SET tokens = tokens - ?2, owned = json_insert(owned, '$[#]', ?3)
     WHERE id=?1 AND tokens >= ?2 AND NOT EXISTS (SELECT 1 FROM json_each(users.owned) WHERE value=?3)`,
    user.id, item.price, item.id);
  const fresh = await freshUser(env, user.id);
  if (!r.meta.changes) throw new Fail('buy', JSON.parse(fresh.owned).includes(item.id) ? 'You already own that.' : 'Not enough tokens.', 409);
  return { me: meView(fresh) };
}

async function equip(env, user, body) {
  const item = shopItem(body.item);
  if (!item || !(item.price === 0 || JSON.parse(user.owned).includes(item.id))) throw new Fail('item', 'You do not own that.');
  const column = catalog.icons.includes(item) ? 'icon' : 'style';
  await run(env, `UPDATE users SET ${column}=? WHERE id=?`, item.id, user.id);
  // Other players see the new icon the next time they look at the area.
  if (column === 'icon') await run(env, 'UPDATE regions SET v = v + 1 WHERE c IN (SELECT c FROM balls WHERE owner=?)', user.id);
  return { me: meView(await freshUser(env, user.id)) };
}

/* ---------- visitors (same rules as the AI Showcase owner page) ---------- */
const VISIT_GAP = 30 * 60_000;
const BOTS = /bot|crawl|spider|preview|facebookexternalhit|headless|lighthouse/i;

// One visit = one browser opening the site after at least 30 minutes away.
// Only a salted hash of the browser's random ID and the referring site's name are kept.
async function recordVisit(env, ctx, req, body) {
  const raw = typeof body.visitor === 'string' && /^[A-Za-z0-9-]{16,64}$/.test(body.visitor) ? body.visitor : null;
  if (!raw || (!env.COUNT_ALL && BOTS.test(req.headers.get('User-Agent') || ''))) return {};
  if ((await userFor(env, body.t))?.is_owner) return {};
  const id = await sha((await salt(env)) + 'visit:' + raw);
  const t = now();
  const known = await first(env, 'SELECT last_at FROM visitors WHERE id=?', id);
  if (known && t - known.last_at < VISIT_GAP) {
    await run(env, 'UPDATE visitors SET last_at=? WHERE id=?', t, id);
    return {};
  }
  try { await rateLimit(env, 'visit', await ipHash(req, env), 60); } catch (e) { if (e instanceof Fail) return {}; throw e; }
  const source = typeof body.source === 'string' && /^[a-z0-9.-]{1,80}$/i.test(body.source) ? body.source.toLowerCase() : '';
  await env.DB.batch([
    q(env, 'INSERT INTO visitors VALUES (?1,?2,?2) ON CONFLICT(id) DO UPDATE SET last_at=?2', id, t),
    q(env, 'INSERT INTO visits (visitor, at, is_new, source) VALUES (?,?,?,?)', id, t, known ? 0 : 1, source)
  ]);
  if (await first(env, "SELECT 1 AS x FROM meta WHERE k='visit_push' AND v='1'")) {
    const subs = await all(env, 'SELECT s.endpoint, s.p256dh, s.auth FROM push_subs s JOIN users u ON u.id=s.user_id WHERE u.is_owner=1');
    ctx.waitUntil(fanOut(env, subs.map((sub) => ({ sub, data: { type: 'visit', fresh: !known, source } }))));
  }
  return {};
}

const ADMIN = {
  async pulse(env, body) {
    const after = Number(body.after) || 0;
    const row = await first(env, 'SELECT COUNT(*) AS visits, COALESCE(SUM(is_new),0) AS fresh, MAX(n) AS latest FROM visits WHERE n>?', after);
    return { visits: row.visits, fresh: row.fresh, latest: row.latest ?? after };
  },
  // `tz` is the browser's getTimezoneOffset(), so days start at the owner's midnight.
  async stats(env, body) {
    const shift = Math.min(Math.max(parseInt(body.tz, 10) || 0, -900), 900) * 60_000;
    const today = Math.floor((now() - shift) / DAY) * DAY + shift;
    const start = today - 13 * DAY;
    const span = (since) => q(env, 'SELECT COUNT(*) AS visits, COUNT(DISTINCT visitor) AS visitors FROM visits WHERE at>=?', since);
    const [day, week, month, ever, days, sources, recent, game, flags] = (await env.DB.batch([
      span(today), span(today - 6 * DAY), span(today - 29 * DAY), span(0),
      q(env, 'SELECT CAST((at-?1)/86400000 AS INTEGER) AS day, COUNT(*) AS visits, SUM(is_new) AS fresh FROM visits WHERE at>=?1 GROUP BY day', start),
      q(env, 'SELECT source AS name, COUNT(*) AS n FROM visits WHERE at>=? GROUP BY source ORDER BY n DESC LIMIT 8', today - 29 * DAY),
      q(env, 'SELECT at, is_new, source FROM visits ORDER BY n DESC LIMIT 10'),
      q(env, 'SELECT (SELECT COUNT(*) FROM users) AS players, (SELECT COUNT(*) FROM balls WHERE world=0) AS balls, (SELECT COUNT(*) FROM fields WHERE world=0) AS fields'),
      q(env, "SELECT k, v FROM meta WHERE k IN ('visit_push', 'backup_key')")
    ])).map((r) => r.results);
    const byDay = new Map(days.map((d) => [d.day, d]));
    return {
      today: day[0], week: week[0], month: month[0], all: ever[0], sources, recent, game: game[0],
      days: Array.from({ length: 14 }, (_, i) => ({ at: start + i * DAY, visits: byDay.get(i)?.visits || 0, fresh: byDay.get(i)?.fresh || 0 })),
      visitPush: flags.some((f) => f.k === 'visit_push' && f.v === '1'),
      backupKey: flags.some((f) => f.k === 'backup_key')
    };
  },
  async notify(env, body) {
    await run(env, "INSERT INTO meta VALUES ('visit_push', ?1) ON CONFLICT(k) DO UPDATE SET v=?1", body.on ? '1' : '0');
    return { ok: true };
  },
  async 'backup-key'(env, body) {
    const spki = typeof body.spki === 'string' && /^[A-Za-z0-9+/=]{300,900}$/.test(body.spki) ? body.spki : null;
    if (!spki) throw new Fail('key', 'That backup key is not valid.');
    await run(env, "INSERT INTO meta VALUES ('backup_key', ?1) ON CONFLICT(k) DO UPDATE SET v=?1", spki);
    return { ok: true };
  },
  // A stand-in opponent for trying deactivation in the private test world.
  async dummy(env, body) {
    const pos = readPos(body.pos);
    if (await nearestBall(env, TEST, pos)) throw new Fail('too_close', 'Too close to another test ball.', 409);
    await run(env, "INSERT OR IGNORE INTO users (username, tz, recovery_hash, created_at) VALUES ('~rival', 'UTC', '', ?)", now());
    const rival = await first(env, "SELECT id FROM users WHERE username='~rival'");
    await env.DB.batch([
      q(env, 'INSERT INTO balls (world, c, lat, lng, owner, created_at) VALUES (1,?,?,?,?,?)', cellOf(pos.lat, pos.lng), pos.lat, pos.lng, rival.id, now()),
      bump(env, TEST, [cellOf(pos.lat, pos.lng)])
    ]);
    return { ok: true };
  },
  async 'dummy-attack'(env, body, user, ctx) {
    const ball = await first(env, `SELECT id, lat, lng, owner, ${linkCount} AS links FROM balls b WHERE owner=? AND world=1 ORDER BY id DESC`, user.id);
    if (!ball) throw new Fail('gone', 'Charge a test ball first.', 404);
    await run(env, "INSERT OR IGNORE INTO users (username, tz, recovery_hash, created_at) VALUES ('~rival', 'UTC', '', ?)", now());
    const rival = await first(env, "SELECT id FROM users WHERE username='~rival'");
    const t = now(), full = destroySeconds(ball.links) * 1000;
    // Nothing ticks for a pretend rival, so its contact time is set ahead: it gives up after 30 seconds.
    await run(env, 'DELETE FROM battles WHERE ball_id=?', ball.id);
    await run(env, "INSERT OR REPLACE INTO actions VALUES (?,?,1,'destroy',?,?,?,?,?)", rival.id, random(18), ball.id, ball.lat, ball.lng, t, t + 30_000 - RULES.MAX_TICK_GAP_MS);
    ctx.waitUntil(warnOwner(env, TEST, ball, { drained: 0, full, attackers: 1, defenders: 0 }).catch((e) => console.error('warn', e.message)));
    return { id: ball.id };
  },
  async 'reset-test'(env) {
    await env.DB.batch([
      q(env, 'DELETE FROM battles WHERE ball_id IN (SELECT id FROM balls WHERE world=1)'),
      ...['balls', 'links', 'link_cells', 'fields', 'field_cells', 'presence'].map((t) => q(env, `DELETE FROM ${t} WHERE world=1`)),
      q(env, 'UPDATE regions SET v = v + 1 WHERE world=1')
    ]);
    return { ok: true };
  }
};

/* ---------- routing ---------- */
async function api(path, env, ctx, req, body) {
  if (AUTH[path.slice(5)] && path.startsWith('auth/')) return AUTH[path.slice(5)](env, body, req);
  if (path === 'visit') return recordVisit(env, ctx, req, body);

  const user = await userFor(env, body.t);
  if (!user) throw new Fail('signed_out', 'Please sign in.', 401);
  if (body.sim && !user.is_owner) throw new Fail('not_owner', 'Only the owner can use the test world.', 403);
  const world = body.sim ? TEST : REAL;

  if (path.startsWith('admin/')) {
    const fn = ADMIN[path.slice(6)];
    if (!user.is_owner) throw new Fail('not_owner', 'This page is for the game owner.', 403);
    if (fn) return fn(env, body, user, ctx);
  }
  switch (path) {
    case 'me': return { me: meView(user), vapid: (await vapid(env)).publicKey };
    case 'logout': await run(env, 'DELETE FROM sessions WHERE token_hash=?', await sha(body.t)); return {};
    case 'daily': return daily(env, user);
    case 'sync': return sync(env, user, world, body);
    case 'ball': {
      const b = await first(env,
        `SELECT b.id, b.lat, b.lng, b.owner, b.created_at, u.username AS name, u.icon,
           (SELECT COUNT(*) FROM links WHERE a=b.id) + (SELECT COUNT(*) FROM links WHERE b=b.id) AS links,
           (SELECT COUNT(*) FROM fields WHERE b1=b.id OR b2=b.id OR b3=b.id) AS fields
         FROM balls b JOIN users u ON u.id=b.owner WHERE b.id=? AND b.world=?`, Number(body.id), world);
      if (!b) throw new Fail('gone', 'That energy ball is gone.', 404);
      return { ball: { ...b, seconds: destroySeconds(b.links) } };
    }
    case 'my-balls': {
      const balls = await all(env, 'SELECT id, lat, lng, created_at FROM balls WHERE owner=? AND world=? ORDER BY id DESC LIMIT 500', user.id, world);
      const links = await all(env, 'SELECT a, b FROM links WHERE owner=? AND world=? LIMIT 1500', user.id, world);
      return { balls, links };
    }
    case 'action/start': return actionStart(env, ctx, user, world, body);
    case 'action/tick': return actionTick(env, user, world, body);
    case 'action/finish': return actionFinish(env, ctx, user, world, body);
    case 'action/cancel': if (await first(env, 'SELECT 1 AS x FROM actions WHERE user_id=? AND id=?', user.id, String(body.id))) await leave(env, user.id); return {};
    case 'link': return link(env, user, world, body);
    case 'shop/buy': return buy(env, user, body);
    case 'shop/equip': return equip(env, user, body);
    case 'push/subscribe': {
      const s = body.sub || {};
      if (!allowedEndpoint(s.endpoint, config.push.allowedHosts) || !/^[\w-]{80,100}$/.test(s.keys?.p256dh) || !/^[\w-]{16,32}$/.test(s.keys?.auth))
        throw new Fail('push', 'This browser gave a notification address the game does not accept.');
      await env.DB.batch([
        q(env, 'INSERT OR REPLACE INTO push_subs VALUES (?,?,?,?,?)', s.endpoint, user.id, s.keys.p256dh, s.keys.auth, now()),
        // Keep the five newest devices.
        q(env, 'DELETE FROM push_subs WHERE user_id=?1 AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE user_id=?1 ORDER BY created_at DESC LIMIT 5)', user.id)
      ]);
      return {};
    }
    case 'push/unsubscribe': await run(env, 'DELETE FROM push_subs WHERE endpoint=? AND user_id=?', String(body.endpoint), user.id); return {};
    case 'push/test': {
      await rateLimit(env, 'pushtest', String(user.id), 20);
      const subs = await subsOf(env, user.id);
      await deliver(env, subs.map((sub) => ({ sub, data: { type: 'test' } })));
      return { sent: subs.length };
    }
  }
  throw new Fail('not_found', 'Not found.', 404);
}

function reply(env, data, status = 200) {
  return new Response(J(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': origin(env), Vary: 'Origin' }
  });
}

export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname.replace(/^\/+|\/+$/g, '');
    try {
      if (req.method === 'GET') return reply(env, { ok: true, game: 'EnergyLink' });
      if (req.method !== 'POST') return reply(env, { error: 'Not allowed.' }, 405);
      const text = await req.text();
      if (text.length > 60_000) throw new Fail('big', 'Request too large.', 413);
      let body;
      try { body = JSON.parse(text || '{}'); } catch { throw new Fail('json', 'Bad request.'); }
      if (!body || typeof body !== 'object') throw new Fail('json', 'Bad request.');

      if (path === 'internal/push') {
        if (body.secret !== (await internalSecret(env))) throw new Fail('not_found', 'Not found.', 404);
        await deliver(env, body.items || []);
        return reply(env, {});
      }
      // Requests are sent as plain text to avoid preflights, so the origin is checked here.
      // The session token travels in the body, never in a cookie.
      if (req.headers.get('Origin') !== origin(env)) throw new Fail('origin', 'Not allowed from this site.', 403);
      return reply(env, await api(path, env, ctx, req, body));
    } catch (e) {
      if (e instanceof Fail) return reply(env, { error: e.message, code: e.code, ...e.extra }, e.status);
      console.error(path, e.stack || e.message);
      if (/(exceeded|reached).{0,80}limit|daily.{0,40}limit|limit.{0,40}exceeded/i.test(e.message))
        return reply(env, { error: 'The game has used up its free allowance for today. Nothing is lost. It resets at midnight UTC.', code: 'daily_limit' }, 503);
      return reply(env, { error: 'Something went wrong on the server. Try again.', code: 'server' }, 500);
    }
  },
  // Hourly tidy-up. Last known locations are deleted 24 hours after they were recorded.
  async scheduled(_event, env) {
    const t = now();
    await env.DB.batch([
      q(env, 'DELETE FROM presence WHERE at<?', t - RULES.PRESENCE_TTL_MS),
      q(env, 'DELETE FROM sessions WHERE expires_at<?', t),
      q(env, 'DELETE FROM challenges WHERE expires_at<?', t),
      q(env, 'DELETE FROM events WHERE at<?', t - DAY),
      q(env, 'DELETE FROM actions WHERE last_tick<?', t - 3600_000)
    ]);
  }
};

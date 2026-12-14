import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createECDH, randomBytes } from 'node:crypto';
import { Miniflare } from 'miniflare4';
import { createRequire } from 'node:module';
const ece = createRequire(import.meta.url)('http_ece');
import { softKey } from './softkey.mjs';

const ORIGIN = 'http://localhost:8080';
let mf, db;
const pushes = [];

before(async () => {
  execSync('npx wrangler deploy --dry-run --outdir ../.test-build -c worker/wrangler.jsonc', { stdio: 'ignore' });
  mf = new Miniflare({
    modules: true, scriptPath: '.test-build/index.js', compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'test' }, bindings: { ORIGIN, RP_ID: 'localhost' },
    serviceBindings: { SELF: (req) => mf.dispatchFetch(req.url, { method: req.method, body: req.body, duplex: 'half' }) },
    outboundService: async (req) => {
      pushes.push({ url: req.url, headers: Object.fromEntries(req.headers), body: Buffer.from(await req.arrayBuffer()) });
      return new Response('', { status: req.url.includes('gone') ? 410 : 201 });
    }
  });
  db = await mf.getD1Database('DB');
  for (const file of readdirSync('worker/migrations').sort()) {
    const sql = readFileSync(`worker/migrations/${file}`, 'utf8').replace(/--.*$/gm, '');
    for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
});
after(() => mf.dispose());

async function call(path, body = {}, { origin = ORIGIN, ip = '1.2.3.4' } = {}) {
  const res = await mf.dispatchFetch(`http://api/${path}`, { method: 'POST', headers: { Origin: origin, 'CF-Connecting-IP': ip, 'User-Agent': 'Mozilla/5.0' }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
}
const ok = async (path, body, opt) => {
  const r = await call(path, body, opt);
  assert.equal(r.status, 200, `${path}: ${JSON.stringify(r)}`);
  return r;
};
async function player(name) {
  const key = softKey(ORIGIN, 'localhost');
  const o = await ok('auth/register/options', { username: name, tz: 'America/New_York' });
  const r = await ok('auth/register/verify', { cid: o.cid, response: key.register(o.options) });
  return { name, key, token: r.token, code: r.recoveryCode };
}
// Metres north and east of a point in Ormond Beach.
const at = (north, east, acc = 8) => ({ lat: 29.28 + north / 111195, lng: -81.06 + east / (111195 * Math.cos(29.28 * Math.PI / 180)), acc });
const forgetWhere = () => db.prepare('DELETE FROM presence').run();            // lets a test player "travel"
const fastForward = (ms) => db.batch([
  db.prepare('UPDATE actions SET started_at = started_at - ?').bind(ms),
  db.prepare('UPDATE battles SET at = at - ?').bind(ms)
]);

async function hold(p, start, pos, ms, extra = {}) {
  await forgetWhere();
  const a = await call('action/start', { t: p.token, pos, ...start, ...extra });
  if (a.status !== 200) return a;
  await fastForward(ms ?? a.needMs);
  return call('action/finish', { t: p.token, id: a.id, pos, ...extra });
}
const createAt = async (p, pos) => {
  const r = await hold(p, { type: 'create' }, pos);
  assert.equal(r.status, 200, JSON.stringify(r));
  return r.ball.id;
};
const linkAt = async (p, pos, a, b) => { await forgetWhere(); return call('link', { t: p.token, a, b, pos }); };

let ann, bob;

test('sign up, sign in, recover', async () => {
  ann = await player('Ann');
  bob = await player('Bob');
  assert.equal((await ok('me', { t: ann.token })).me.owner, true, 'first account owns the game');
  assert.equal((await ok('me', { t: bob.token })).me.owner, false);
  assert.equal((await call('auth/register/options', { username: 'ann' })).code, 'taken');

  const o = await ok('auth/login/options');
  const r = await ok('auth/login/verify', { cid: o.cid, response: bob.key.login(o.options) });
  assert.equal((await ok('me', { t: r.token })).me.name, 'Bob');
  assert.equal((await call('auth/login/verify', { cid: o.cid, response: bob.key.login(o.options) })).code, 'expired', 'a challenge works once');

  assert.equal((await call('auth/recover/options', { username: 'Bob', code: 'AAAA-AAAA-AAAA-AAAA' })).code, 'recovery');
  const ro = await ok('auth/recover/options', { username: 'Bob', code: bob.code });
  const fresh = softKey(ORIGIN, 'localhost');
  const rr = await ok('auth/recover/verify', { cid: ro.cid, response: fresh.register(ro.options) });
  assert.notEqual(rr.recoveryCode, bob.code);
  assert.equal((await call('me', { t: bob.token })).status, 401, 'old sessions end');
  assert.equal((await call('auth/recover/options', { username: 'Bob', code: bob.code })).code, 'recovery', 'the code works once');
  bob.token = rr.token;
});

test('requests from other sites are refused', async () => {
  assert.equal((await call('me', { t: ann.token }, { origin: 'https://evil.example' })).code, 'origin');
});

let A, B, C;
test('creating balls: timer, spacing, GPS quality, walking away', async () => {
  await forgetWhere();
  const weak = await call('action/start', { t: ann.token, type: 'create', pos: at(0, 0, 45) });
  assert.equal(weak.code, 'weak_gps');
  const fast = await call('action/start', { t: ann.token, type: 'create', pos: { ...at(0, 0), speed: 9 } });
  assert.equal(fast.code, 'too_fast');

  await forgetWhere();
  const a = await ok('action/start', { t: ann.token, type: 'create', pos: at(0, 0) });
  assert.equal(a.needMs, 10000);
  assert.equal((await call('action/finish', { t: ann.token, id: a.id, pos: at(0, 0) })).code, 'too_soon', 'server keeps time');
  assert.equal((await call('action/tick', { t: ann.token, id: a.id, pos: at(40, 0) })).code, 'walked');

  A = await createAt(ann, at(0, 0));
  assert.equal((await ok('me', { t: ann.token })).me.xp, 100);
  const near = await hold(bob, { type: 'create' }, at(0, 55)); // about 180 ft
  assert.equal(near.code, 'too_close');
  await forgetWhere();
  const clear = await ok('action/start', { t: bob.token, type: 'create', pos: at(0, -70) }); // about 230 ft
  await ok('action/cancel', { t: bob.token, id: clear.id });
  assert.equal(near.blockers.length, 1);
  B = await createAt(ann, at(0, 400));
  C = await createAt(ann, at(400, 0));
});

test('a lost connection cancels a hold', async () => {
  await forgetWhere();
  const a = await ok('action/start', { t: ann.token, type: 'create', pos: at(3000, 3000) });
  await db.prepare('UPDATE actions SET last_tick = last_tick - 9000, started_at = started_at - 10000').run();
  assert.equal((await call('action/finish', { t: ann.token, id: a.id, pos: at(3000, 3000) })).code, 'interrupted');
});

test('impossible jumps are rejected', async () => {
  await forgetWhere();
  await ok('action/start', { t: ann.token, type: 'create', pos: at(5000, 5000) });
  const r = await call('action/start', { t: ann.token, type: 'create', pos: at(9000, 9000) });
  assert.equal(r.code, 'jump');
});

test('linking and fields', async () => {
  assert.equal((await linkAt(ann, at(200, 200), A, B)).code, 'too_far');
  assert.equal((await linkAt(bob, at(0, 0), A, B)).code, 'own');
  assert.equal((await linkAt(ann, at(0, 0), A, B)).xp, 150);
  assert.equal((await linkAt(ann, at(0, 0), B, A)).code, 'linked');
  await linkAt(ann, at(0, 400), B, C);
  const last = await linkAt(ann, at(400, 0), C, A);
  assert.deepEqual(last.formed.map((f) => f.length), [3], 'the new field\'s corners come back for the animation');
  assert.equal(last.fields, 1, JSON.stringify(last));
  assert.equal(last.xp, 150 + 583); // 8 ha triangle
  assert.equal((await ok('me', { t: ann.token })).me.xp, 300 + 450 + 583);
});

test('no player may cross an existing link', async () => {
  const D = await createAt(bob, at(-300, 200));
  const E = await createAt(bob, at(330, 330));
  const r = await linkAt(bob, at(-300, 200), D, E);
  assert.equal(r.code, 'crosses', JSON.stringify(r));
  assert.match(r.error, /Ann/);
});

test('sync returns the area once, then says nothing changed', async () => {
  const view = { s: 29.27, w: -81.07, n: 29.29, e: -81.05 };
  const first = await ok('sync', { t: bob.token, view, pos: at(0, 0) });
  assert.equal(first.links.length, 3);
  assert.equal(first.fields.length, 1);
  assert.equal(first.balls.find((b) => b.id === A).links, 2);
  assert.equal(first.balls.find((b) => b.id === A).name, 'Ann');
  assert.equal((await ok('sync', { t: bob.token, view, pos: at(0, 0), ver: first.ver, since: first.latest })).same, true);
  const info = await ok('ball', { t: bob.token, id: A });
  assert.equal(info.ball.seconds, 30);
  assert.equal(info.ball.fields, 1);
});

test('daily reward and login track', async () => {
  const d = await ok('daily', { t: bob.token });
  assert.equal(d.claimed, true);
  assert.equal(d.me.orbs, 1);
  assert.equal((await ok('daily', { t: bob.token })).claimed, false);
  for (let day = 2; day <= 7; day++) {
    await db.prepare("UPDATE users SET last_day='2000-01-01' WHERE username='Bob'").run(); // missed days do not matter
    const r = await ok('daily', { t: bob.token });
    assert.equal(r.slot, day);
    assert.equal(r.tokens, day === 7 ? 100 : 0);
  }
  const me = (await ok('me', { t: bob.token })).me;
  assert.deepEqual([me.orbs, me.tokens, me.track], [7, 100, 0]);
});

test('shop', async () => {
  assert.equal((await call('shop/buy', { t: bob.token, item: 'crown' })).code, 'buy');
  assert.equal((await call('shop/equip', { t: bob.token, item: 'prism' })).code, 'item');
  assert.equal((await ok('shop/buy', { t: bob.token, item: 'prism' })).me.tokens, 0);
  assert.equal((await ok('shop/equip', { t: bob.token, item: 'prism' })).me.icon, 'prism');
});

test('deactivation: timer grows with links, costs one orb on success, removes links and fields', async () => {
  await forgetWhere();
  assert.equal((await call('action/start', { t: ann.token, type: 'destroy', ball: A, pos: at(0, 0) })).code, 'own');
  await forgetWhere();
  assert.equal((await call('action/start', { t: bob.token, type: 'destroy', ball: A, pos: at(100, 0) })).code, 'too_far');
  const short = await hold(bob, { type: 'destroy', ball: A }, at(0, 0), 20000);
  assert.equal(short.code, 'too_soon', 'two links need 30 s');
  assert.equal((await ok('me', { t: bob.token })).me.orbs, 7, 'no orb spent on failure');
  const done = await hold(bob, { type: 'destroy', ball: A }, at(0, 0));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.me.orbs, 6);
  const view = { s: 29.27, w: -81.07, n: 29.29, e: -81.05 };
  const s = await ok('sync', { t: bob.token, view });
  assert.equal(s.links.length, 1);
  assert.equal(s.fields.length, 0);
  assert.equal((await ok('me', { t: ann.token })).me.xp, 1333, 'earned XP stays');
});

test('push: players within 1 mile are told at once, encrypted correctly', async () => {
  const phones = [];
  const listeners = [['Cat', at(800, 800)], ['Dan', at(9000, 9000)]];
  for (let i = 0; i < 24; i++) listeners.push([`Crowd${i}`, at(1000 + i, 500)]); // more than one send batch
  for (const [name, where] of listeners) {
    const p = await player_(name);
    const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
    const auth = randomBytes(16);
    await ok('push/subscribe', { t: p.token, sub: { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } });
    await db.prepare('DELETE FROM presence WHERE user_id = (SELECT id FROM users WHERE username=?)').bind(name).run();
    await ok('sync', { t: p.token, pos: where, view: { s: 29.27, w: -81.07, n: 29.29, e: -81.05 } });
    phones.push({ name, ecdh, auth });
  }
  assert.equal((await call('push/subscribe', { t: ann.token, sub: { endpoint: 'https://evil.example/x', keys: {} } })).code, 'push');
  pushes.length = 0;
  await db.prepare('DELETE FROM presence WHERE user_id = (SELECT id FROM users WHERE username=?)').bind('Ann').run();
  const a = await ok('action/start', { t: ann.token, type: 'create', pos: at(700, 500) });
  await fastForward(10000);
  await ok('action/finish', { t: ann.token, id: a.id, pos: at(700, 500) });
  for (let i = 0; i < 50 && pushes.length < 25; i++) await new Promise((r) => setTimeout(r, 100));
  const names = pushes.map((p) => p.url.split('/').pop()).sort();
  assert.equal(names.length, 25);
  assert.ok(names.includes('Cat') && !names.includes('Dan'));
  const sent = pushes.find((p) => p.url.endsWith('/Cat'));
  const cat = phones[0];
  const data = JSON.parse(ece.decrypt(sent.body, { version: 'aes128gcm', privateKey: cat.ecdh, authSecret: cat.auth.toString('base64url') }).toString());
  assert.equal(data.by, 'Ann');
  assert.ok(data.dist > 0 && data.dist < 1609);
  assert.match(sent.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
});
let extra = 0;
function player_(name) {
  const ip = `10.0.0.${++extra}`;
  const key = softKey(ORIGIN, 'localhost');
  return ok('auth/register/options', { username: name, tz: 'UTC' }, { ip })
    .then((o) => ok('auth/register/verify', { cid: o.cid, response: key.register(o.options) }, { ip }))
    .then((r) => ({ token: r.token }));
}

test('owner page: visitors, and nobody else gets in', async () => {
  assert.equal((await call('admin/stats', { t: bob.token })).code, 'not_owner');
  await ok('visit', { visitor: 'abcdefgh-1234-5678-9999', source: 'facebook.com' });
  await ok('visit', { visitor: 'abcdefgh-1234-5678-9999' });
  await ok('visit', { visitor: 'owner-own-browser-000000', t: ann.token });
  const s = await ok('admin/stats', { t: ann.token, tz: 300 });
  assert.equal(s.all.visits, 1);
  assert.equal(s.sources[0].name, 'facebook.com');
  const p = await ok('admin/pulse', { t: ann.token, after: 0 });
  assert.deepEqual([p.visits, p.fresh], [1, 1]);
});

test('the test world is private to the owner', async () => {
  assert.equal((await call('sync', { t: bob.token, sim: true, view: { s: 29, w: -81, n: 29.1, e: -80.9 } })).code, 'not_owner');
  const id = await (async () => { const r = await hold(ann, { type: 'create' }, at(0, -2000), undefined, { sim: true }); assert.equal(r.status, 200, JSON.stringify(r)); return r.ball.id; })();
  const view = { s: 29.27, w: -81.09, n: 29.29, e: -81.05 };
  assert.ok(!(await ok('sync', { t: bob.token, view })).balls.some((b) => b.id === id));
  assert.ok((await ok('sync', { t: ann.token, view, sim: true })).balls.some((b) => b.id === id));
  await ok('admin/dummy', { t: ann.token, pos: at(0, -3000) });
  await ok('admin/reset-test', { t: ann.token });
  assert.equal((await ok('sync', { t: ann.token, view, sim: true })).balls.length, 0);
});

const view = { s: 29.27, w: -81.07, n: 29.29, e: -81.05 };
/** Lets time pass for holds and meters, keeping every current hold in contact. */
async function fight(ms) {
  await db.batch([
    db.prepare('UPDATE actions SET started_at = started_at - ?1, last_tick = ?2').bind(ms, Date.now()),
    db.prepare('UPDATE battles SET at = at - ?1').bind(ms)
  ]);
}
const near = (value, want) => assert.ok(Math.abs(value - want) < 600, `${value} is not about ${want}`);

test('under attack: the owner is alerted, and holding from anywhere holds the attacker off', async () => {
  const id = await createAt(ann, at(-2000, 0));
  const ecdh = createECDH('prime256v1'); ecdh.generateKeys();
  const auth = randomBytes(16);
  await ok('push/subscribe', { t: ann.token, sub: { endpoint: 'https://fcm.googleapis.com/fcm/send/AnnPhone', keys: { p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url') } } });
  assert.equal((await call('action/start', { t: ann.token, type: 'recharge', ball: id })).code, 'safe', 'nothing to fight off yet');

  await forgetWhere();
  pushes.length = 0;
  const orbs = (await ok('me', { t: bob.token })).me.orbs;
  const attack = await ok('action/start', { t: bob.token, type: 'destroy', ball: id, pos: at(-2000, 0) });
  for (let i = 0; i < 50 && !pushes.length; i++) await new Promise((r) => setTimeout(r, 100));
  const sent = pushes.find((p) => p.url.endsWith('/AnnPhone'));
  const data = JSON.parse(ece.decrypt(sent.body, { version: 'aes128gcm', privateKey: ecdh, authSecret: auth.toString('base64url') }).toString());
  assert.deepEqual([data.type, data.id, data.full], ['attack', id, 20000]);
  assert.ok(!JSON.stringify(data).includes('Bob'), 'the alert never says who is standing there');
  assert.equal((await call('action/start', { t: bob.token, type: 'recharge', ball: id })).code, 'own');

  await fight(8000);
  const seen = await ok('sync', { t: ann.token, view });
  near(seen.attacks[0].drained, 8000);
  assert.equal((await ok('sync', { t: ann.token, view, ver: seen.ver })).attacks.length, 1, 'also on an idle poll');

  // Ann sends no position at all. Equal speed: the meter stands still however long both hold.
  const mine = await ok('action/start', { t: ann.token, type: 'recharge', ball: id });
  await fight(60000);
  let tick = await ok('action/tick', { t: bob.token, id: attack.id, pos: at(-2000, 0) });
  near(tick.battle.drained, 8000);
  assert.deepEqual([tick.battle.attackers, tick.battle.defenders], [1, 1]);
  assert.equal((await call('action/finish', { t: bob.token, id: attack.id, pos: at(-2000, 0) })).code, 'too_soon');

  // The attacker gives up first.
  await ok('action/cancel', { t: bob.token, id: attack.id });
  assert.equal((await ok('action/tick', { t: ann.token, id: mine.id })).saved, true);
  assert.equal((await ok('me', { t: bob.token })).me.orbs, orbs, 'no orb spent');
  assert.equal((await ok('ball', { t: ann.token, id })).ball.id, id, 'the ball survives');
  assert.equal((await ok('sync', { t: ann.token, view })).attacks.length, 0);

  // A fresh attack starts on a full ball. This time the owner gives up first.
  await forgetWhere();
  const again = await ok('action/start', { t: bob.token, type: 'destroy', ball: id, pos: at(-2000, 0) });
  near(again.battle.drained, 0);
  await fight(5000);
  const held = await ok('action/start', { t: ann.token, type: 'recharge', ball: id });
  await fight(3000);
  await ok('action/tick', { t: bob.token, id: again.id, pos: at(-2000, 0) });
  const back = await ok('action/tick', { t: ann.token, id: held.id });
  near(back.battle.drained, 5000);
  await ok('action/cancel', { t: ann.token, id: held.id });
  await fight(15000);
  const done = await ok('action/finish', { t: bob.token, id: again.id, pos: at(-2000, 0) });
  assert.equal(done.destroyed, id);
  assert.equal(done.me.orbs, orbs - 1);
});

test('two attackers outdrain one defender, and each spends an orb', async () => {
  const id = await createAt(ann, at(-2600, 0));
  const eve = await player_('Eve');
  await db.prepare("UPDATE users SET orbs = 3 WHERE username='Eve'").run();
  await forgetWhere();
  const pos = at(-2600, 0);
  const orbs = (await ok('me', { t: bob.token })).me.orbs;
  const one = await ok('action/start', { t: bob.token, type: 'destroy', ball: id, pos });
  const mine = await ok('action/start', { t: ann.token, type: 'recharge', ball: id });
  const two = await ok('action/start', { t: eve.token, type: 'destroy', ball: id, pos });
  assert.deepEqual([two.battle.attackers, two.battle.defenders], [2, 1]);
  await fight(12000);
  near((await ok('action/tick', { t: ann.token, id: mine.id })).battle.drained, 12000); // losing at one second per second
  await fight(9000);
  assert.equal((await ok('action/finish', { t: eve.token, id: two.id, pos })).destroyed, id);
  assert.equal((await ok('action/tick', { t: bob.token, id: one.id, pos })).destroyed, id, 'the other attacker shares the win');
  assert.equal((await call('action/tick', { t: ann.token, id: mine.id })).code, 'lost');
  assert.equal((await ok('me', { t: bob.token })).me.orbs, orbs - 1);
  assert.equal((await ok('me', { t: eve.token })).me.orbs, 2);
});

test('the owner can rehearse an attack in the test world', async () => {
  await ok('admin/reset-test', { t: ann.token });
  await forgetWhere();
  const a = await ok('action/start', { t: ann.token, sim: true, type: 'create', pos: at(0, 3000) });
  await fastForward(10000);
  await ok('action/finish', { t: ann.token, sim: true, id: a.id, pos: at(0, 3000) });
  await ok('admin/dummy-attack', { t: ann.token, sim: true });
  const s = await ok('sync', { t: ann.token, sim: true, view: { s: 29.27, w: -81.07, n: 29.29, e: -81.01 } });
  assert.equal(s.attacks.length, 1);
  const r = await ok('action/start', { t: ann.token, sim: true, type: 'recharge', ball: s.attacks[0].id });
  await fight(5000);
  assert.equal((await ok('action/tick', { t: ann.token, sim: true, id: r.id })).battle.attackers, 1);
});

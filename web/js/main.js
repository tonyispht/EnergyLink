import catalog from '../../shared/catalog.json';
import { RULES, distanceM, formatDistance, destroySeconds, levelInfo, segmentsCross, bboxAround, boundsOf } from '../../shared/rules.js';
import { api, store, session, setSession, testWorld, setTestWorld } from './api.js';
import { sfx, chargeHum, buzz, muted, setMuted } from './sound.js';
import { geo, onPosition, startGeo, simulate, actBlock } from './geo.js';
import { createMap, SOURCES } from './map.js';
import { createRenderer, ownerColor } from './render.js';
import { createCinema } from './cinema.js';
import { signUp, signIn, recover, passkeyMessage, isIos, isStandalone, pushSupported, currentSubscription, enablePush, disablePush } from './account.js';

const $ = (s) => document.querySelector(s);
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return n;
}

const state = {
  me: null, vapid: '', data: { balls: [], links: [], fields: [] }, ver: '', since: null,
  hold: null, blockers: null, targets: new Map(), selected: null, linkFrom: null,
  follow: true, pushOn: false, attacks: new Map(), seenAlerts: new Set(), lowFx: store.get('lowfx', false)
};

/* ---------- map and drawing ---------- */
const base = createMap($('#map'), { onSource: (s) => { $('#chip-map').textContent = SOURCES[s]; } });
const map = base.map;
const renderer = createRenderer($('#fx'), {
  map: () => map, source: () => base.source, colors: base.colors, metersPerPixel: base.metersPerPixel,
  data: () => state.data, me: () => geo.pos, myId: () => state.me?.id, myIcon: () => state.me?.icon || 'core',
  iconFile: (id) => (catalog.icons.find((i) => i.id === id) || catalog.icons[0]).file,
  holding: () => state.hold, targets: () => state.targets, selected: () => state.selected,
  blockers: () => (state.hold?.type === 'create' ? state.blockers : null),
  scene: () => cinema?.scene, attacked: (id) => state.attacks.has(id)
});
const cinema = createCinema(map, $('#map'), { sfx, buzz, burst: (...args) => renderer.burst(...args) });
renderer.setLow(state.lowFx);
document.body.classList.toggle('lowfx', state.lowFx);
map.on('dragstart', () => { state.follow = false; $('#recenter').hidden = false; });
map.on('moveend', (e) => { if (e?.originalEvent) scheduleSync(600); });
map.on('click', (e) => onMapTap(e));

/* ---------- messages and panels ---------- */
let toastTimer;
function toast(message, kind = '', onTap) {
  const t = $('#toast');
  t.textContent = message;
  t.className = `show ${kind}`;
  t.onclick = () => { t.className = ''; onTap?.(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, onTap ? 9000 : 4500);
}
const problem = (e) => { sfx.fail(); toast(e.message || String(e), 'bad'); };

function openPanel(title, content, { sticky = false } = {}) {
  const panel = $('#panel');
  panel.replaceChildren(
    el('header', {}, el('h2', {}, title), sticky ? null : el('button', { class: 'x', 'aria-label': 'Close', onclick: closePanel }, '✕')),
    el('div', { class: 'body' }, content));
  $('#scrim').hidden = false;
  $('#scrim').onclick = (e) => { if (e.target === $('#scrim') && !sticky) closePanel(); };
}
function closePanel() { $('#scrim').hidden = true; $('#panel').replaceChildren(); }
const button = (text, onclick, cls = '') => el('button', { class: `btn ${cls}`, onclick: async (e) => {
  sfx.tap();
  const b = e.currentTarget;
  b.disabled = true;
  try { await onclick(e); } catch (err) { problem(err); } finally { b.disabled = false; }
} }, text);

function celebrate(big, small) {
  const c = $('#celebrate');
  c.replaceChildren(el('div', { class: 'rays' }), el('strong', {}, big), el('span', {}, small),
    ...Array.from({ length: state.lowFx ? 0 : 36 }, (_, i) => el('i', { style: `--a:${i * 10}deg;--d:${120 + (i % 5) * 40}px;--t:${(i % 7) * 40}ms` })));
  c.hidden = false;
  c.onclick = () => { c.hidden = true; };
  clearTimeout(c.timer);
  c.timer = setTimeout(() => { c.hidden = true; }, 3800);
}

/* ---------- player state and HUD ---------- */
function setMe(me) {
  if (!me) return;
  const before = state.me && levelInfo(state.me.xp).level;
  state.me = me;
  const info = levelInfo(me.xp);
  $('#name').textContent = me.name;
  $('#level').textContent = `LV ${info.level}`;
  $('#xpbar').style.width = `${Math.round(info.progress * 100)}%`;
  $('#xptext').textContent = `${me.xp.toLocaleString()} / ${info.next.toLocaleString()} XP`;
  $('#orbs').textContent = me.orbs;
  $('#tokens').textContent = me.tokens;
  base.setStyle(me.style);
  if (before && info.level > before) { sfx.levelup(); buzz([60, 40, 60, 40, 160]); celebrate(`LEVEL ${info.level}`, 'Your signal grows stronger'); }
}

function nearest(filter) {
  let best = null;
  if (!geo.pos) return null;
  for (const b of state.data.balls) {
    const d = distanceM(geo.pos, b);
    if (d <= RULES.REACH_M && filter(b) && (!best || d < best.d)) best = { ...b, d };
  }
  return best;
}

function refreshHud() {
  const chip = $('#chip-gps');
  if (geo.state === 'ok' || geo.state === 'weak') chip.textContent = `GPS ±${Math.round(geo.pos.acc * 3.28084)} ft${geo.sim ? ' (test)' : ''}`;
  else chip.textContent = { waiting: 'Finding GPS…', denied: 'Location blocked', lost: 'GPS lost', unsupported: 'No GPS' }[geo.state];
  chip.className = `chip ${geo.state}`;
  const threat = state.me && urgent();
  const why = state.me && !threat ? actBlock() : ''; // recharging needs no GPS
  $('#hint').textContent = state.hold?.hint || why;
  if (state.hold) return;
  if (threat) {
    const b = $('#main');
    b.disabled = false;
    b.dataset.type = 'recharge'; b.dataset.ball = threat.id;
    $('#main-label').textContent = 'RECHARGE';
    $('#main-sub').textContent = 'hold it down';
    $('#link').hidden = true;
    return;
  }
  const theirs = state.me && nearest((b) => b.owner !== state.me.id);
  const mine = state.me && nearest((b) => b.owner === state.me.id);
  const main = $('#main'), label = $('#main-label'), sub = $('#main-sub');
  main.disabled = !state.me || !!why;
  if (theirs) {
    main.dataset.type = 'destroy'; main.dataset.ball = theirs.id;
    label.textContent = 'DEACTIVATE';
    sub.textContent = `hold ${destroySeconds(theirs.links)}s · 1 orb`;
  } else {
    main.dataset.type = 'create';
    label.textContent = 'CHARGE';
    sub.textContent = 'hold 10s';
  }
  $('#link').hidden = !mine;
  $('#link').dataset.ball = mine?.id ?? '';
}

/* ---------- holding the button ---------- */
let wake = null;
async function keepAwake(on) {
  try {
    if (on) wake = await navigator.wakeLock?.request('screen');
    else { await wake?.release(); wake = null; }
  } catch {}
}

async function startHold() {
  if (state.hold || !state.me) return;
  if ($('#main').dataset.type === 'recharge') return startRecharge(Number($('#main').dataset.ball));
  const why = actBlock();
  if (why) return problem({ message: why });
  const type = $('#main').dataset.type, ball = Number($('#main').dataset.ball) || undefined;
  if (type === 'destroy' && !testWorld && state.me.orbs < 1) return problem({ message: 'No deactivation orbs. You get one each day you log in.' });
  clearLinking();
  const h = state.hold = { type, ball, lat: geo.pos.lat, lng: geo.pos.lng, start: performance.now(), ms: type === 'create' ? RULES.CHARGE_MS : 60_000, hint: 'Hold still…' };
  if (type === 'create') state.blockers = state.data.balls.map((b) => ({ lat: b.lat, lng: b.lng }));
  const target = ball && state.data.balls.find((b) => b.id === ball);
  if (target) Object.assign(h, { lat: target.lat, lng: target.lng }); // the drain effect sits on the rival ball
  h.from = { lat: geo.pos.lat, lng: geo.pos.lng };
  $('#main').classList.add('holding');
  keepAwake(true);
  buzz(30);
  refreshHud();
  try {
    const r = await api('action/start', { type, ball, pos: geo.pos });
    if (type === 'destroy') h.hint = 'Hold still… the owner has been alerted.';
    if (state.hold !== h) return void api('action/cancel', { id: r.id }).catch(() => {});
    Object.assign(h, { id: r.id, ms: r.needMs, start: performance.now() });
    if (r.battle) takeMeter(h, r.battle);
    if (r.blockers) state.blockers = r.blockers;
    h.stop = chargeHum(r.needMs / 1000, type === 'create' ? 90 : 500, type === 'create' ? 720 : 70);
    startTicking(h);
    animateHold(h);
  } catch (e) {
    if (state.hold !== h) return;
    if (e.data?.blockers) { state.blockers = e.data.blockers; h.hint = e.message; h.ms = 1e9; refreshHud(); sfx.fail(); buzz([40, 40, 40]); h.failed = true; return; }
    endHold(e.message);
  }
}

/* A fought-over ball: the meter runs at (attackers - defenders) seconds per second between updates. */
const takeMeter = (h, battle) => { h.meter = { ...battle, at: performance.now() }; };
const drainedNow = (m) => Math.min(m.full, Math.max(0, m.drained + (performance.now() - m.at) * (m.attackers - m.defenders)));

function startTicking(h) {
  h.ticker = setInterval(async () => {
    try {
      const r = await api('action/tick', { id: h.id, pos: geo.pos });
      if (state.hold !== h) return;
      if (r.destroyed) return ballDown(h, r); // a teammate finished it
      if (r.saved) return ballSaved(h);
      if (r.battle) takeMeter(h, r.battle);
    } catch (e) {
      if (e.code === 'offline' || state.hold !== h) return;
      if (e.code === 'lost') state.attacks.delete(h.ball);
      endHold(e.message);
    }
  }, h.type === 'create' ? RULES.TICK_MS : RULES.BATTLE_TICK_MS);
}

function ballDown(h, r) {
  sfx.destroy(); buzz([200, 60, 200]);
  renderer.burst(h.lat, h.lng, '#ff4f6d', 90, 1.4);
  toast('Energy ball deactivated.', 'good');
  setMe(r.me);
  resetHold(h);
  state.ver = '';
  sync();
}

function ballSaved(h) {
  state.attacks.delete(h.ball);
  toast('They gave up. Your ball is saved.', 'good');
  holdFull(h);
  paintAttack();
}

function animateHold(h) {
  if (state.hold !== h || h.finishing) return;
  let k;
  if (h.meter) {
    const m = h.meter, d = drainedNow(m), net = m.attackers - m.defenders;
    if (h.type === 'destroy') {
      k = d / m.full;
      h.hint = m.defenders ? (net > 0 ? 'The owner is recharging, but you are winning.' : 'The owner is holding you off. Don’t let go.')
        : m.attackers > 1 ? `${m.attackers} players draining it.` : 'Hold still… the owner has been alerted.';
      $('#main-sub').textContent = net > 0 ? `${((m.full - d) / net / 1000).toFixed(1)}s` : 'held off';
    } else {
      k = 1 - d / m.full; // the ring shows the energy left
      h.hint = net > 0 ? `${m.attackers} players are draining it. You can’t keep up alone.` : 'Holding them off. Don’t let go.';
      $('#main-sub').textContent = `${Math.round(k * 100)}%`;
      const a = state.attacks.get(h.ball);
      if (a) Object.assign(a, m, { seen: Date.now() });
    }
    $('#hint').textContent = h.hint;
  } else {
    k = h.type === 'recharge' ? 0 : (performance.now() - h.start) / h.ms;
    if (h.type !== 'recharge') $('#main-sub').textContent = `${Math.max(0, (h.ms * (1 - k)) / 1000).toFixed(1)}s`;
  }
  h.k = Math.min(1, Math.max(0, k));
  $('#main').style.setProperty('--k', h.k);
  if (h.from && geo.pos && distanceM(h.from, geo.pos) > RULES.WALK_AWAY_M && geo.pos.acc <= RULES.MAX_ACCURACY_M) return endHold('You walked away.');
  if (h.type === 'destroy' && h.meter && k >= 1) return finishHold(h);
  if (h.type === 'create' && k >= 1.02) return finishHold(h); // banked at once; the hold carries on
  requestAnimationFrame(() => animateHold(h));
}

async function finishHold(h) {
  h.finishing = true;
  clearInterval(h.ticker);
  if (h.type === 'destroy') h.stop?.(); // a charge keeps humming until the button is let go
  try {
    const r = await api('action/finish', { id: h.id, pos: geo.pos });
    if (h.type !== 'create') return ballDown(h, r);
    toast(testWorld ? 'Test ball placed.' : `Energy ball online. +${r.xp} XP`, 'good');
    setMe(r.me);
    state.ver = '';
    sync();
    if (state.hold === h) holdFull(h);
  } catch (e) {
    if (e.code === 'too_soon' && (e.data.battle || e.data.needMs)) { // the owner fought back, or time was short
      if (e.data.battle) takeMeter(h, e.data.battle); else h.ms += e.data.needMs + 300;
      if (h.released) return endHold();
      h.finishing = false;
      startTicking(h);
      return animateHold(h);
    }
    endHold(e.message);
  }
}

/** Fully charged: the hum and the glow carry on for as long as the button stays down. */
function holdFull(h) {
  Object.assign(h, { full: true, fullAt: performance.now(), finishing: true, id: null, k: 1, hint: 'Fully charged. Let go whenever you like.' });
  clearInterval(h.ticker);
  state.blockers = null;
  h.stop?.peak();
  buzz([80, 50, 200]);
  $('#main').style.setProperty('--k', 1);
  $('#main-label').textContent = 'FULL';
  $('#main-sub').textContent = 'let go';
  $('#hint').textContent = h.hint;
  if (h.released) release(h);
}

/** Letting go of a full charge: the ball snaps into place. */
function release(h) {
  if (state.hold !== h) return;
  sfx.create(); buzz(40);
  renderer.burst(h.lat, h.lng, h.type === 'recharge' ? '#b6ff5c' : '#3df5ff', 40, 0.45);
  resetHold(h);
}

/** The finger or key came off the button. */
function letGo() {
  const h = state.hold;
  if (!h) return;
  if (h.full) release(h);
  else if (h.finishing) h.released = true; // the answer is still on its way
  else endHold();
}

function resetHold(h) {
  clearInterval(h.ticker);
  h.stop?.();
  if (state.hold !== h) return;
  state.hold = null;
  state.blockers = null;
  if (h.type === 'recharge') setTimeout(paintAttack);
  $('#main').classList.remove('holding');
  $('#main').style.setProperty('--k', 0);
  keepAwake(false);
  refreshHud();
}
function endHold(message) {
  const h = state.hold;
  if (h?.full) return release(h);
  if (!h || h.finishing && !message) return;
  if (h.id) api('action/cancel', { id: h.id }).catch(() => {});
  resetHold(h);
  if (message) problem({ message });
}

const main = $('#main');
main.addEventListener('pointerdown', (e) => { e.preventDefault(); try { main.setPointerCapture(e.pointerId); } catch {} startHold(); });
for (const type of ['pointerup', 'pointercancel']) main.addEventListener(type, letGo);
main.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); startHold(); } });
main.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') letGo(); });
main.addEventListener('contextmenu', (e) => e.preventDefault());

/* ---------- defending ---------- */
/** The attacked ball with the least time left. */
function urgent() {
  return [...state.attacks.values()].sort((a, b) => (a.full - drainedNow(a)) - (b.full - drainedNow(b)))[0];
}

function underAttack({ id, lat, lng, drained, full, attackers, defenders }) {
  const known = state.attacks.get(id);
  state.attacks.set(id, { id, lat, lng, drained, full, attackers, defenders, at: performance.now(), seen: Date.now() });
  // Alarm once per attack, not on every update about it.
  if (!known) { sfx.attack(); buzz([300, 100, 300, 100, 300]); }
  paintAttack();
}

/** The list from the server is the truth: anything no longer in it is over. */
function setAttacks(list) {
  const live = new Set(list.map((a) => a.id));
  for (const [id, a] of state.attacks) if (!live.has(id) && Date.now() - a.seen > 3000) state.attacks.delete(id);
  list.forEach(underAttack);
  paintAttack();
}

let cameraBack = null, alarmed = false;
function paintAttack() {
  const box = $('#attack'), h = state.hold?.type === 'recharge' ? state.hold : null;
  for (const [id, a] of state.attacks) if (Date.now() - a.seen > 30_000) state.attacks.delete(id);
  const charging = h && !h.full;
  const next = charging ? state.attacks.get(h.ball) : urgent();
  box.hidden = !next;
  box.classList.toggle('charging', !!charging);
  if (next) {
    const d = drainedNow(next), net = next.attackers - next.defenders, energy = Math.round(100 * (1 - d / next.full));
    const left = net > 0 ? `${Math.ceil((next.full - d) / net / 1000)} s left` : 'held';
    $('#attack-title').textContent = state.attacks.size > 1 ? `${state.attacks.size} of your balls are under attack`
      : next.attackers > 1 ? `${next.attackers} players are draining your ball` : 'Your ball is under attack';
    $('#attack-time').textContent = `${energy}% energy · ${left}${!charging && state.hold ? ' · let go, then hold RECHARGE' : geo.pos ? ` · ${formatDistance(distanceM(geo.pos, next))} away` : ''}`;
    $('#attack-bar').style.width = `${energy}%`;
  }
  // The button changes when an attack starts or ends. A saved ball still being held counts until release.
  const on = !!next || !!h?.full;
  if (on !== alarmed) {
    alarmed = on;
    refreshHud();
    if (!on && cameraBack && geo.pos) { // done defending: take the camera back to where it was
      const zoom = cameraBack.zoom;
      state.follow = true; $('#recenter').hidden = true;
      setTimeout(() => map.easeTo({ essential: true, center: [geo.pos.lng, geo.pos.lat], zoom }), 900);
    }
    if (!on) cameraBack = null;
  }
}
setInterval(() => { if (state.attacks.size || alarmed) paintAttack(); }, 250);

/** Runs only while the button is held down; letting go cancels it. */
async function startRecharge(id) {
  if (!state.me || state.hold) return;
  if (state.linking) cinema.skip();
  clearLinking();
  closePanel();
  const known = state.attacks.get(id);
  if (!known) return refreshHud();
  const h = state.hold = { type: 'recharge', ball: id, lat: known.lat, lng: known.lng, start: performance.now(), ms: known.full, hint: 'Holding them off…' };
  if (state.follow) cameraBack = { zoom: map.getZoom() };
  state.follow = false;
  map.easeTo({ essential: true, center: [known.lng, known.lat], duration: 700 });
  $('#main').classList.add('holding');
  keepAwake(true);
  buzz(30);
  refreshHud();
  animateHold(h);
  try {
    const r = await api('action/start', { type: 'recharge', ball: id });
    if (state.hold !== h) return void api('action/cancel', { id: r.id }).catch(() => {});
    h.id = r.id;
    takeMeter(h, r.battle);
    h.stop = chargeHum(r.battle.full / 1000, 140, 900);
    startTicking(h);
  } catch (e) {
    if (e.code === 'safe' || e.code === 'gone') state.attacks.delete(id);
    if (state.hold === h) endHold(e.message);
  }
}
$('#attack').onclick = () => { const next = urgent(); if (next && !state.hold) flyTo(next); };

/* ---------- linking ---------- */
function clearLinking() {
  state.linkFrom = null;
  state.targets = new Map();
  $('#linkbar').hidden = true;
}

async function startLinking(fromId, { again = false } = {}) {
  const { balls, links } = await api('my-balls');
  const from = balls.find((b) => b.id === fromId);
  if (!from) return problem({ message: 'Stand at one of your energy balls to link.' });
  const done = new Set(links.flatMap((l) => (l.a === fromId ? [l.b] : l.b === fromId ? [l.a] : [])));
  const others = balls.filter((b) => b.id !== fromId && !done.has(b.id)).map((b) => ({
    ...b, d: distanceM(from, b),
    crosses: state.data.links.some((l) => segmentsCross(from, b, { lat: l.alat, lng: l.alng }, { lat: l.blat, lng: l.blng }))
  })).sort((a, b) => a.crosses - b.crosses || a.d - b.d);
  if (!others.length) return again ? clearLinking() : toast(`No other balls left to link. Charge another one at least ${formatDistance(RULES.SPACING_M)} away.`);
  state.linkFrom = from;
  state.others = new Map(others.map((b) => [b.id, b]));
  state.targets = new Map(others.map((b) => [b.id, b.crosses ? 'blocked' : 'ok']));
  $('#linkbar').hidden = false;
  $('#linklist').replaceChildren(...others.slice(0, 40).map((b, i) => el('button', { class: `target ${b.crosses ? 'blocked' : ''}`, onclick: () => doLink(b.id) },
    el('b', {}, `${i + 1}. ${formatDistance(b.d)} ${compass(from, b)}`), el('small', {}, b.crosses ? 'blocked: would cross a link' : 'tap to link'))));
}
const compass = (a, b) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2((b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat) * 180) / Math.PI + 360) / 45) % 8];

async function doLink(to) {
  const why = actBlock();
  if (why) return problem({ message: why });
  const from = state.linkFrom, target = state.others.get(to);
  if (state.linking || !from || !target) return;
  // Hold back map updates until the animation has drawn the link itself.
  state.linking = true;
  try {
    const r = await api('link', { a: from.id, b: to, pos: geo.pos });
    clearLinking();
    watching(true);
    try {
      await cinema.play({ from, to: target, fields: r.formed || [], home: () => geo.pos || from });
    } finally {
      // Keep what was just drawn on screen until the next update arrives.
      const owner = state.me.id;
      state.data.links.push({ id: -1, owner, a: from.id, b: to, alat: from.lat, alng: from.lng, blat: target.lat, blng: target.lng });
      (r.formed || []).forEach(([p, q, s], i) => state.data.fields.push({ id: -1 - i, owner, alat: p.lat, alng: p.lng, blat: q.lat, blng: q.lng, clat: s.lat, clng: s.lng }));
      cinema.end();
      watching(false);
      state.follow = true;
      $('#recenter').hidden = true;
    }
    if (r.fields) celebrate(r.fields > 1 ? `${r.fields} FIELDS` : 'FIELD FORMED', testWorld ? 'test world' : `+${r.xp} XP`);
    else toast(testWorld ? 'Test link made.' : `Linked. +${r.xp} XP`, 'good');
    state.linking = false;
    setMe(r.me);
    state.ver = '';
    sync();
    if (!state.hold) await startLinking(from.id, { again: true });
  } catch (e) { problem(e); }
  finally { state.linking = false; }
}

/** Clears the screen for the link animation; a tap skips to the end. */
function watching(on) {
  document.body.classList.toggle('watching', on);
  $('#cinema').hidden = !on;
}

/* ---------- tapping the map ---------- */
function onMapTap(e) {
  const hit = state.data.balls
    .map((b) => ({ b, p: map.project([b.lng, b.lat]) }))
    .map((x) => ({ ...x, d: Math.hypot(x.p.x - e.point.x, x.p.y - e.point.y) }))
    .filter((x) => x.d < 34).sort((a, b) => a.d - b.d)[0];
  if (hit) {
    if (state.linkFrom && state.targets.has(hit.b.id)) return doLink(hit.b.id);
    return showBall(hit.b.id);
  }
  state.selected = null;
  if (geo.sim && !state.hold) { simulate({ lat: e.lngLat.lat, lng: e.lngLat.lng }); scheduleSync(200); }
}

async function showBall(id) {
  state.selected = id;
  try {
    const { ball } = await api('ball', { id });
    const mine = ball.owner === state.me.id;
    const age = Math.max(0, Date.now() - ball.created_at);
    const ago = age < 3600_000 ? `${Math.floor(age / 60_000)} min` : age < 86400_000 ? `${Math.floor(age / 3600_000)} h` : `${Math.floor(age / 86400_000)} days`;
    openPanel(mine ? 'Your energy ball' : `${ball.name}'s energy ball`, [
      el('div', { class: 'orbview', style: `--c:${ownerColor(ball.owner, state.me.id)}` }),
      el('dl', { class: 'stats' },
        ...[['Charged by', ball.name], ['Strength', `${ball.seconds} s to deactivate`], ['Links', ball.links], ['Fields', ball.fields],
          ['Age', ago], ['Distance', geo.pos ? formatDistance(distanceM(geo.pos, ball)) : '—']]
          .flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, String(v))])),
      mine && geo.pos && distanceM(geo.pos, ball) <= RULES.REACH_M ? button('Link from here', () => { closePanel(); return startLinking(id); }, 'primary') : null
    ]);
  } catch (e) { problem(e); }
}

/* ---------- polling ---------- */
let syncTimer, syncing = false, failures = 0;
function scheduleSync(ms) {
  clearTimeout(syncTimer);
  // With push on, an alert wakes the game at once, so it can poll half as often.
  syncTimer = setTimeout(sync, ms ?? (failures ? Math.min(60_000, 5000 * 2 ** failures) : state.attacks.size ? 2500 : state.pushOn ? 10_000 : 5000));
}
async function sync() {
  if (!session || !state.me || document.hidden) return;
  if (syncing) return scheduleSync(800);
  syncing = true;
  try {
    const b = map.getBounds();
    const r = await api('sync', { view: { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() }, pos: geo.pos, ver: state.ver, since: state.since });
    if (state.linking) return; // fetched mid-link; the next one will have it
    state.ver = r.ver;
    setAttacks(r.attacks || []);
    setMe(r.me);
    if (!r.same) {
      state.data = { balls: r.balls, links: r.links, fields: r.fields };
      for (const a of r.alerts) showAlert(a);
      state.since = r.latest;
    }
    if (failures) toast('Back online.', 'good');
    failures = 0;
    refreshHud();
  } catch (e) {
    if (e.code === 'signed_out') { setSession(''); showAuth(); }
    else if (!failures++) problem(e);
    else $('#hint').textContent = e.message;
  } finally { syncing = false; scheduleSync(); }
}

function showAlert(a) {
  if (state.seenAlerts.has(a.id)) return;
  state.seenAlerts.add(a.id);
  sfx.alert(); buzz([100, 60, 100]);
  toast(`⚡ ${a.by} charged an energy ball ${formatDistance(a.dist)} away. Tap to look.`, 'alert', () => flyTo(a));
}
function flyTo(p) {
  state.follow = false;
  $('#recenter').hidden = false;
  map.easeTo({ essential: true, center: [p.lng, p.lat], zoom: 16 });
  scheduleSync(700);
}

/* ---------- daily reward ---------- */
async function claimDaily() {
  const r = await api('daily');
  setMe(r.me);
  if (!r.claimed) return false;
  sfx.reward();
  openPanel('Daily signal', [
    el('p', { class: 'big' }, '+1 deactivation orb', r.tokens ? el('em', {}, ` and +${r.tokens} tokens!`) : null),
    el('ol', { class: 'track' }, Array.from({ length: RULES.TRACK_LENGTH }, (_, i) => el('li', { class: i + 1 < r.slot ? 'done' : i + 1 === r.slot ? 'done now' : '' },
      el('span', {}, String(i + 1)), el('small', {}, i === 6 ? '100 ◈' : '◉')))),
    el('p', { class: 'dim' }, 'Seven login days fill the track. Missed days never reset it.'),
    button('Collect', () => { closePanel(); offerAlerts(); }, 'primary')
  ], { sticky: true });
  return true;
}

/** Asks once. Notifications need a tap, and on iPhone the game has to be on the Home Screen first. */
function offerAlerts() {
  if (store.get('askedAlerts', false) || state.pushOn) return;
  if (isIos() && !isStandalone()) { store.set('askedAlerts', true); return showInstall(); }
  if (!pushSupported() || Notification.permission === 'denied') return;
  store.set('askedAlerts', true);
  openPanel('Nearby alerts', [
    el('p', {}, 'Get told the moment your energy ball is attacked, or someone charges one within 1 mile, even when the game is closed.'),
    button('Turn notifications on', async () => { closePanel(); await togglePush(); }, 'primary'),
    button('Not now', closePanel, 'ghost')
  ]);
}

/* ---------- shop ---------- */
function showShop(tab = 'icons') {
  const owns = (i) => i.price === 0 || state.me.owned.includes(i.id);
  const card = (item, kind) => {
    const equipped = state.me[kind] === item.id;
    const art = kind === 'icon'
      ? el('img', { src: `icons/${item.file}`, alt: '' })
      : el('div', { class: 'swatch', style: `background:linear-gradient(135deg, ${item.colors.land} 30%, ${item.colors.road} 50%, ${item.colors.roadMajor} 62%, ${item.colors.water} 80%)` });
    return el('div', { class: `item ${equipped ? 'on' : ''}` }, art, el('b', {}, item.name),
      equipped ? el('span', { class: 'dim' }, 'In use')
        : button(owns(item) ? 'Use' : `${item.price} ◈`, async () => {
          if (!owns(item)) { setMe((await api('shop/buy', { item: item.id })).me); sfx.reward(); }
          setMe((await api('shop/equip', { item: item.id })).me);
          state.ver = '';
          showShop(tab);
        }, owns(item) ? '' : 'primary'));
  };
  openPanel(`Shop · ${state.me.tokens} ◈`, [
    el('nav', { class: 'tabs' }, ['icons', 'styles'].map((t) => el('button', { class: t === tab ? 'on' : '', onclick: () => showShop(t) }, t === 'icons' ? 'Icons' : 'Map styles'))),
    el('div', { class: 'grid' }, tab === 'icons' ? catalog.icons.map((i) => card(i, 'icon')) : catalog.styles.map((s) => card(s, 'style'))),
    el('p', { class: 'dim' }, 'Tokens come from the daily login track. Looks only, no advantages, no real money.')
  ]);
}

/* ---------- settings, fullscreen, install ---------- */
async function toggleFullscreen() {
  const root = document.documentElement;
  if (document.fullscreenElement || document.webkitFullscreenElement) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  const request = root.requestFullscreen || root.webkitRequestFullscreen;
  if (!request) return showInstall('iPhone Safari has no fullscreen button for web pages. Adding the game to your Home Screen gives you the full screen.');
  try { await request.call(root); } catch { toast('This browser would not go fullscreen.', 'bad'); }
}

function showInstall(why) {
  openPanel('Add to Home Screen', [
    el('p', {}, why || 'iPhone only sends notifications to games added to the Home Screen.'),
    el('ol', { class: 'steps' },
      el('li', {}, 'Open this page in Safari.'),
      el('li', {}, 'Tap the Share button (the square with an arrow). You may need to tap ••• first.'),
      el('li', {}, 'Scroll down and tap "Add to Home Screen", then "Add".'),
      el('li', {}, 'Open EnergyLink from the new icon and sign in with your passkey.'),
      el('li', {}, 'Open ☰ and turn on notifications.')),
    button('Got it', closePanel, 'primary')
  ]);
}

async function togglePush() {
  if (state.pushOn) { await disablePush(); state.pushOn = false; toast('Notifications off.'); }
  else {
    if (isIos() && !isStandalone()) return showInstall();
    await enablePush(state.vapid);
    state.pushOn = true;
    toast('Notifications on. You will hear about balls within 1 mile.', 'good');
  }
}

function toggle(label, value, onchange) {
  return el('label', { class: 'row' }, el('span', {}, label), el('input', { type: 'checkbox', checked: value, onchange: (e) => onchange(e.target.checked) }));
}

function setTest(on) {
  setTestWorld(on);
  store.set('testWorld', on);
  endHold();
  clearLinking();
  Object.assign(state, { ver: '', since: null, data: { balls: [], links: [], fields: [] } });
  document.body.classList.toggle('testing', on);
  if (on) {
    const c = geo.pos || { lat: map.getCenter().lat, lng: map.getCenter().lng };
    simulate({ lat: c.lat, lng: c.lng });
    toast('Test world: tap the map to move. Nobody else can see anything here.');
  } else simulate(null);
  sync();
}

async function showSettings() {
  state.pushOn = !!(await currentSubscription().catch(() => null)) && Notification.permission === 'granted';
  const dev = store.get('dev', false);
  const mapPick = el('select', { onchange: (e) => base.force(e.target.value) },
    [['auto', 'Automatic'], ['openfreemap', 'Test OpenFreeMap'], ['pmtiles', 'Test backup map'], ['grid', 'Test neon grid']].map(([v, t]) => el('option', { value: v }, t)));
  openPanel('Settings', [
    button(state.pushOn ? 'Turn notifications off' : 'Turn notifications on', async () => { await togglePush(); if ($('#panel').querySelector('.settings')) await showSettings(); }, 'primary'),
    state.pushOn ? button('Send me a test notification', async () => { const r = await api('push/test'); toast(r.sent ? 'Sent. Lock your phone to see it arrive.' : 'No device is registered yet.'); }) : null,
    el('div', { class: 'settings' },
      toggle('Sound', !muted, (v) => setMuted(!v)),
      toggle('Vibration', store.get('vibrate', true), (v) => store.set('vibrate', v)),
      toggle('Low effects (saves battery)', state.lowFx, (v) => { state.lowFx = v; store.set('lowfx', v); renderer.setLow(v); document.body.classList.toggle('lowfx', v); }),
      toggle('Developer mode', dev, (v) => { store.set('dev', v); if (!v) { base.force('auto'); if (testWorld) setTest(false); } showSettings(); })),
    dev ? el('section', { class: 'dev' },
      el('h3', {}, 'Developer'),
      el('label', { class: 'row' }, el('span', {}, 'Map source'), mapPick),
      el('p', { class: 'dim' }, `Showing: ${SOURCES[base.source]}. GPS speed ${(geo.speed * 2.23694).toFixed(1)} mph.`),
      button('Preview level-up', () => { closePanel(); sfx.levelup(); celebrate('LEVEL 7', 'preview'); }),
      state.me.owner ? [
        toggle('Private test world (fake location)', testWorld, (v) => { closePanel(); setTest(v); }),
        testWorld ? button('Place a rival ball here', async () => { await api('admin/dummy', { pos: geo.pos }); state.ver = ''; closePanel(); sync(); }) : null,
        testWorld ? button('Pretend a rival attacks my newest ball (30 s)', async () => { await api('admin/dummy-attack'); closePanel(); sync(); }) : null,
        testWorld ? button('Clear the test world', async () => { await api('admin/reset-test'); state.ver = ''; closePanel(); sync(); }) : null
      ] : null) : null,
    state.me.owner ? el('a', { class: 'btn', href: 'admin.html' }, 'Owner page') : null,
    button('How to play', showHelp),
    button('Sign out', async () => { await disablePush().catch(() => {}); await api('logout').catch(() => {}); setSession(''); location.reload(); }, 'ghost')
  ]);
}

function showHelp() {
  openPanel('How to play', el('ul', { class: 'steps' },
    [`Hold CHARGE for 10 seconds to leave an energy ball. Balls must be at least ${formatDistance(RULES.SPACING_M)} apart.`,
      'Stand at one of your balls and press LINK. Links can never cross another link.',
      'Three balls linked to each other make a field.',
      'Stand on a rival ball and hold DEACTIVATE. It takes 20 s, plus 5 s per link, and one orb.',
      'If a rival starts on your ball you are alerted. Hold RECHARGE from anywhere. It refills as fast as one rival drains, so whoever lets go first loses.',
      'Gang up: every extra player draining a ball outruns its owner. Each one spends an orb if it goes down.',
      'Log in daily for an orb. Seven login days earn 100 tokens for new looks.'].map((t) => el('li', {}, t))));
}

async function showMine() {
  const { balls } = await api('my-balls');
  const sorted = balls.map((b) => ({ ...b, d: geo.pos ? distanceM(geo.pos, b) : 0 })).sort((a, b) => a.d - b.d);
  openPanel(`Your balls (${balls.length})`, sorted.length
    ? sorted.slice(0, 100).map((b) => button(`${geo.pos ? formatDistance(b.d) + ' ' + compass(geo.pos, b) : 'Ball'} · ${new Date(b.created_at).toLocaleDateString()}`, () => { closePanel(); flyTo(b); }))
    : el('p', {}, 'No energy balls yet. Hold CHARGE to make your first.'));
}

/* ---------- sign-in and first run ---------- */
function showCode(code, done) {
  const saved = el('input', { type: 'checkbox', onchange: (e) => { next.disabled = !e.target.checked; } });
  const next = button('Continue', done, 'primary');
  next.disabled = true;
  openPanel('Your recovery code', [
    el('p', {}, 'If you lose your passkey, this code and your username are the only way back. It is shown once.'),
    el('p', { class: 'code' }, code),
    button('Copy code', async () => { await navigator.clipboard.writeText(code); toast('Copied.', 'good'); }),
    el('label', { class: 'row' }, el('span', {}, 'I saved it somewhere safe'), saved),
    next
  ], { sticky: true });
}

function showAuth(mode = 'up') {
  clearTimeout(syncTimer);
  const name = el('input', { placeholder: 'Username', maxlength: 20, autocomplete: 'username webauthn', autocapitalize: 'off', spellcheck: 'false' });
  const code = el('input', { placeholder: 'Recovery code', autocapitalize: 'characters', spellcheck: 'false' });
  const guard = (fn) => async () => { try { await fn(); } catch (e) { problem({ message: passkeyMessage(e) }); } };
  openPanel('EnergyLink', [
    el('p', { class: 'dim' }, 'Charge. Link. Claim your ground.'),
    mode === 'up' ? [name, button('Create account with a passkey', guard(async () => showCode(await signUp(name.value), enter)), 'primary'),
      button('I already have an account', guard(async () => { await signIn(); await enter(); })),
      el('button', { class: 'linkish', onclick: () => showAuth('recover') }, 'Lost your passkey? Use a recovery code')]
      : [name, code, button('Recover my account', guard(async () => showCode(await recover(name.value, code.value), enter)), 'primary'),
        el('button', { class: 'linkish', onclick: () => showAuth('up') }, 'Back')]
  ], { sticky: true });
}

function firstRun() {
  if (store.get('safety', false)) return Promise.resolve();
  return new Promise((done) => openPanel('Before you play', [
    el('ul', { class: 'steps' },
      el('li', {}, 'Stay aware of your surroundings.'),
      el('li', {}, 'Do not trespass. Stay in places you are allowed to be.'),
      el('li', {}, 'Never play while driving.'),
      el('li', {}, 'Other players can see your energy balls and username. A ball made at home shows where you were.'),
      el('li', {}, 'Your last known location is used for nearby alerts, kept private and deleted after 24 hours.')),
    button('I understand', () => { store.set('safety', true); closePanel(); startGeo(); done(); }, 'primary')
  ], { sticky: true }));
}

let geoStarted = false;
async function enter() {
  closePanel();
  const r = await api('me');
  state.vapid = r.vapid;
  setMe(r.me);
  if (r.me.owner && store.get('testWorld', false)) setTest(true);
  state.pushOn = !!(await currentSubscription().catch(() => null));
  // Re-register quietly in case the browser changed the subscription.
  if (state.pushOn && Notification.permission === 'granted') enablePush(state.vapid).catch(() => {});
  if (!geoStarted && !geo.sim) startGeo();
  if (!(await claimDaily())) offerAlerts();
  refreshHud();
  sync();
}

/* ---------- wiring ---------- */
onPosition(() => {
  if (geo.pos) {
    base.setPosition(geo.pos);
    if (state.follow && !state.linking) map.easeTo({ essential: true, center: [geo.pos.lng, geo.pos.lat], duration: 600 });
    if (!geoStarted) { geoStarted = true; map.jumpTo({ center: [geo.pos.lng, geo.pos.lat], zoom: 16.3 }); scheduleSync(300); }
  }
  refreshHud();
});
$('#recenter').onclick = () => { sfx.tap(); state.follow = true; $('#recenter').hidden = true; if (geo.pos) map.easeTo({ essential: true, center: [geo.pos.lng, geo.pos.lat], zoom: 16.3 }); scheduleSync(700); };
$('#link').onclick = () => { sfx.tap(); startLinking(Number($('#link').dataset.ball)).catch(problem); };
$('#cinema').onclick = () => cinema.skip();
$('#linkcancel').onclick = () => { sfx.tap(); clearLinking(); };
$('#shop').onclick = () => { sfx.tap(); if (state.me) showShop(); };
$('#menu').onclick = () => { sfx.tap(); if (state.me) showSettings().catch(problem); };
$('#mine').onclick = () => { sfx.tap(); if (state.me) showMine().catch(problem); };
$('#full').onclick = () => { sfx.tap(); toggleFullscreen(); };

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    const h = state.hold;
    if (h?.full) release(h);
    else if (h?.finishing) h.released = true;
    else if (h) endHold('Cancelled: the game left the screen.');
    clearTimeout(syncTimer); return;
  }
  if (!session || !state.me) return;
  if (!geo.sim) startGeo();
  claimDaily().catch(() => {});
  scheduleSync(100);
});

navigator.serviceWorker?.register('sw.js').catch((e) => console.warn('No service worker', e));
navigator.serviceWorker?.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'attack') {
    if (testWorld && !d.test) setTest(false);
    if (!!d.test === testWorld) underAttack(d);
    scheduleSync(100);
    return;
  }
  if (e.data?.type === 'ball') { showAlert({ id: e.data.id, by: e.data.by, dist: e.data.dist, lat: e.data.lat, lng: e.data.lng }); state.ver = ''; scheduleSync(100); }
});

// Count the visit for the owner page.
(() => {
  let visitor = store.get('visitor');
  if (!visitor) { visitor = crypto.randomUUID(); store.set('visitor', visitor); }
  let source = '';
  try { const from = new URL(document.referrer); if (from.host !== location.host) source = from.hostname; } catch {}
  api('visit', { visitor, source }).catch(() => {});
})();

(async () => {
  base.begin();
  await firstRun();
  if (session) {
    startGeo();
    try { await enter(); return; }
    catch (e) {
      if (e.code !== 'signed_out') { problem(e); setTimeout(() => location.reload(), 15_000); return; }
      setSession('');
    }
  }
  showAuth();
})();

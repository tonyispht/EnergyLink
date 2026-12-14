import { api, store, session } from './api.js';
import { sfx, unlock } from './sound.js';
import { signIn, passkeyMessage, currentSubscription, enablePush } from './account.js';

const $ = (s) => document.querySelector(s);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter(Boolean)); return n; };
let seen = null, checking = false, watching = false, vapid = '';
let soundOn = store.get('visitSound', false);
$('#soundWhen').value = store.get('visitSoundWhen', 'all');

const paintSound = () => {
  $('#sound').textContent = `Visitor sound: ${soundOn ? 'on' : 'off'}`;
  $('#sound').setAttribute('aria-pressed', String(soundOn));
  $('#soundNote').textContent = soundOn ? 'Keep this page open to hear visitors arrive. It checks every 10 seconds. Tap the page once if you hear nothing.' : '';
};
const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function loadStats() {
  const s = await api('admin/stats', { tz: new Date().getTimezoneOffset() });
  $('#tiles').replaceChildren(...[['Today', s.today], ['Last 7 days', s.week], ['Last 30 days', s.month], ['All time', s.all]].map(([name, v]) =>
    el('div', {}, el('dt', { textContent: name }), el('dd', { className: 'n', textContent: v.visitors }), el('dd', { className: 'hint', textContent: `${v.visitors === 1 ? 'visitor' : 'visitors'}, ${v.visits} ${v.visits === 1 ? 'visit' : 'visits'}` }))));
  const top = Math.max(1, ...s.days.map((d) => d.visits));
  const label = (d) => new Date(d.at + 12 * 3600_000).toLocaleDateString([], { month: 'short', day: 'numeric' });
  $('#bars').setAttribute('aria-label', `Visits per day: ${s.days.map((d) => `${label(d)} ${d.visits}`).join(', ')}`);
  $('#bars').replaceChildren(...s.days.map((d) => {
    const bar = el('i');
    bar.style.height = `${(d.visits / top) * 100}%`;
    return el('div', { title: `${label(d)}: ${d.visits} visits, ${d.fresh} first-time` },
      el('span', { textContent: d.visits || '' }), el('b', {}, bar), el('small', { textContent: new Date(d.at + 12 * 3600_000).getDate() }));
  }));
  $('#recent').replaceChildren(...(s.recent.length ? s.recent.map((v) =>
    el('li', {}, el('span', { textContent: when(v.at) }), el('span', { className: 'hint', textContent: `${v.is_new ? 'first time' : 'returning'}${v.source ? `, from ${v.source}` : ''}` })))
    : [el('li', { className: 'hint', textContent: 'No visits counted yet.' })]));
  $('#sources').replaceChildren(...(s.sources.length ? s.sources.map((x) =>
    el('li', {}, el('span', { textContent: x.name || 'Direct or unknown' }), el('span', { className: 'hint', textContent: x.n })))
    : [el('li', { className: 'hint', textContent: 'Nothing yet.' })]));
  $('#gameinfo').textContent = `${s.game.players} ${s.game.players === 1 ? 'player' : 'players'}, ${s.game.balls} energy ${s.game.balls === 1 ? 'ball' : 'balls'}, ${s.game.fields} ${s.game.fields === 1 ? 'field' : 'fields'}. Your own signed-in browser is not counted.`;
  $('#backupState').textContent = s.backupKey ? 'A backup key is set. A backup is made every day.' : 'No backup key yet, so no backups are being made. Create one now.';
  $('#phone').checked = s.visitPush && !!(await currentSubscription());
}

async function checkVisitors() {
  if (checking) return;
  checking = true;
  try {
    const p = await api('admin/pulse', { after: seen ?? 0 });
    const first = seen === null;
    seen = p.latest;
    if (!first && p.visits && soundOn && (p.fresh || $('#soundWhen').value === 'all')) sfx.visit(p.fresh > 0);
    if (first || p.visits) await loadStats();
    $('#message').textContent = '';
  } catch (e) {
    $('#message').textContent = `Stats are not updating: ${e.message}`;
  } finally { checking = false; }
}

async function load() {
  if (!session && !store.get('token')) { $('#login').hidden = false; $('#message').textContent = ''; return; }
  try {
    const r = await api('me');
    vapid = r.vapid;
    if (!r.me.owner) { $('#message').textContent = `${r.me.name} is not the owner account.`; $('#login').hidden = false; return; }
    $('#login').hidden = true;
    $('#panelbody').hidden = false;
    paintSound();
    await checkVisitors();
    if (watching) return;
    watching = true;
    // A worker keeps the 10 second beat when this tab is in the background, where page timers slow down.
    const beat = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 10000)'], { type: 'text/javascript' })));
    beat.onmessage = checkVisitors;
  } catch (e) {
    $('#message').textContent = e.message;
    if (e.code === 'signed_out') $('#login').hidden = false;
  }
}

const guard = (fn) => async () => { try { await fn(); } catch (e) { $('#message').textContent = passkeyMessage(e); scrollTo(0, 0); } };
$('#signin').onclick = guard(async () => { await signIn(); await load(); });
$('#sound').onclick = () => { soundOn = !soundOn; store.set('visitSound', soundOn); unlock(); paintSound(); if (soundOn) setTimeout(() => sfx.visit(false), 150); };
$('#testSound').onclick = () => { unlock(); setTimeout(() => sfx.visit(true), 150); };
$('#soundWhen').onchange = (e) => store.set('visitSoundWhen', e.target.value);
$('#phone').onchange = guard(async () => {
  const on = $('#phone').checked;
  if (on) { try { await enablePush(vapid); } catch (e) { $('#phone').checked = false; throw e; } }
  await api('admin/notify', { on });
  $('#message').textContent = on ? 'This phone will be told about visitors.' : 'Phone alerts for visitors are off.';
});

/* ---------- backup key and decryption, all in the browser ---------- */
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const RSA = { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
function download(name, data) {
  const a = el('a', { href: URL.createObjectURL(new Blob([data])), download: name });
  document.body.append(a); a.click(); a.remove();
}
$('#makeKey').onclick = guard(async () => {
  if (!confirm('Make a new backup key? A file will download. Keep it safe. Older backups still need their older key.')) return;
  const pair = await crypto.subtle.generateKey(RSA, true, ['encrypt', 'decrypt']);
  download('energylink-backup-key.json', JSON.stringify({ kind: 'energylink-backup-key', made: new Date().toISOString(), pkcs8: b64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)) }));
  await api('admin/backup-key', { spki: b64(await crypto.subtle.exportKey('spki', pair.publicKey)) });
  await loadStats();
});
$('#decrypt').onclick = guard(async () => {
  const file = $('#backupFile').files[0], keyFile = $('#keyFile').files[0];
  if (!file || !keyFile) throw new Error('Choose both files first.');
  const data = new Uint8Array(await file.arrayBuffer());
  if (String.fromCharCode(...data.slice(0, 4)) !== 'ELB1') throw new Error('That is not an EnergyLink backup. Unzip the download first.');
  const n = (data[4] << 8) | data[5];
  const priv = await crypto.subtle.importKey('pkcs8', unb64(JSON.parse(await keyFile.text()).pkcs8), RSA, false, ['decrypt']);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, priv, data.slice(6, 6 + n));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(6 + n, 18 + n) }, aes, data.slice(18 + n));
  const sql = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  download('energylink-backup.sql', sql);
});

load();

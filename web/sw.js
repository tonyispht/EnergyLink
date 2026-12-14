// Notifications, and keeping the app itself available when the network is poor.
const CACHE = 'energylink-__VERSION__';
const SHELL = ['./', 'index.html', 'main.js', 'style.css', 'vendor/maplibre-gl.css', 'vendor/maplibre-gl-worker.mjs', 'vendor/maplibre-gl-shared.mjs',
  'fonts/orbitron-600.woff2', 'fonts/orbitron-800.woff2', 'fonts/rajdhani-500.woff2', 'fonts/rajdhani-700.woff2', 'icons/core.svg', 'manifest.webmanifest'];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('energylink-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));

// Network first, so updates arrive at once; the cache is only a fallback. Map data is never cached.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.includes('/map/')) return;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});

const feet = (m) => (m * 3.28084 <= 1000 ? `${Math.round(m * 3.28084)} ft` : `${(m / 1609.344).toFixed(2)} mi`);
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  const attack = d.type === 'attack';
  const note = attack ? ['⚠ Your energy ball is under attack', `About ${Math.round(d.leftMs / 1000)} seconds left. Recharge it to fight back.`, `attack-${d.id}`, `./?attack=${d.id}`]
    : d.type === 'ball' ? ['⚡ Energy ball nearby', `${d.by} charged one ${feet(d.dist)} away.`, `ball-${d.id}`, './']
    : d.type === 'visit' ? ['EnergyLink visitor', `${d.fresh ? 'A new' : 'A returning'} visitor just opened the game${d.source ? ` from ${d.source}` : ''}.`, `visit-${Date.now()}`, 'admin.html']
      : ['EnergyLink', 'Notifications are working.', 'test', './'];
  e.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage(d);
    await self.registration.showNotification(note[0], {
      body: note[1], tag: note[2], icon: 'app/icon-192.png', badge: 'app/icon-192.png', data: { url: note[3], push: d },
      vibrate: attack ? [300, 100, 300, 100, 300] : [120, 60, 120],
      // Android can show a button right on the notification; iPhone opens the game, which shows the same button.
      ...(attack ? { renotify: true, requireInteraction: true, actions: [{ action: 'recharge', title: '⚡ Recharge now' }] } : {})
    });
  })());
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { url: path = './', push } = e.notification.data || {};
  const recharge = e.action === 'recharge';
  e.waitUntil((async () => {
    const url = new URL(recharge ? `./?recharge=${push.id}` : path, self.registration.scope).href;
    const open = (await self.clients.matchAll({ type: 'window' })).find((c) => c.url.startsWith(self.registration.scope) && !c.url.includes('admin.html'));
    if (open) {
      if (recharge) open.postMessage({ ...push, type: 'recharge' });
      return open.focus();
    }
    return self.clients.openWindow(url);
  })());
});

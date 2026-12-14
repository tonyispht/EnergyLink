import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCinema } from '../web/js/cinema.js';

globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 5);
const el = { clientWidth: 390, clientHeight: 780 };
function fakeMap(center, zoom) {
  let c = center, z = zoom;
  const merc = ([lng, lat]) => { const s = Math.sin(lat * Math.PI / 180), w = 512 * 2 ** z; return [(lng + 180) / 360 * w, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * w]; };
  const map = {
    trail: [], getZoom: () => z, getCenter: () => c,
    project(p) { const [x, y] = merc(p), [cx, cy] = merc([c.lng, c.lat]); return { x: x - cx + 195, y: y - cy + 390 }; },
    jumpTo(o) { c = { lng: o.center[0], lat: o.center[1] }; z = o.zoom; map.trail.push({ ...c, zoom: z }); }
  };
  return map;
}
const sfx = { shoot() {}, arrive() {}, field() {} };

test('the camera chases the link, shows the whole field, and returns at the zoom the player chose', async () => {
  const a = { lat: 29.2858, lng: -81.0559 }, b = { lat: 29.2858, lng: -81.0359 }, third = { lat: 29.3058, lng: -81.0459 };
  const map = fakeMap(a, 17.3);
  const cinema = createCinema(map, el, { sfx, buzz() {}, burst() {} });
  let widest = null;
  // The camera holds still while the field fills, so sample the screen on a timer.
  const watch = setInterval(() => {
    if (cinema.scene?.fill > 0 && cinema.scene.fill < 1) widest = [a, b, third].map((p) => map.project([p.lng, p.lat]));
  }, 20);
  await cinema.play({ from: a, to: b, fields: [[a, b, third]], home: () => a });
  clearInterval(watch);
  assert.ok(widest, 'saw the field filling');
  assert.equal(map.getZoom(), 17.3);
  assert.ok(Math.abs(map.getCenter().lng - a.lng) < 1e-9 && Math.abs(map.getCenter().lat - a.lat) < 1e-9);
  assert.ok(map.trail.some((t) => Math.abs(t.lng - b.lng) < 1e-6), 'went to the other ball');
  assert.ok(Math.min(...map.trail.map((t) => t.zoom)) < 15, 'pulled back for a large field');
  for (const p of widest) assert.ok(p.x >= 0 && p.x <= 390 && p.y >= 0 && p.y <= 780, `corner off screen: ${JSON.stringify(p)}`);
});

test('a tap skips straight to the end', async () => {
  const a = { lat: 29.2858, lng: -81.0559 }, b = { lat: 29.2868, lng: -81.0559 };
  const map = fakeMap(a, 16);
  const cinema = createCinema(map, el, { sfx, buzz() {}, burst() {} });
  const started = Date.now();
  const playing = cinema.play({ from: a, to: b, fields: [], home: () => a });
  cinema.skip();
  await playing;
  assert.ok(Date.now() - started < 500);
  assert.equal(map.getZoom(), 16);
});

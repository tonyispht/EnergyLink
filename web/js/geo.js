import { RULES, distanceM } from '../../shared/rules.js';

/** Watches the phone's position. `sim` replaces it with a tapped location in the owner's test world. */
export const geo = { pos: null, state: 'waiting', speed: 0, sim: null };
const listeners = new Set();
export const onPosition = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn(geo));
const history = [];
let watch = null;

function accept(c, at) {
  const pos = { lat: c.latitude, lng: c.longitude, acc: c.accuracy };
  history.push({ ...pos, at });
  while (history.length > 1 && at - history[0].at > 8000) history.shift();
  const old = history[0];
  const seconds = (at - old.at) / 1000;
  const derived = seconds >= 3 ? Math.max(0, distanceM(old, pos) - Math.max(pos.acc, 8)) / seconds : 0;
  geo.speed = c.speed > 0 && pos.acc <= 40 ? c.speed : derived;
  geo.pos = { ...pos, speed: Math.round(geo.speed * 10) / 10 };
  geo.state = pos.acc > RULES.MAX_ACCURACY_M ? 'weak' : 'ok';
  emit();
}

export function startGeo() {
  if (!('geolocation' in navigator)) { geo.state = 'unsupported'; emit(); return; }
  if (watch !== null) navigator.geolocation.clearWatch(watch);
  watch = navigator.geolocation.watchPosition(
    (p) => { if (!geo.sim) accept(p.coords, Date.now()); },
    (e) => {
      if (geo.sim) return;
      geo.state = e.code === 1 ? 'denied' : 'lost';
      if (e.code === 1) geo.pos = null;
      emit();
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20_000 });
}

export function simulate(point) {
  geo.sim = point;
  history.length = 0;
  if (!point) { geo.pos = null; geo.state = 'waiting'; emit(); startGeo(); return; }
  geo.pos = { lat: point.lat, lng: point.lng, acc: 5, speed: 0 };
  geo.speed = 0;
  geo.state = 'ok';
  emit();
}

export function actBlock() {
  if (geo.state === 'denied') return 'Location is blocked. Allow it for this site in your browser settings, then reload.';
  if (geo.state === 'unsupported') return 'This browser cannot share a location.';
  if (!geo.pos) return 'Waiting for GPS. Step outside for a clear view of the sky.';
  if (geo.state === 'weak') return 'GPS is weak. You need about 65 ft accuracy to act.';
  if (!geo.sim && geo.speed > RULES.MAX_SPEED_MPS) return 'Too fast. Slow to a walk to act.';
  return '';
}

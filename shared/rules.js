// Game rules and geometry shared by the server (authoritative) and the client (display only).
export const RULES = {
  CHARGE_MS: 10_000,
  BATTLE_TICK_MS: 1200,        // contact rate while a ball is being fought over
  SPACING_M: 60.96,            // 200 ft
  REACH_M: 19.82,              // 65 ft: "at" a ball, for linking and deactivating
  WALK_AWAY_M: 25,             // moving this far from where a hold started cancels it
  MAX_ACCURACY_M: 20,
  MAX_SPEED_MPS: 4.5,          // about 10 mph: walking or jogging
  JUMP_SPEED_MPS: 70,          // faster than this between two fixes is an impossible jump
  NOTIFY_M: 1609.344,          // 1 mile
  DESTROY_BASE_S: 20,
  DESTROY_PER_LINK_S: 5,
  TICK_MS: 2500,
  MAX_TICK_GAP_MS: 8000,
  PRESENCE_TTL_MS: 24 * 3600_000,
  XP: { ball: 100, link: 150, field: 300 },
  DAILY_TOKENS: 100,
  TRACK_LENGTH: 7,
  MAX_VIEW_DEG: 0.45
};

export const M_PER_DEG = 111_195;
const rad = (d) => (d * Math.PI) / 180;

export function distanceM(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const feet = (m) => m * 3.28084;
export function formatDistance(m) {
  const ft = feet(m);
  return Math.round(ft) <= 1000 ? `${Math.round(ft)} ft` : `${(m / 1609.344).toFixed(ft < 52_800 ? 2 : 0)} mi`;
}

export const destroySeconds = (links) => RULES.DESTROY_BASE_S + RULES.DESTROY_PER_LINK_S * links;

/* Links are drawn as straight lines on a Web Mercator map, so crossing is judged in that projection:
   what a player sees crossing is what the server rejects. */
export function mercator(p) {
  const s = Math.sin(rad(Math.max(-85, Math.min(85, p.lat))));
  return { x: (p.lng + 180) / 360, y: 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI) };
}

/** True if segment p1-p2 crosses or overlaps q1-q2. Meeting only at a shared end point does not count. */
export function segmentsCross(p1, p2, q1, q2) {
  const [a, b, c, d] = [p1, p2, q1, q2].map(mercator);
  const same = (u, v) => Math.abs(u.x - v.x) < 1e-12 && Math.abs(u.y - v.y) < 1e-12;
  // Work relative to `a` so that street-sized segments keep their precision.
  const rel = (p) => ({ x: (p.x - a.x) * 1e6, y: (p.y - a.y) * 1e6 });
  const [A, B, C, D] = [a, b, c, d].map(rel);
  const side = (u, v, w) => {
    const z = (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
    return Math.abs(z) < 1e-9 ? 0 : Math.sign(z);
  };
  const s1 = side(A, B, C), s2 = side(A, B, D), s3 = side(C, D, A), s4 = side(C, D, B);
  const shared = [[a, c, b, d], [a, d, b, c], [b, c, a, d], [b, d, a, c]].find(([u, v]) => same(u, v));
  if (shared) {
    if (s1 || s2) return false;                       // they leave the shared point in different directions
    const [o, , mine, theirs] = shared.map(rel);      // collinear: overlapping if they head the same way
    return (mine.x - o.x) * (theirs.x - o.x) + (mine.y - o.y) * (theirs.y - o.y) > 0;
  }
  if (s1 * s2 < 0 && s3 * s4 < 0) return true;
  const within = (u, v, w) => Math.min(u.x, v.x) - 1e-9 <= w.x && w.x <= Math.max(u.x, v.x) + 1e-9 &&
    Math.min(u.y, v.y) - 1e-9 <= w.y && w.y <= Math.max(u.y, v.y) + 1e-9;
  return (!s1 && within(A, B, C)) || (!s2 && within(A, B, D)) || (!s3 && within(C, D, A)) || (!s4 && within(C, D, B));
}

export function triangleAreaHa(a, b, c) {
  const k = Math.cos(rad((a.lat + b.lat + c.lat) / 3));
  const x = (p) => (p.lng - a.lng) * M_PER_DEG * k;
  const y = (p) => (p.lat - a.lat) * M_PER_DEG;
  return Math.abs(x(b) * y(c) - x(c) * y(b)) / 2 / 10_000;
}
export const fieldXp = (areaHa) => Math.round(RULES.XP.field + 100 * Math.sqrt(areaHa));

/** Level n starts at 250 * (n-1)^2 XP. */
export function levelInfo(xp) {
  const level = Math.floor(Math.sqrt(xp / 250)) + 1;
  const from = 250 * (level - 1) ** 2;
  const next = 250 * level ** 2;
  return { level, from, next, progress: (xp - from) / (next - from) };
}

/* ---------- spatial index: 0.05 degree cells ---------- */
export const CELL = 0.05;
export const LONG_CELL = -1;          // bucket for shapes too big to list cell by cell
const COLS = 10_000;
const gy = (lat) => Math.floor((lat + 90) / CELL);
const gx = (lng) => Math.floor((lng + 180) / CELL);
export const cellOf = (lat, lng) => gy(lat) * COLS + gx(lng);

export function bboxAround(p, meters) {
  const dLat = meters / M_PER_DEG;
  const dLng = dLat / Math.max(0.05, Math.cos(rad(p.lat)));
  return { s: p.lat - dLat, n: p.lat + dLat, w: p.lng - dLng, e: p.lng + dLng };
}

/** One [from, to] cell range per row of the box. */
export function cellRanges(box) {
  const out = [];
  for (let y = gy(box.s); y <= gy(box.n); y++) out.push([y * COLS + gx(box.w), y * COLS + gx(box.e)]);
  return out;
}

export function boundsOf(points) {
  const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
  return { s: Math.min(...lats), n: Math.max(...lats), w: Math.min(...lngs), e: Math.max(...lngs) };
}

/** Every cell a shape's bounding box touches, or the long bucket if that is too many. */
export function cellsFor(points, max = 120) {
  const b = boundsOf(points);
  if ((gy(b.n) - gy(b.s) + 1) * (gx(b.e) - gx(b.w) + 1) > max) return [LONG_CELL];
  const out = [];
  for (let y = gy(b.s); y <= gy(b.n); y++) for (let x = gx(b.w); x <= gx(b.e); x++) out.push(y * COLS + x);
  return out;
}

/** The calendar day ("2026-12-14") in the player's saved time zone, as decided by the server's clock. */
export function localDay(ms, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

/**
 * A ball under attack has an energy meter. `drained` counts from 0 (full) to `full` (destroyed):
 * each attacker adds one second per second, each defender takes one back.
 * holds: [{ side: 1 attacker | -1 defender, from, until }]
 */
export function drainAt(drained, at, holds, now, full) {
  const edges = [...new Set([at, now, ...holds.flatMap((h) => [h.from, h.until])])].filter((t) => t >= at && t <= now).sort((a, b) => a - b);
  for (let i = 1; i < edges.length; i++) {
    if (drained >= full) return full; // once empty it stays empty
    const a = edges[i - 1], b = edges[i];
    const net = holds.reduce((n, h) => n + (h.from <= a && h.until >= b ? h.side : 0), 0);
    drained = Math.max(0, drained + net * (b - a));
  }
  return Math.min(full, drained);
}

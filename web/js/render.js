// The living layer drawn over the map: balls, links, fields, the player and effects.
import { RULES, M_PER_DEG, CELL } from '../../shared/rules.js';

const TAU = Math.PI * 2;
export const ownerColor = (owner, me) => (owner === me ? '#3df5ff' : `hsl(${[318, 28, 52, 0, 278, 96][owner % 6]} 100% 62%)`);

export function createRenderer(canvas, world) {
  const g = canvas.getContext('2d');
  const sprites = new Map(), icons = new Map();
  let low = false, last = 0, W = 0, H = 0;
  const effects = [];

  // A soft glow drawn once per colour; far cheaper than blurring every frame.
  function glow(color) {
    let s = sprites.get(color);
    if (!s) {
      s = document.createElement('canvas');
      s.width = s.height = 128;
      const c = s.getContext('2d');
      const grad = c.createRadialGradient(64, 64, 0, 64, 64, 64);
      grad.addColorStop(0, '#fff');
      grad.addColorStop(0.18, color);
      grad.addColorStop(1, 'transparent');
      c.fillStyle = grad;
      c.fillRect(0, 0, 128, 128);
      sprites.set(color, s);
    }
    return s;
  }
  const dot = (x, y, r, color, alpha = 1) => { g.globalAlpha = alpha; g.drawImage(glow(color), x - r, y - r, r * 2, r * 2); g.globalAlpha = 1; };
  function icon(id) {
    let img = icons.get(id);
    if (!img) { img = new Image(); img.src = `icons/${world.iconFile(id)}`; icons.set(id, img); }
    return img;
  }
  const ring = (x, y, r, color, width = 2, alpha = 1, from = 0, to = TAU) => {
    g.globalAlpha = alpha; g.strokeStyle = color; g.lineWidth = width;
    g.beginPath(); g.arc(x, y, Math.max(0, r), from, to); g.stroke(); g.globalAlpha = 1;
  };

  function resize() {
    const dpr = low ? 1 : Math.min(devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  addEventListener('resize', resize);
  new ResizeObserver(resize).observe(canvas);

  function grid(t) {
    const map = world.map(), color = world.colors().grid, b = map.getBounds();
    const step = CELL / 25; // about 700 ft
    if ((b.getNorth() - b.getSouth()) / step > 80) return;
    g.strokeStyle = color; g.lineWidth = 1;
    g.beginPath();
    for (let lat = Math.floor(b.getSouth() / step) * step; lat <= b.getNorth(); lat += step) {
      const y = map.project([b.getWest(), lat]).y; g.moveTo(0, y); g.lineTo(W, y);
    }
    for (let lng = Math.floor(b.getWest() / step) * step; lng <= b.getEast(); lng += step) {
      const x = map.project([lng, b.getSouth()]).x; g.moveTo(x, 0); g.lineTo(x, H);
    }
    g.stroke();
    if (!low) {
      const sweep = (t / 25) % (H + 200);
      const grad = g.createLinearGradient(0, sweep - 160, 0, sweep);
      grad.addColorStop(0, 'transparent'); grad.addColorStop(1, color);
      g.fillStyle = grad; g.globalAlpha = 0.35; g.fillRect(0, sweep - 160, W, 160); g.globalAlpha = 1;
    }
  }

  function fields(t, to, me) {
    for (const f of world.data().fields) {
      const pts = [to(f.alat, f.alng), to(f.blat, f.blng), to(f.clat, f.clng)];
      const color = ownerColor(f.owner, me);
      g.beginPath(); pts.forEach((p, i) => g[i ? 'lineTo' : 'moveTo'](p.x, p.y)); g.closePath();
      g.fillStyle = color;
      g.globalAlpha = 0.1 + 0.045 * Math.sin(t / 700 + f.id);
      g.fill();
      if (!low) { // a band of light sliding across the field
        const xs = pts.map((p) => p.x), min = Math.min(...xs), span = Math.max(...xs) - min || 1;
        const x = min - span * 0.3 + ((t / 2600 + f.id * 0.37) % 1) * span * 1.6;
        const grad = g.createLinearGradient(x - span * 0.25, 0, x + span * 0.25, span * 0.2);
        grad.addColorStop(0, 'transparent'); grad.addColorStop(0.5, color); grad.addColorStop(1, 'transparent');
        g.fillStyle = grad; g.globalAlpha = 0.16; g.fill();
      }
      g.globalAlpha = 1;
    }
  }

  function links(t, to, me) {
    for (const l of world.data().links) {
      const a = to(l.alat, l.alng), b = to(l.blat, l.blng), color = ownerColor(l.owner, me);
      const path = () => { g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); };
      g.strokeStyle = color;
      g.lineWidth = 8; g.globalAlpha = 0.18; path();
      g.lineWidth = 2.2; g.globalAlpha = 0.9; path();
      g.strokeStyle = '#fff'; g.lineWidth = 1.6; g.setLineDash([3, 22]); g.lineDashOffset = -t / 22; g.globalAlpha = 0.85; path(); g.setLineDash([]);
      g.globalAlpha = 1;
      if (!low) for (let i = 0; i < 2; i++) {
        const k = (t / 1800 + i / 2 + l.id * 0.13) % 1;
        dot(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k, 9, color);
      }
    }
  }

  function balls(t, to, me) {
    const zoom = Math.min(1.25, Math.max(0.45, (world.map().getZoom() - 11) / 5));
    for (const b of world.data().balls) {
      const p = to(b.lat, b.lng);
      if (p.x < -60 || p.y < -60 || p.x > W + 60 || p.y > H + 60) continue;
      const color = ownerColor(b.owner, me);
      const pulse = 1 + 0.12 * Math.sin(t / 260 + b.id * 1.7) + 0.05 * Math.sin(t / 71 + b.id);
      dot(p.x, p.y, 30 * zoom * pulse, color);
      ring(p.x, p.y, 13 * zoom, color, 1.5, 0.9);
      if (!low) {
        for (let i = 0; i < 3; i++) { // arcs surging around the core
          const a = t / (380 + i * 90) * (i % 2 ? -1 : 1) + i * 2.1 + b.id;
          ring(p.x, p.y, (16 + i * 4) * zoom * pulse, color, 1.4, 0.75 - i * 0.18, a, a + 1.3);
        }
        const wave = (t / 1500 + b.id * 0.29) % 1;
        ring(p.x, p.y, (14 + wave * 34) * zoom, color, 1.2, (1 - wave) * 0.6);
      }
      if (world.attacked(b.id)) { // red alarm rings closing on a ball under attack
        for (let i = 0; i < 2; i++) { const k = (t / 800 + i / 2) % 1; ring(p.x, p.y, (60 - k * 46) * zoom, '#ff4f6d', 3, k); }
        dot(p.x, p.y, 34 * zoom, '#ff4f6d', 0.35 + 0.3 * Math.sin(t / 90));
      }
      const marked = world.targets().get(b.id);
      if (marked) {
        const c = marked === 'ok' ? '#b6ff5c' : '#ff5c6c';
        g.setLineDash([6, 5]); g.lineDashOffset = -t / 40; ring(p.x, p.y, 30 * zoom, c, 2.5); g.setLineDash([]);
      }
      if (b.id === world.selected()) ring(p.x, p.y, 36 * zoom, '#fff', 2, 0.9);
    }
  }

  function blocked(t, to) {
    const zones = world.blockers();
    if (!zones) return;
    const me = world.me();
    for (const z of zones) {
      const p = to(z.lat, z.lng);
      const r = RULES.SPACING_M / world.metersPerPixel(z.lat);
      if (p.x + r < 0 || p.y + r < 0 || p.x - r > W || p.y - r > H) continue;
      g.fillStyle = '#ff2e4d'; g.globalAlpha = 0.11 + 0.03 * Math.sin(t / 250);
      g.beginPath(); g.arc(p.x, p.y, r, 0, TAU); g.fill();
      g.setLineDash([10, 8]); g.lineDashOffset = -t / 60; ring(p.x, p.y, r, '#ff5c6c', 1.8, 0.85); g.setLineDash([]);
    }
    if (me) { const p = to(me.lat, me.lng); ring(p.x, p.y, 4, '#fff'); }
  }

  function player(t, to) {
    const me = world.me();
    if (!me) return;
    const p = to(me.lat, me.lng);
    const accR = me.acc / world.metersPerPixel(me.lat);
    const good = me.acc <= RULES.MAX_ACCURACY_M, color = good ? '#3df5ff' : '#ffb03a';
    g.fillStyle = color; g.globalAlpha = 0.09; g.beginPath(); g.arc(p.x, p.y, Math.min(accR, 2000), 0, TAU); g.fill(); g.globalAlpha = 1;
    ring(p.x, p.y, Math.min(accR, 2000), color, 1.2, 0.6);
    if (world.holding()?.type === 'create') return;
    const bob = Math.sin(t / 420) * 2.5;
    dot(p.x, p.y, 34 + 3 * Math.sin(t / 300), color, 0.55);
    ring(p.x, p.y, 22, color, 1.5, 0.8, t / 600, t / 600 + 4.2);
    if (!low) for (let i = 0; i < 4; i++) {
      const a = t / 900 + i * TAU / 4;
      dot(p.x + Math.cos(a) * 27, p.y + Math.sin(a) * 27 * 0.6, 6, color);
    }
    const img = icon(world.myIcon());
    if (img.complete && img.naturalWidth) {
      g.save(); g.translate(p.x, p.y + bob);
      const s = 34 * (1 + 0.04 * Math.sin(t / 210));
      g.rotate(Math.sin(t / 900) * 0.09);
      g.drawImage(img, -s / 2, -s / 2, s, s);
      g.restore();
    }
  }

  /** The link being shot, and any field filling up behind it. */
  function shot(t, to) {
    const s = world.scene();
    if (!s) return;
    const color = '#3df5ff';
    const lerp = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
    const line = (a, b, width, alpha, stroke = color) => {
      g.strokeStyle = stroke; g.lineWidth = width; g.globalAlpha = alpha; g.lineCap = 'round';
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke(); g.globalAlpha = 1;
    };
    const beam = (a, b) => { line(a, b, 16, 0.22); line(a, b, 6, 0.85); line(a, b, 2, 1, '#fff'); };

    for (const tri of s.fields) {
      const [a, b, c] = tri.map((p) => to(p.lat, p.lng));
      const edges = Math.min(1, s.fill / 0.35), f = Math.max(0, (s.fill - 0.2) / 0.8);
      if (edges > 0) { beam(a, lerp(a, c, edges)); beam(b, lerp(b, c, edges)); }
      if (f <= 0) continue;
      const level = 1 - (1 - f) ** 2, p = lerp(a, c, level), q = lerp(b, c, level);
      const mid = lerp(a, b, 0.5), grad = g.createLinearGradient(mid.x, mid.y, c.x, c.y);
      grad.addColorStop(0, '#1b4bd8'); grad.addColorStop(Math.max(0.01, level * 0.7), color); grad.addColorStop(Math.min(1, level + 0.02), '#fff');
      g.fillStyle = grad; g.globalAlpha = 0.42;
      g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.lineTo(q.x, q.y); g.lineTo(p.x, p.y); g.closePath(); g.fill(); g.globalAlpha = 1;
      if (f < 1) { // the bright, rippling surface of the rising energy
        g.strokeStyle = '#fff'; g.lineWidth = 3; g.beginPath();
        for (let i = 0; i <= 24; i++) {
          const pt = lerp(p, q, i / 24), wave = Math.sin(t / 70 + i * 0.9) * 4 * Math.sin((Math.PI * i) / 24);
          g[i ? 'lineTo' : 'moveTo'](pt.x, pt.y + wave);
        }
        g.stroke();
        for (let i = 0; i < (low ? 5 : 22); i++) {
          const k = (t / 500 + i * 0.618) % 1, pt = lerp(p, q, (i * 0.382) % 1), up = lerp(pt, c, k * 0.18);
          dot(up.x, up.y, 7 * (1 - k) + 2, color, 1 - k);
        }
      }
    }

    const a = to(s.from.lat, s.from.lng), head = lerp(a, to(s.to.lat, s.to.lng), s.head);
    beam(a, head);
    if (s.head > 0 && s.head < 1) {
      for (let i = 0; i < (low ? 5 : 24); i++) { // sparks thrown off behind the head
        const back = (t / 300 + i * 0.618) % 1, pt = lerp(head, a, back * Math.min(0.3, s.head));
        const spread = Math.sin(i * 12.9 + t / 90) * 16 * back;
        dot(pt.x + spread, pt.y - spread * 0.6, 8 * (1 - back) + 2, color, 1 - back);
      }
      dot(head.x, head.y, 46 + 8 * Math.sin(t / 40), color);
      ring(head.x, head.y, 16, '#fff', 2, 0.9);
    }
  }

  /* ---------- effects ---------- */
  // Everything here stays within REACH pixels of the ball, so the charge reads as one object.
  const REACH = 58;
  const noise = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x); };

  /** A jagged spark skating around the ball's surface. */
  function arc(p, radius, start, sweep, seed, color) {
    g.beginPath();
    for (let i = 0; i <= 8; i++) {
      const a = start + (sweep * i) / 8, r = radius + (i % 8 ? (noise(seed + i) - 0.5) * 13 : 0);
      g[i ? 'lineTo' : 'moveTo'](p.x + Math.cos(a) * r, p.y + Math.sin(a) * r);
    }
    g.strokeStyle = color; g.lineWidth = 3.5; g.globalAlpha = 0.55; g.stroke();
    g.strokeStyle = '#fff'; g.lineWidth = 1.2; g.globalAlpha = 0.95; g.stroke();
    g.globalAlpha = 1;
  }

  function hold(t, to) {
    const h = world.holding();
    if (!h) return;
    const p = to(h.lat, h.lng), k = h.k ?? Math.min(1, (performance.now() - h.start) / h.ms);
    const filling = h.type !== 'destroy';
    const color = h.type === 'create' ? '#3df5ff' : h.type === 'recharge' ? '#b6ff5c' : '#ff4f6d';
    const power = filling ? k : 1 - k; // how much energy is in the ball right now
    const beat = Math.sin(t / (h.full ? 75 : 140 - 90 * k));
    const core = (9 + 17 * power) * (1 + (h.full ? 0.09 : 0.06) * beat);
    g.lineCap = 'round';

    dot(p.x, p.y, Math.min(REACH, core * 2.3), color, 0.45 + 0.4 * power);

    // Ripples squeezing into the ball while it fills, breaking away while it drains.
    for (let i = 0; i < (low ? 1 : 3); i++) {
      const phase = (t / (h.full ? 650 : 900 - 350 * k) + i / 3) % 1;
      const out = h.full || !filling ? phase : 1 - phase;
      ring(p.x, p.y, core + out * (REACH - core), color, 1 + 1.5 * (1 - out), (1 - out) * 0.6);
    }

    // Motes spiralling in (or out), each dragging a short tail.
    for (let i = 0; i < (low ? 6 : 18); i++) {
      const phase = (t / (800 - 300 * k) + i * 0.618) % 1;
      for (let tail = 0; tail < (low ? 1 : 4); tail++) {
        const q = Math.max(0, phase - tail * 0.045);
        const d = core * 0.7 + (filling ? 1 - q : q) * (REACH - core * 0.7);
        const a = i * 2.39996 + q * (filling ? 2.6 : -2.6) + t / 1700;
        dot(p.x + Math.cos(a) * d, p.y + Math.sin(a) * d, 5.5 - tail, color, (filling ? Math.min(1, q * 2.5) : 1 - q) * (1 - tail * 0.23));
      }
    }

    // The ball itself, with a white-hot heart.
    dot(p.x, p.y, core * 1.45, color);
    dot(p.x, p.y, core * (0.55 + 0.3 * power) * (1 + 0.1 * Math.sin(t / 31)), '#fff', 0.95);
    ring(p.x, p.y, core, color, 2, 0.9);

    const jump = Math.floor(t / 65); // sparks jump to a new shape a few times a second
    for (let i = 0; i < 1 + Math.round(power * (low ? 2 : 4)); i++)
      arc(p, core + 3, noise(jump + i * 7.7) * TAU, 0.8 + noise(jump * 1.3 + i) * 1.2, jump * 10 + i * 31, color);

    if (h.full) { // full: three orbits lock around the ball and keep spinning
      for (let i = 0; i < 3; i++) {
        g.save(); g.translate(p.x, p.y); g.rotate(t / 900 + (i * Math.PI) / 3);
        g.strokeStyle = color; g.lineWidth = 1.4; g.globalAlpha = 0.75;
        g.beginPath(); g.ellipse(0, 0, 44, 15, 0, 0, TAU); g.stroke();
        g.restore(); g.globalAlpha = 1;
        const turn = t / 900 + (i * Math.PI) / 3, a = t / 210 + i * 2.1;
        const x = Math.cos(a) * 44, y = Math.sin(a) * 15;
        dot(p.x + x * Math.cos(turn) - y * Math.sin(turn), p.y + x * Math.sin(turn) + y * Math.cos(turn), 8, '#fff');
      }
      const flash = (performance.now() - h.fullAt) / 450;
      if (flash < 1) {
        dot(p.x, p.y, REACH * (0.6 + 0.6 * flash), '#fff', 1 - flash);
        ring(p.x, p.y, core + flash * 40, '#fff', 5 * (1 - flash), 1 - flash);
      }
    } else { // the charge gauge hugs the ball
      ring(p.x, p.y, 46, color, 3, 0.2);
      ring(p.x, p.y, 46, '#fff', 3, 0.95, -Math.PI / 2, -Math.PI / 2 + TAU * k);
      const tip = -Math.PI / 2 + TAU * k;
      dot(p.x + Math.cos(tip) * 46, p.y + Math.sin(tip) * 46, 10, color);
    }
    g.lineCap = 'butt';
  }

  function burst(lat, lng, color, n = 60, size = 1) {
    effects.push({ lat, lng, color, size, start: performance.now(), parts: Array.from({ length: low ? n / 4 : n }, () => ({ a: Math.random() * TAU, v: (0.3 + Math.random()) * 150, r: 3 + Math.random() * 7 })) });
  }
  function drawEffects(to) {
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i], k = (performance.now() - e.start) / 1300;
      if (k >= 1) { effects.splice(i, 1); continue; }
      const p = to(e.lat, e.lng), ease = 1 - (1 - k) ** 3;
      ring(p.x, p.y, ease * 190 * e.size, e.color, 6 * (1 - k), 1 - k);
      ring(p.x, p.y, ease * 120 * e.size, '#fff', 3 * (1 - k), 1 - k);
      for (const q of e.parts) dot(p.x + Math.cos(q.a) * q.v * ease * e.size, p.y + Math.sin(q.a) * q.v * ease * e.size, q.r * (1 - k) + 1, e.color, 1 - k);
      dot(p.x, p.y, 110 * (1 - k) * e.size, e.color, 1 - k);
    }
  }

  function frame(t) {
    requestAnimationFrame(frame);
    if (document.hidden || (low && !world.scene() && t - last < 45)) return;
    last = t;
    g.clearRect(0, 0, W, H);
    const map = world.map();
    const to = (lat, lng) => map.project([lng, lat]);
    const me = world.myId();
    if (world.source() === 'grid') grid(t);
    g.globalCompositeOperation = 'source-over';
    blocked(t, to);
    fields(t, to, me);
    links(t, to, me);
    shot(t, to);
    balls(t, to, me);
    player(t, to);
    hold(t, to);
    drawEffects(to);
  }
  resize();
  requestAnimationFrame(frame);
  return { burst, setLow(v) { low = v; resize(); } };
}

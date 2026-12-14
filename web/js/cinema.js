// The link camera: chase the beam to the other ball, pull back to fill in any new field, then come home.
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const ease = (k) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2);
const mix = (a, b, k) => a + (b - a) * k;
const between = (a, b, k) => ({ lat: mix(a.lat, b.lat, k), lng: mix(a.lng, b.lng, k) });

export function createCinema(map, el, { sfx, buzz, burst }) {
  let skipped = false;
  const cinema = { scene: null, skip() { skipped = true; } };

  // Camera moves are driven frame by frame, so the phone's reduced motion setting cannot cut them short.
  const run = (ms, step) => new Promise((done) => {
    const start = performance.now();
    const frame = () => {
      const k = skipped ? 1 : clamp((performance.now() - start) / ms, 0, 1);
      step(k);
      if (k < 1) requestAnimationFrame(frame);
      else done();
    };
    frame();
  });
  const camera = (point, zoom) => map.jumpTo({ center: [point.lng, point.lat], zoom });
  const view = () => { const c = map.getCenter(); return { point: { lat: c.lat, lng: c.lng }, zoom: map.getZoom() }; };
  const travel = (ms, target, zoom) => {
    const from = view();
    return run(ms, (k) => camera(between(from.point, target(), ease(k)), mix(from.zoom, zoom, ease(k))));
  };
  const screen = (p) => map.project([p.lng, p.lat]);

  /** The closest zoom, no closer than `most`, that shows every point clear of the buttons. */
  function fit(points, most) {
    const px = points.map(screen), xs = px.map((p) => p.x), ys = px.map((p) => p.y);
    const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
    const w = Math.max(1, Math.max(...xs) - Math.min(...xs)), h = Math.max(1, Math.max(...ys) - Math.min(...ys));
    const zoom = map.getZoom() + Math.log2(Math.min((el.clientWidth - 90) / w, (el.clientHeight - 260) / h));
    return { point: { lat: (Math.min(...lats) + Math.max(...lats)) / 2, lng: (Math.min(...lngs) + Math.max(...lngs)) / 2 }, zoom: clamp(zoom, 9, most) };
  }

  /**
   * `fields` are the new triangles, each [{lat,lng} x3]. `home` returns where to end up.
   * The camera finishes at the zoom it started with.
   */
  cinema.play = async ({ from, to, fields, home }) => {
    skipped = false;
    const zoom = map.getZoom();
    // Long links are followed from a little higher, so the chase never turns into a blur.
    const a = screen(from), b = screen(to), screens = Math.hypot(b.x - a.x, b.y - a.y) / el.clientHeight;
    const chaseZoom = clamp(zoom - Math.max(0, Math.log2(screens / 2.5)), 9, zoom);
    const flight = clamp(800 + screens * 500, 900, 2000);
    const scene = cinema.scene = { from, to, head: 0, fields: [], fill: 0 };

    await travel(300, () => from, chaseZoom);
    sfx.shoot(flight / 1000);
    buzz(30);
    await run(flight, (k) => { scene.head = ease(k); camera(between(from, to, scene.head), chaseZoom); });
    sfx.arrive();
    buzz([40, 30, 80]);
    burst(to.lat, to.lng, '#3df5ff', 40, 0.8);
    await run(450, () => {});

    if (fields.length) {
      // Put the new link's two ends first, so the energy pours from the link towards the far ball.
      const same = (p, q) => Math.abs(p.lat - q.lat) < 1e-7 && Math.abs(p.lng - q.lng) < 1e-7;
      scene.fields = fields.map((f) => [from, to, f.find((p) => !same(p, from) && !same(p, to)) || f[2]]);
      const wide = fit(scene.fields.flat(), zoom);
      await travel(800, () => wide.point, wide.zoom);
      sfx.field();
      buzz([30, 60, 30, 60, 160]);
      await run(1900, (k) => { scene.fill = k; });
      for (const [, , c] of scene.fields) burst(c.lat, c.lng, '#3df5ff', 40, 0.9);
      await run(800, () => {});
    }

    await travel(800, home, zoom);
    return cinema;
  };
  cinema.end = () => { cinema.scene = null; };
  return cinema;
}

// The base map with automatic fallback: OpenFreeMap, then our own Protomaps file, then a plain neon grid.
import * as maplibregl from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import config from '../../config.json';
import catalog from '../../shared/catalog.json';
import { M_PER_DEG, bboxAround } from '../../shared/rules.js';

const home = config.map.home;
const homeBox = bboxAround(home, home.radiusMiles * 1609.344);
const inHome = (p) => !p || (p.lat > homeBox.s && p.lat < homeBox.n && p.lng > homeBox.w && p.lng < homeBox.e);
const here = (path) => new URL(path, location.href).href.replace(/%7B/g, '{').replace(/%7D/g, '}');

export const SOURCES = { openfreemap: 'OpenFreeMap', pmtiles: 'Backup map', grid: 'Neon grid' };

function layers(kind, c) {
  const line = (id, sourceLayer, filter, color, widths, extra = {}) => ({
    id, type: 'line', source: 'base', 'source-layer': sourceLayer, ...(filter ? { filter } : {}),
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': color, 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], ...widths], ...extra }
  });
  const fill = (id, sourceLayer, color, filter, opacity = 1) => ({
    id, type: 'fill', source: 'base', 'source-layer': sourceLayer, ...(filter ? { filter } : {}), paint: { 'fill-color': color, 'fill-opacity': opacity }
  });
  const label = (id, sourceLayer, size, extra = {}) => ({
    id, type: 'symbol', source: 'base', 'source-layer': sourceLayer, ...extra,
    layout: { 'text-field': ['coalesce', ['get', 'name:latin'], ['get', 'name']], 'text-font': ['Noto Sans Regular'], 'text-size': size, ...(extra.layout || {}) },
    paint: { 'text-color': c.label, 'text-halo-color': c.halo, 'text-halo-width': 1.6 }
  });
  const omt = kind === 'openfreemap';
  const road = omt ? 'transportation' : 'roads';
  const cls = ['get', omt ? 'class' : 'kind'];
  const is = (...values) => ['match', cls, values, true, false];
  const major = omt ? is('motorway', 'trunk', 'primary', 'secondary') : is('highway', 'major_road');
  const minor = omt ? is('tertiary', 'minor', 'service') : is('minor_road');
  const path = omt ? is('path', 'track') : is('path');
  return [
    { id: 'bg', type: 'background', paint: { 'background-color': omt ? c.land : c.water } },
    ...(omt ? [] : [fill('earth', 'earth', c.land)]),
    ...(omt
      ? [fill('wood', 'landcover', c.park, is('wood', 'grass', 'wetland'), 0.8), fill('park', 'park', c.park, null, 0.7)]
      : [fill('park', 'landuse', c.park, is('park', 'forest', 'wood', 'nature_reserve', 'grass', 'golf_course', 'wetland', 'cemetery'), 0.8)]),
    fill('water', 'water', c.water, ['match', ['geometry-type'], ['Polygon', 'MultiPolygon'], true, false]),
    line('stream', omt ? 'waterway' : 'water', ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false], c.water, [10, 0.8, 18, 6]),
    fill('building', omt ? 'building' : 'buildings', c.building),
    line('building-edge', omt ? 'building' : 'buildings', null, c.road, [14, 0.3, 19, 1.4], { 'line-opacity': 0.5 }),
    line('path', road, path, c.path, [13, 0.6, 19, 4], { 'line-dasharray': [2, 1.5], 'line-opacity': 0.8 }),
    line('rail', road, is('rail'), c.rail, [11, 0.6, 19, 3]),
    line('minor-glow', road, minor, c.road, [12, 2, 19, 26], { 'line-opacity': 0.14, 'line-blur': 6 }),
    line('minor', road, minor, c.road, [11, 0.5, 19, 9]),
    line('major-glow', road, major, c.roadMajor, [9, 3, 19, 40], { 'line-opacity': 0.18, 'line-blur': 9 }),
    line('major', road, major, c.roadMajor, [9, 1, 19, 12], { 'line-opacity': 0.85 }),
    label('road-name', omt ? 'transportation_name' : 'roads', 12, { minzoom: 14, layout: { 'symbol-placement': 'line' } }),
    label('place-name', omt ? 'place' : 'places', 14, omt ? {} : { filter: is('locality', 'neighbourhood', 'macrohood') })
  ];
}

export function styleFor(kind, styleId) {
  const c = (catalog.styles.find((s) => s.id === styleId) || catalog.styles[0]).colors;
  if (kind === 'grid') return { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': c.bg } }] };
  const source = kind === 'openfreemap'
    ? { type: 'vector', url: config.map.openfreemapTiles, attribution: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap' }
    : { type: 'vector', url: 'pmtiles://' + here(config.map.pmtilesPath), attribution: 'Protomaps © OpenStreetMap' };
  return { version: 8, glyphs: here('glyphs/{fontstack}/{range}.pbf'), sources: { base: source }, layers: layers(kind, c) };
}

/** A minimal stand-in when the browser cannot create a WebGL map at all. */
function flatView(el, center) {
  let c = [center.lng, center.lat], zoom = 16;
  const world = () => 512 * 2 ** zoom;
  const merc = ([lng, lat]) => { const s = Math.sin((lat * Math.PI) / 180); return [((lng + 180) / 360) * world(), (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world()]; };
  return {
    project(ll) { const [x, y] = merc(ll), [cx, cy] = merc(c); return { x: x - cx + el.clientWidth / 2, y: y - cy + el.clientHeight / 2 }; },
    getZoom: () => zoom, getCenter: () => ({ lng: c[0], lat: c[1] }),
    getBounds() { const b = bboxAround({ lat: c[1], lng: c[0] }, (el.clientHeight * 40_075_016) / world()); return { getSouth: () => b.s, getNorth: () => b.n, getWest: () => b.w, getEast: () => b.e }; },
    jumpTo(o) { c = o.center || c; zoom = o.zoom || zoom; }, easeTo(o) { this.jumpTo(o); }, on() {}, setStyle() {}
  };
}

export function createMap(el, { onSource }) {
  maplibregl.setWorkerUrl(here('vendor/maplibre-gl-worker.mjs'));
  maplibregl.addProtocol('pmtiles', new Protocol().tile);
  const start = { lat: home.lat, lng: home.lng };
  let styleId = 'neon', forced = 'auto', source = null, timer = 0, errors = 0, loaded = false, position = null, map;
  try {
    map = new maplibregl.Map({
      container: el, style: styleFor('grid', styleId), center: [start.lng, start.lat], zoom: 16, minZoom: 9, maxZoom: 19.5,
      attributionControl: false, dragRotate: false, pitchWithRotate: false, touchPitch: false, maxPitch: 0, fadeDuration: 0
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new maplibregl.AttributionControl({ compact: false }), 'bottom-left');
  } catch (e) {
    console.warn('No WebGL map', e);
    map = flatView(el, start);
    forced = 'grid';
  }

  const order = () => ['openfreemap', ...(inHome(position) ? ['pmtiles'] : []), 'grid'];
  function use(kind) {
    clearTimeout(timer);
    source = kind;
    errors = 0;
    loaded = false;
    map.setStyle(styleFor(kind, styleId), { diff: false });
    onSource(kind);
    if (kind !== 'grid') timer = setTimeout(() => { if (!loaded) fail(); }, config.map.loadTimeoutMs);
  }
  function fail() {
    if (forced !== 'auto' || source === 'grid') return;
    const list = order();
    use(list[list.indexOf(source) + 1] || 'grid');
  }
  map.on('data', (e) => { if (e.sourceId === 'base' && e.tile) { loaded = true; errors = 0; clearTimeout(timer); } });
  map.on('error', (e) => {
    const about = e.sourceId === 'base' || /tile|pmtiles|openfreemap|fetch/i.test(String(e.error?.message || e.error?.url || ''));
    if (about && source !== 'grid' && ++errors >= 3) { errors = 0; fail(); }
  });
  // While on a fallback, look for the main map again every few minutes.
  setInterval(async () => {
    if (forced !== 'auto' || source === 'openfreemap' || document.hidden) return;
    try { if ((await fetch(config.map.openfreemapTiles, { cache: 'no-store', signal: AbortSignal.timeout(6000) })).ok) use('openfreemap'); } catch {}
  }, 180_000);

  return {
    map,
    get source() { return source; },
    setPosition(p) {
      position = p;
      if (forced === 'auto' && source === 'pmtiles' && !inHome(p)) use('grid');
    },
    setStyle(id) { if (id !== styleId) { styleId = id; if (source) use(source); } },
    colors: () => (catalog.styles.find((s) => s.id === styleId) || catalog.styles[0]).colors,
    force(kind) { forced = kind; use(kind === 'auto' ? 'openfreemap' : kind); },
    begin() { use(forced === 'auto' ? 'openfreemap' : forced); },
    metersPerPixel: (lat) => (Math.cos((lat * Math.PI) / 180) * 360 * M_PER_DEG) / (512 * 2 ** map.getZoom())
  };
}

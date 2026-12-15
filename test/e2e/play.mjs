// Plays the built site in a real browser against the real Worker code. Run `npm run build` first.
import { chromium } from 'playwright';
import { Miniflare } from 'miniflare4';
import { createServer } from 'node:http';
import { execSync, execFile } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const ORIGIN = 'http://localhost:8787', API = 'http://localhost:8788', shots = process.env.SHOTS || '.test-build/shots';
mkdirSync(shots, { recursive: true });
execSync('npx wrangler deploy --dry-run --outdir ../.test-build -c worker/wrangler.jsonc', { stdio: 'ignore' });
const mf = new Miniflare({
  modules: true, scriptPath: '.test-build/index.js', compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
  d1Databases: { DB: 'e2e' }, bindings: { ORIGIN, RP_ID: 'localhost', COUNT_ALL: '1' }, port: 8788,
  serviceBindings: { SELF: (req) => mf.dispatchFetch(req.url, { method: req.method, body: req.body, duplex: 'half' }) }
});
await mf.ready;
const db = await mf.getD1Database('DB');
for (const f of readdirSync('worker/migrations').sort())
  for (const s of readFileSync(`worker/migrations/${f}`, 'utf8').replace(/--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) await db.prepare(s).run();

const types = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', json: 'application/json', webmanifest: 'application/manifest+json', woff2: 'font/woff2' };
const site = createServer((req, res) => {
  let path = decodeURIComponent(new URL(req.url, ORIGIN).pathname).slice(1) || 'index.html';
  const file = path === 'map/home.pmtiles' ? process.env.PMTILES || '' : `dist/${path}`;
  if (!file || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
  const all = readFileSync(file), range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const type = types[file.split('.').pop()] || 'application/octet-stream';
  if (!range) return res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: '"x"' }).end(all);
  const from = Number(range[1]), to = Math.min(range[2] ? Number(range[2]) : all.length - 1, all.length - 1);
  res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${from}-${to}/${all.length}`, ETag: '"x"' }).end(all.subarray(from, to + 1));
}).listen(8787);

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
let blockOpenFreeMap = false;
const problems = [];
const home = { lat: 29.2858, lng: -81.0559 };
const north = (m) => ({ latitude: home.lat + m / 111195, longitude: home.lng, accuracy: 8 });
const east = (m, n = 0) => ({ latitude: home.lat + n / 111195, longitude: home.lng + m / (111195 * Math.cos(home.lat * Math.PI / 180)), accuracy: 8 });

async function phone(name) {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, geolocation: north(0), permissions: ['geolocation', 'notifications'] });
  // The sandbox browser cannot use the outbound proxy, so fetch outside map data with curl.
  await context.route('https://tiles.openfreemap.org/**', (route) => {
    if (blockOpenFreeMap) return route.abort();
    execFile('curl', ['-s', '--max-time', '20', '--compressed', route.request().url()], { encoding: 'buffer', maxBuffer: 2e7 }, (err, out) =>
      err ? route.abort() : route.fulfill({ body: out, headers: { 'access-control-allow-origin': '*' }, contentType: route.request().url().endsWith('.pbf') ? 'application/x-protobuf' : 'application/json' }));
  });
  await context.addInitScript((api) => localStorage.setItem('el-apiOverride', JSON.stringify(api)), API);
  // The headless browser always reports notifications as blocked; pretend nobody has been asked yet.
  await context.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
  const page = await context.newPage();
  page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/openfreemap|ERR_FAILED|404/.test(m.text())) problems.push(`${name} console: ${m.text()}`); });
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto(ORIGIN);
  await page.getByRole('button', { name: 'I understand' }).click();
  await page.getByPlaceholder('Username').fill(name);
  await page.getByRole('button', { name: 'Create account with a passkey' }).click();
  await page.getByText('I saved it somewhere safe').click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Collect' }).waitFor();
  return { page, context };
}
const travel = () => db.prepare('DELETE FROM presence').run();
async function moveTo(p, pos) { await travel(); await p.context.setGeolocation(pos); await p.page.reload(); await p.page.waitForFunction(() => !document.querySelector('#main').disabled); }
async function hold(p, ms) {
  const box = await p.page.locator('#main').boundingBox();
  await p.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.page.mouse.down();
  await p.page.waitForTimeout(ms);
}
const shot = (p, name) => p.page.screenshot({ path: `${shots}/${name}.png` });
const count = async (t) => (await db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE 1`).first()).n;
const step = (s) => console.log('✓', s);

try {
  const ann = await phone('Ann');
  await shot(ann, '01-daily');
  await ann.page.getByRole('button', { name: 'Collect' }).click();
  await ann.page.getByRole('button', { name: 'Not now' }).click();
  await ann.page.waitForFunction(() => !document.querySelector('#main').disabled);
  await ann.page.waitForTimeout(6000);
  step(`signed up; map source: ${await ann.page.locator('#chip-map').textContent()}`);
  await shot(ann, '02-map');

  await hold(ann, 3000); await ann.page.mouse.up();
  await ann.page.waitForTimeout(12000);
  assert.equal(await count('balls'), 0);
  step('releasing early cancels');
  await hold(ann, 3000); await shot(ann, '03-charging'); await ann.page.waitForTimeout(9000);
  assert.equal(await count('balls'), 1);
  await ann.page.waitForTimeout(9000); // well past full, still holding
  assert.equal(await ann.page.locator('#main-label').textContent(), 'FULL');
  await shot(ann, '03-full');
  await ann.page.mouse.up();
  await ann.page.waitForTimeout(1500);
  assert.notEqual(await ann.page.locator('#main-label').textContent(), 'FULL');
  assert.equal(await count('balls'), 1);
  step('10 s hold creates a ball, and the button can stay held after it is full');
  await shot(ann, '04-ball');

  await moveTo(ann, east(420));
  await hold(ann, 11500); await ann.page.mouse.up(); await ann.page.waitForTimeout(1500);
  await moveTo(ann, east(200, 400));
  await hold(ann, 11500); await ann.page.mouse.up(); await ann.page.waitForTimeout(1500);
  assert.equal(await count('balls'), 3);
  let links = 0;
  const link = async (at) => {
    await moveTo(ann, at);
    await ann.page.waitForSelector('#link:not([hidden])', { timeout: 15000 });
    await ann.page.locator('#link').click({ force: true });
    await ann.page.locator('.target:not(.blocked)').first().click();
    await ann.page.locator('#cinema').waitFor();
    await ann.page.waitForTimeout(900);
    await shot(ann, `link-${++links}-shot`);
    for (let i = 0; await ann.page.locator('#cinema').isVisible(); i++) { await shot(ann, `link-${links}-frame-${i}`); await ann.page.waitForTimeout(250); }
    await ann.page.waitForTimeout(1200);
    // Back to the link options while there is still a ball to link to.
    if (links === 1) { await ann.page.locator('#linkbar').waitFor(); await shot(ann, 'link-again'); await ann.page.locator('#linkcancel').click(); }
  };
  await link(north(0));
  await link(east(420));
  await link(east(200, 400));
  assert.equal(await count('links'), 3);
  assert.equal(await count('fields'), 1);
  step('three links make a field');
  await ann.page.locator('#celebrate').click().catch(() => {});
  await moveTo(ann, east(200, 150));
  await ann.page.waitForTimeout(5000);
  await shot(ann, '05-field');

  await ann.page.locator('#shop').click(); await shot(ann, '06-shop'); await ann.page.locator('#panel .x').click();
  await ann.page.locator('#mine').click(); await ann.page.getByText('Your balls (3)').waitFor(); await ann.page.locator('#panel .x').click();
  await ann.page.locator('#menu').click(); await ann.page.waitForTimeout(1500); await shot(ann, '07-settings');
  await ann.page.getByText('Developer mode').click();
  await ann.page.getByText('Developer', { exact: true }).waitFor();
  for (const source of ['pmtiles', 'grid']) {
    await ann.page.locator('select').selectOption(source);
    await ann.page.locator('#panel .x').click();
    await ann.page.waitForTimeout(5000);
    step(`developer map switch: ${await ann.page.locator('#chip-map').textContent()}`);
    await shot(ann, `08-${source}`);
    await ann.page.locator('#menu').click();
  }
  await ann.page.locator('#panel .x').click();

  blockOpenFreeMap = true;
  await ann.page.reload();
  await ann.page.waitForFunction(() => document.querySelector('#chip-map').textContent !== 'OpenFreeMap', null, { timeout: 30000 });
  step(`with OpenFreeMap blocked it falls back to: ${await ann.page.locator('#chip-map').textContent()}`);
  blockOpenFreeMap = false;

  const bob = await phone('Bob');
  await bob.page.getByRole('button', { name: 'Collect' }).click();
  await bob.page.getByRole('button', { name: 'Not now' }).click();
  await moveTo(bob, north(0));
  await bob.page.waitForFunction(() => document.querySelector('#main-label').textContent === 'DEACTIVATE');
  await shot(bob, '09-rival');
  await bob.page.waitForTimeout(3000);
  const xy = await bob.page.evaluate(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));
  await bob.page.mouse.click(xy.x, xy.y);
  await bob.page.getByText("Ann's energy ball").waitFor();
  await shot(bob, '10-info');
  await bob.page.locator('#panel .x').click();
  // Bob starts; Ann, far away, gets the alarm and recharges.
  await travel();
  await ann.context.setGeolocation(east(2000, 2000));
  await hold(bob, 500);
  await ann.page.locator('#main[data-type=recharge]').waitFor({ timeout: 20000 });
  await ann.page.waitForTimeout(600);
  await shot(ann, '13-under-attack');
  await hold(ann, 9000);
  await shot(ann, '14-holding');
  await shot(bob, '15-held-off');
  await bob.page.getByText('The owner is holding you off').waitFor({ timeout: 5000 });
  // Ann lets go: the meter runs down again. Then she grabs it and Bob gives up.
  await ann.page.mouse.up();
  await ann.page.waitForTimeout(2500);
  await bob.page.getByText('The owner is holding you off').waitFor({ state: 'hidden', timeout: 5000 });
  await hold(ann, 3000);
  await bob.page.mouse.up();
  await ann.page.getByText('They gave up').waitFor({ timeout: 10000 });
  await ann.page.mouse.up();
  await ann.page.locator('#attack').waitFor({ state: 'hidden', timeout: 10000 });
  assert.equal(await count('balls'), 3);
  step('owner holds RECHARGE to stall the attacker, and wins when the attacker lets go');
  await ann.context.setGeolocation(east(200, 150));
  await moveTo(bob, north(0));
  await bob.page.waitForFunction(() => document.querySelector('#main-label').textContent === 'DEACTIVATE');
  await hold(bob, 16000); await shot(bob, '11-deactivating'); await bob.page.waitForTimeout(17000); await bob.page.mouse.up();
  await bob.page.waitForTimeout(1500);
  assert.equal(await count('balls'), 2);
  assert.equal(await count('links'), 1);
  assert.equal(await count('fields'), 0);
  step('rival ball deactivated with its links and field');

  const owner = await ann.context.newPage();
  owner.on('pageerror', (e) => problems.push(`owner: ${e.message}`));
  owner.on('dialog', (d) => d.accept());
  await owner.goto(`${ORIGIN}/admin.html`);
  await owner.locator('#tiles div').first().waitFor();
  const download = owner.waitForEvent('download');
  await owner.getByRole('button', { name: 'Create backup key' }).click();
  await (await download).saveAs(`${shots}/key.json`);
  await owner.getByText('A backup key is set').waitFor();
  await owner.screenshot({ path: `${shots}/12-owner.png`, fullPage: true });
  step('owner page shows visitors and makes a backup key');
  const sw = await ann.page.evaluate(async () => !!(await navigator.serviceWorker.ready).active);
  assert.ok(sw); step('service worker active');
} finally {
  console.log(problems.length ? `PROBLEMS:\n${[...new Set(problems)].join('\n')}` : 'no page errors');
  await browser.close(); site.close(); await mf.dispose();
}

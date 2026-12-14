// Builds the site into dist/. Everything the game needs is bundled; nothing comes from a CDN.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const out = 'dist';
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/vendor`, { recursive: true });
mkdirSync(`${out}/fonts`, { recursive: true });

await build({ entryPoints: { main: 'web/js/main.js', admin: 'web/js/admin.js' }, bundle: true, format: 'esm', minify: true, target: ['es2022', 'safari16'], outdir: out, logLevel: 'warning' });
for (const f of ['index.html', 'admin.html', 'style.css', 'manifest.webmanifest']) cpSync(`web/${f}`, `${out}/${f}`);
for (const d of ['icons', 'app', 'glyphs', 'licenses']) cpSync(`web/${d}`, `${out}/${d}`, { recursive: true });
cpSync('shared/catalog.json', `${out}/icons/catalog.json`);
for (const f of ['maplibre-gl.css', 'maplibre-gl-worker.mjs', 'maplibre-gl-shared.mjs']) cpSync(`node_modules/maplibre-gl/dist/${f}`, `${out}/vendor/${f}`);
for (const [family, weight] of [['orbitron', 600], ['orbitron', 800], ['rajdhani', 500], ['rajdhani', 700]])
  cpSync(`node_modules/@fontsource/${family}/files/${family}-latin-${weight}-normal.woff2`, `${out}/fonts/${family}-${weight}.woff2`);
mkdirSync(`${out}/licenses`, { recursive: true });
for (const [from, to] of [['maplibre-gl/LICENSE.txt', 'maplibre-gl.txt'], ['@simplewebauthn/browser/LICENSE.md', 'simplewebauthn.txt'],
  ['@fontsource/orbitron/LICENSE', 'orbitron.txt'], ['@fontsource/rajdhani/LICENSE', 'rajdhani.txt']])
  if (existsSync(`node_modules/${from}`)) cpSync(`node_modules/${from}`, `${out}/licenses/${to}`);
writeFileSync(`${out}/.nojekyll`, '');
const version = createHash('sha256').update(readFileSync(`${out}/main.js`)).update(readFileSync(`${out}/style.css`)).update(readFileSync(`${out}/index.html`)).digest('hex').slice(0, 10);
writeFileSync(`${out}/sw.js`, readFileSync('web/sw.js', 'utf8').replace('__VERSION__', version));
console.log('Built', version);

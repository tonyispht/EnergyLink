// Renders the Home Screen icons. Run once; the PNGs are committed.
import { chromium } from 'playwright';
const art = (pad) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${100 + 2 * pad} ${100 + 2 * pad}" width="100%" height="100%">
<rect x="${-pad}" y="${-pad}" width="${100 + 2 * pad}" height="${100 + 2 * pad}" fill="#070b18"/>
<defs><radialGradient id="g"><stop offset="0" stop-color="#fff"/><stop offset=".35" stop-color="#3df5ff"/><stop offset="1" stop-color="#3df5ff" stop-opacity="0"/></radialGradient></defs>
<path d="M22 70 50 24 78 70Z" fill="#3df5ff" opacity=".14"/><path d="M22 70 50 24 78 70Z" fill="none" stroke="#3df5ff" stroke-width="3"/>
<circle cx="50" cy="24" r="17" fill="url(#g)"/><circle cx="22" cy="70" r="17" fill="url(#g)"/><circle cx="78" cy="70" r="17" fill="url(#g)"/>
<circle cx="50" cy="55" r="5" fill="#ff4fd8"/></svg>`;
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [name, size, pad] of [['icon-192', 192, 0], ['icon-512', 512, 0], ['apple-touch-icon', 180, 4], ['icon-maskable', 512, 16]]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0;width:${size}px;height:${size}px}</style>${art(pad)}`);
  await page.screenshot({ path: `web/app/${name}.png` });
}
await browser.close();

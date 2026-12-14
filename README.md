# EnergyLink

A real-world GPS game: charge energy balls where you stand, link them, and claim the ground inside.

**Play:** https://tonyispht.github.io/EnergyLink/  
**Owner page** (visitors, alerts, backup key): https://tonyispht.github.io/EnergyLink/admin.html

## Parts

| Part | Where |
|---|---|
| Game site | GitHub Pages, built from `web/` |
| Rules and server | Cloudflare Worker `energylink` (`worker/`) with D1 database `energylink-db` |
| Map | OpenFreeMap, then a Protomaps extract of the home area served from Pages, then a plain neon grid |
| Deploy | `.github/workflows/deploy.yml` on every push to `main` |
| Backup | `.github/workflows/backup.yml` daily, encrypted to the owner's key |

The only secret is `CLOUDFLARE_API_TOKEN` in the repository's Actions secrets.

## Changing things

- **Addresses and home area:** `config.json`. Add more server addresses to `apiBase` as fallbacks. Changing `rpId` (the site's domain) makes existing passkeys stop working.
- **Game numbers:** `shared/rules.js`.
- **New icon:** add an SVG to `web/icons/` and an entry to `shared/catalog.json`.
- **New map style:** add an entry with colours to `shared/catalog.json`.

## Backups

1. Sign in on the owner page and press **Create backup key**. Keep the downloaded file safe.
2. From the next run, each day's backup is under Actions → Backup, kept for 90 days.
3. To open one, unzip it and use **Open a backup** on the owner page. You get a `.sql` file.
4. To restore into an empty database: `npx wrangler d1 execute <database> --remote --file energylink-backup.sql`.

## Developing

```
npm ci
npm test                 # server and rule tests
npm run build
node test/e2e/play.mjs   # plays the built game in a headless browser (needs: npx playwright install chromium)
```

## Limits to know

- Cloudflare's free plan allows 100,000 Worker requests a day, shared by every Worker on the account. An open game asks about every 5 seconds (10 with notifications on).
- Browser GPS can be spoofed. The server rejects impossible jumps and fast movement, which does not stop a determined cheat.

Map data © OpenStreetMap contributors. Tiles by OpenFreeMap (© OpenMapTiles) and Protomaps. Library and font licences ship in `licenses/` on the site.

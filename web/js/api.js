import config from '../../config.json';

export class ApiError extends Error {
  constructor(message, code, status, data = {}) { super(message); Object.assign(this, { code, status, data }); }
}
export const store = {
  get(k, d = null) { try { return JSON.parse(localStorage.getItem('el-' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('el-' + k, JSON.stringify(v)); } catch {} }
};
export let session = store.get('token', '');
export function setSession(t) { session = t || ''; store.set('token', session); }
export let testWorld = false;
export function setTestWorld(on) { testWorld = on; }

const bases = (store.get('apiOverride') ? [store.get('apiOverride')] : []).concat(config.apiBase);
let preferred = 0;

/** POSTs as plain text (no CORS preflight, so each call costs one request). Tries each configured server. */
export async function api(path, body = {}) {
  let last;
  for (let i = 0; i < bases.length; i++) {
    const n = (preferred + i) % bases.length;
    let res, data;
    try {
      res = await fetch(`${bases[n]}/${path}`, {
        method: 'POST', body: JSON.stringify({ ...body, t: session || undefined, sim: testWorld || undefined }),
        signal: AbortSignal.timeout(12_000)
      });
      data = await res.json();
    } catch {
      // Cloudflare's own "daily limit" page has no CORS header, so it also arrives here.
      last = new ApiError(navigator.onLine === false ? 'You are offline.' : 'Cannot reach the game server. It may be down or out of free requests for today. Nothing you saved is lost.', 'offline', 0);
      continue;
    }
    preferred = n;
    if (!res.ok) throw new ApiError(data.error || 'Request failed.', data.code, res.status, data);
    return data;
  }
  throw last;
}

// Passkey sign-in and push subscription, shared by the game and the owner page.
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import { api, setSession } from './api.js';

export async function signUp(username) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const o = await api('auth/register/options', { username, tz });
  const response = await startRegistration({ optionsJSON: o.options });
  const r = await api('auth/register/verify', { cid: o.cid, response });
  setSession(r.token);
  return r.recoveryCode;
}
export async function signIn() {
  const o = await api('auth/login/options');
  const response = await startAuthentication({ optionsJSON: o.options });
  setSession((await api('auth/login/verify', { cid: o.cid, response })).token);
}
export async function recover(username, code) {
  const o = await api('auth/recover/options', { username, code });
  const response = await startRegistration({ optionsJSON: o.options });
  const r = await api('auth/recover/verify', { cid: o.cid, response });
  setSession(r.token);
  return r.recoveryCode;
}
export const passkeyMessage = (e) => e?.name === 'NotAllowedError' || e?.name === 'AbortError'
  ? 'The passkey step was closed or timed out. Try again.' : e?.message || 'That did not work.';

export const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches && !document.fullscreenElement || navigator.standalone === true;
export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) || null;
}
/** Must be called from a tap. `vapid` is the server's public key. */
export async function enablePush(vapid) {
  if (!pushSupported()) throw new Error(isIos() ? 'On iPhone, add the game to your Home Screen first, then turn alerts on from there.' : 'This browser cannot receive notifications.');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked. Allow them for this site in your browser settings.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  try {
    sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(vapid) });
  } catch (e) {
    throw new Error(navigator.brave
      ? 'Brave blocked it. Open Brave Settings → Privacy and security, turn on "Use Google services for push messaging", restart Brave and try again.'
      : 'This browser could not set up notifications: ' + e.message);
  }
  await api('push/subscribe', { sub: sub.toJSON() });
}
export async function disablePush() {
  const sub = await currentSubscription();
  if (!sub) return;
  await api('push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}

// All sound is synthesized; there are no audio files.
import { store } from './api.js';

let ctx = null, master = null;
export let muted = store.get('muted', false);
export function setMuted(m) { muted = m; store.set('muted', m); if (master) master.gain.value = m ? 0 : 0.5; }

export function unlock() {
  try {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.5;
      master.connect(ctx.destination);
    }
    if (ctx.state !== 'running') ctx.resume();
  } catch {}
}
for (const type of ['pointerdown', 'keydown', 'touchend']) addEventListener(type, unlock, { passive: true });

function tone({ f, to = f, t = 0, d = 0.3, type = 'sine', v = 0.3 }) {
  if (!ctx || ctx.state !== 'running') return;
  const at = ctx.currentTime + t;
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f, at);
  o.frequency.exponentialRampToValueAtTime(to, at + d);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(v, at + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, at + d);
  o.connect(g).connect(master);
  o.start(at);
  o.stop(at + d + 0.05);
}
const seq = (notes, step, o) => notes.forEach((f, i) => tone({ f, t: i * step, ...o }));

export const sfx = {
  tap: () => tone({ f: 900, to: 1300, d: 0.07, v: 0.15, type: 'triangle' }),
  create: () => { seq([392, 587, 784, 1175], 0.08, { d: 0.6, type: 'triangle' }); tone({ f: 90, to: 40, d: 0.9, v: 0.5 }); },
  shoot: (seconds) => { tone({ f: 160, to: 1500, d: seconds, type: 'sawtooth', v: 0.14 }); tone({ f: 320, to: 2400, d: seconds, v: 0.12 }); },
  arrive: () => { tone({ f: 880, to: 660, d: 0.5 }); tone({ f: 120, to: 50, d: 0.4, v: 0.45 }); },
  field: () => { seq([262, 330, 392, 523, 659], 0.28, { d: 1.2, v: 0.18 }); tone({ f: 80, to: 420, d: 1.9, type: 'sawtooth', v: 0.12 }); },
  destroy: () => { tone({ f: 700, to: 35, d: 0.9, type: 'sawtooth', v: 0.3 }); tone({ f: 70, to: 30, t: 0.05, d: 1, v: 0.5 }); },
  attack: () => seq([988, 740, 988, 740, 988], 0.16, { d: 0.2, type: 'square', v: 0.2 }),
  alert: () => seq([1047, 784, 1047], 0.13, { d: 0.25, type: 'square', v: 0.12 }),
  levelup: () => { seq([523, 659, 784, 1047, 784, 1047, 1319], 0.11, { d: 0.5, type: 'triangle' }); },
  reward: () => seq([659, 880, 1319], 0.12, { d: 0.5, type: 'triangle' }),
  fail: () => seq([220, 165], 0.14, { d: 0.25, type: 'square', v: 0.12 }),
  // Same notes as the AI Showcase owner page: two for a returning visitor, three for someone new.
  visit: (fresh) => seq(fresh ? [659, 880, 1319] : [659, 880], 0.14, { d: 0.5, v: 0.35 })
};

/** A hum that rises while a button is held, then stays level. Returns a function that stops it. */
export function chargeHum(seconds, low = 90, high = 720) {
  if (!ctx || ctx.state !== 'running') return () => {};
  const at = ctx.currentTime;
  const o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain(), lfo = ctx.createOscillator(), depth = ctx.createGain();
  o.type = 'sawtooth'; o2.type = 'sine';
  for (const [osc, mul] of [[o, 1], [o2, 2.01]]) {
    osc.frequency.setValueAtTime(low * mul, at);
    osc.frequency.exponentialRampToValueAtTime(high * mul, at + seconds);
  }
  lfo.frequency.setValueAtTime(3, at);
  lfo.frequency.linearRampToValueAtTime(22, at + seconds);
  depth.gain.value = 0.04;
  lfo.connect(depth).connect(g.gain);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(0.09, at + 0.4);
  o.connect(g); o2.connect(g); g.connect(master);
  [o, o2, lfo].forEach((x) => x.start(at)); // runs until stopped, holding its top note
  const stop = () => { try { [o, o2, lfo].forEach((x) => x.stop()); g.disconnect(); } catch {} };
  /** Glides to the top note now, for a charge that fills early. */
  stop.peak = () => {
    const now = ctx.currentTime;
    for (const [p, v] of [[o.frequency, high], [o2.frequency, high * 2.01], [lfo.frequency, 22]]) {
      const from = p.value;
      p.cancelScheduledValues(now);
      p.setValueAtTime(from, now);
      p.linearRampToValueAtTime(v, now + 0.25);
    }
  };
  return stop;
}

export const buzz = (pattern) => { if (store.get('vibrate', true) && navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(pattern); };

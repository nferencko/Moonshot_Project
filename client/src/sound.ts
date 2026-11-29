// Ringtones and alert tones, generated with Web Audio (no audio files).
//
// Browsers (especially iOS Safari) block audio until the user has touched the
// page. We create one shared AudioContext and "unlock" it on the first tap,
// so later rings can play even though they are not triggered by a tap.
// Vibration uses navigator.vibrate, which Android supports and iOS does not;
// on iPhone the buzz comes from push notifications instead.

let ctx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (ctx) return ctx;
  const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  return ctx;
}

function unlock() {
  const c = getCtx();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => {});
  // Playing a silent buffer inside the tap is what actually unlocks iOS.
  const b = c.createBuffer(1, 1, 22050);
  const src = c.createBufferSource();
  src.buffer = b;
  src.connect(c.destination);
  src.start(0);
}
for (const ev of ['pointerdown', 'touchend', 'keydown']) {
  window.addEventListener(ev, unlock, { passive: true, capture: true });
}

/** True once audio can play without a tap (so the UI can nudge the user if not). */
export function audioReady(): boolean {
  return ctx?.state === 'running';
}

function tones(seq: [freq: number, start: number, dur: number][], volume = 0.25) {
  const c = getCtx();
  if (!c) return;
  if (c.state === 'suspended') c.resume().catch(() => {});
  const t0 = c.currentTime + 0.02;
  for (const [f, s, d] of seq) {
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = 'square';
    o.frequency.value = f;
    // Short fade in/out avoids clicks.
    g.gain.setValueAtTime(0, t0 + s);
    g.gain.linearRampToValueAtTime(volume, t0 + s + 0.01);
    g.gain.setValueAtTime(volume, t0 + s + d - 0.02);
    g.gain.linearRampToValueAtTime(0, t0 + s + d);
    o.connect(g).connect(c.destination);
    o.start(t0 + s);
    o.stop(t0 + s + d + 0.02);
  }
}

function vibrate(pattern: number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported (iOS) */
  }
}

/** Phone-style ring, repeating until the returned stop function is called. */
export function startRinging(): () => void {
  const ring = () => {
    tones([
      [1000, 0, 0.35],
      [800, 0.4, 0.35],
      [1000, 0.8, 0.35],
      [800, 1.2, 0.35],
    ]);
    vibrate([700, 300, 700]);
  };
  ring();
  const t = setInterval(ring, 3000);
  return () => {
    clearInterval(t);
    vibrate([0]);
  };
}

/** New dispatch: three rising tones plus a long buzz. */
export function dispatchAlert() {
  tones([
    [660, 0, 0.18],
    [880, 0.22, 0.18],
    [1100, 0.44, 0.35],
  ]);
  vibrate([400, 150, 400, 150, 800]);
}

/** "Dispatch is trying to reach you" / emergency attention tone. */
export function attentionAlert() {
  tones([
    [880, 0, 0.25],
    [880, 0.35, 0.25],
  ]);
  vibrate([400, 150, 400]);
}

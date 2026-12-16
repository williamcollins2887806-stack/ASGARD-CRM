/**
 * Feel «Вахта»: камера, SFX с шинами, hit-stop, тиры A/B/C.
 */

function deviceTier() {
  try {
    const mem = navigator.deviceMemory || 4;
    const cores = navigator.hardwareConcurrency || 4;
    if (mem <= 2 || cores <= 2) return 'C';
    if (mem <= 4 || cores <= 4) return 'B';
    return 'A';
  } catch {
    return 'B';
  }
}

function reducedMotion() {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

const MUTE_KEY = 'vahta_mute_v1';

function createSfx() {
  let ctx = null;
  let master = null;
  let sfxGain = null;
  let ambientGain = null;
  let muted = localStorage.getItem(MUTE_KEY) === '1';
  let unlocked = false;
  let ambientNodes = null;
  let lastSame = { key: '', t: 0 };
  let voices = 0;

  function ensure() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.7;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 4;
      master.connect(comp);
      comp.connect(ctx.destination);
      sfxGain = ctx.createGain();
      sfxGain.gain.value = 0.8;
      sfxGain.connect(master);
      ambientGain = ctx.createGain();
      ambientGain.gain.value = 0.35;
      ambientGain.connect(master);
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    unlocked = true;
    return ctx;
  }

  function canPlay(key) {
    const now = performance.now();
    if (key && lastSame.key === key && now - lastSame.t < 30) return false;
    if (voices >= 16) return false;
    lastSame = { key, t: now };
    return true;
  }

  function tone({ freq = 440, dur = 0.08, type = 'sine', gain = 0.04, slide = 0, key = 't' }) {
    if (muted || !canPlay(key)) return;
    const c = ensure();
    if (!c || !sfxGain) return;
    const t0 = c.currentTime;
    const o = c.createOscillator();
    const g = c.createGain();
    const f = c.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 2400;
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    if (slide) o.frequency.linearRampToValueAtTime(freq + slide, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(f); f.connect(g); g.connect(sfxGain);
    voices += 1;
    o.start(t0);
    o.stop(t0 + dur + 0.02);
    o.onended = () => { voices = Math.max(0, voices - 1); };
  }

  function noiseBurst(dur = 0.05, gain = 0.03, key = 'n') {
    if (muted || !canPlay(key)) return;
    const c = ensure();
    if (!c || !sfxGain) return;
    const n = c.createBuffer(1, Math.floor(c.sampleRate * dur), c.sampleRate);
    const d = n.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
    const src = c.createBufferSource();
    src.buffer = n;
    const g = c.createGain();
    g.gain.value = gain;
    const f = c.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 1600;
    src.connect(f); f.connect(g); g.connect(sfxGain);
    voices += 1;
    src.start();
    src.onended = () => { voices = Math.max(0, voices - 1); };
  }

  function startSeaAmbient() {
    if (muted) return;
    const c = ensure();
    if (!c || !ambientGain || ambientNodes) return;
    // фильтрованный шум = море, не гул 80 Гц
    const len = c.sampleRate * 2;
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * 0.4;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const f = c.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 380;
    const g = c.createGain();
    g.gain.value = 0.0001;
    src.connect(f); f.connect(g); g.connect(ambientGain);
    src.start();
    g.gain.linearRampToValueAtTime(0.45, c.currentTime + 0.4);
    ambientNodes = { src, g };
  }

  function stopAmbient() {
    try {
      ambientNodes?.src?.stop();
    } catch { /* */ }
    ambientNodes = null;
  }

  function setMuted(v) {
    muted = !!v;
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    if (master) master.gain.value = muted ? 0 : 0.7;
    if (muted) stopAmbient();
  }

  function onVisibility() {
    if (!ctx) return;
    if (document.hidden) {
      if (master) {
        master.gain.linearRampToValueAtTime(0.0001, ctx.currentTime + 0.2);
      }
      setTimeout(() => { try { ctx.suspend(); } catch { /* */ } }, 250);
    } else {
      ctx.resume().catch(() => {});
      if (master && !muted) master.gain.linearRampToValueAtTime(0.7, ctx.currentTime + 0.3);
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  return {
    unlock: () => { ensure(); startSeaAmbient(); },
    setMuted,
    isMuted: () => muted,
    unlocked: () => unlocked,
    ui: () => tone({ freq: 520, dur: 0.05, type: 'triangle', gain: 0.03, key: 'ui' }),
    spark: (temp = 65) => {
      noiseBurst(0.04, 0.022, 'spark');
      tone({ freq: 600 + temp * 4, dur: 0.05, type: 'sawtooth', gain: 0.018, slide: 100, key: 'spark2' });
    },
    arc: (temp = 65) => tone({ freq: 180 + temp * 1.5, dur: 0.1, type: 'sawtooth', gain: 0.03, key: 'arc' }),
    burn: () => {
      noiseBurst(0.14, 0.05, 'burn');
      tone({ freq: 120, dur: 0.22, type: 'square', gain: 0.04, slide: -40, key: 'burn2' });
    },
    win: () => {
      tone({ freq: 523, dur: 0.12, type: 'triangle', gain: 0.05, key: 'w1' });
      setTimeout(() => tone({ freq: 659, dur: 0.12, type: 'triangle', gain: 0.05, key: 'w2' }), 90);
      setTimeout(() => tone({ freq: 784, dur: 0.18, type: 'triangle', gain: 0.055, key: 'w3' }), 180);
    },
    whoosh: () => noiseBurst(0.12, 0.03, 'whoosh'),
    ambientSea: startSeaAmbient,
    stopAmbient,
  };
}

export function createFeel({ haptic, tier: forcedTier } = {}) {
  let tier = forcedTier || deviceTier();
  const motionOff = reducedMotion();
  const sfx = createSfx();
  let shake = { x: 0, y: 0, until: 0 };
  let hitStopUntil = 0;
  let lastHitStop = 0;
  let zoom = 1;
  let lastHaptic = 0;
  let hapticCount = 0;
  let hapticWindow = 0;

  function hapticOk() {
    const now = performance.now();
    if (now - lastHaptic < 60) return false;
    if (now - hapticWindow > 1000) { hapticWindow = now; hapticCount = 0; }
    if (hapticCount >= 6) return false;
    lastHaptic = now;
    hapticCount += 1;
    return true;
  }

  function emit(kind, payload = {}) {
    const now = performance.now();
    switch (kind) {
      case 'unlock':
        sfx.unlock();
        break;
      case 'ui':
        sfx.ui();
        if (hapticOk()) haptic?.light?.();
        break;
      case 'spark':
        if (tier !== 'C') sfx.spark(payload.temp);
        if (!motionOff && tier === 'A') {
          shake = { x: (Math.random() - 0.5) * 2.5, y: (Math.random() - 0.5) * 2.5, until: now + 60 };
        }
        if (hapticOk()) haptic?.light?.();
        break;
      case 'arc':
        sfx.arc(payload.temp);
        if (payload.perfect) {
          if (hapticOk()) haptic?.medium?.();
          if (!motionOff && now - lastHitStop > 800) {
            hitStopUntil = now + 34;
            lastHitStop = now;
          }
        }
        break;
      case 'burn':
        sfx.burn();
        if (hapticOk()) haptic?.error?.();
        if (!motionOff) shake = { x: 5, y: -3, until: now + 160 };
        break;
      case 'win':
        sfx.win();
        if (hapticOk()) haptic?.success?.();
        if (!motionOff) zoom = 1.04;
        break;
      case 'whoosh':
        sfx.whoosh();
        break;
      case 'mute':
        sfx.setMuted(payload.value ?? !sfx.isMuted());
        break;
      case 'downgrade':
        if (tier === 'A') tier = 'B';
        else if (tier === 'B') tier = 'C';
        break;
      default:
        break;
    }
  }

  function cameraSample(now = performance.now()) {
    const sh = now < shake.until ? shake : { x: 0, y: 0 };
    return {
      x: Math.max(-6, Math.min(6, sh.x)),
      y: Math.max(-6, Math.min(6, sh.y)),
      zoom: motionOff ? 1 : zoom,
      frozen: now < hitStopUntil,
      tier,
      particles: tier === 'A' ? 48 : tier === 'B' ? 24 : 8,
    };
  }

  function resetZoom() { zoom = 1; }

  return {
    emit,
    sfx,
    cameraSample,
    resetZoom,
    getTier: () => tier,
    reducedMotion: motionOff,
  };
}

export default createFeel;

/**
 * ASGARD OIL — звук без файлов.
 *
 * Всё синтезируется на WebAudio: ноль мегабайт в бандле, работает офлайн,
 * не ломает PWA-кэш. AudioContext создаётся по первому тапу — до жеста
 * браузер блокирует автозапуск, и попытка «заиграть при загрузке» даёт тишину
 * вместо звука (частая ловушка).
 *
 * Шины:
 *   sfx   — удар, сбор, крик;
 *   music — фоновая тема.
 * Каждая шина гасится своим переключателем в настройках.
 */

let ctx = null;
let masterSfx = null;
let masterMusic = null;
let started = false;
let musicTimer = null;
let musicStep = 0;

const state = { sound: true, music: false };

function ensureCtx() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC();
  masterSfx = ctx.createGain();
  masterSfx.gain.value = 0.5;
  masterSfx.connect(ctx.destination);
  masterMusic = ctx.createGain();
  masterMusic.gain.value = 0.12;
  masterMusic.connect(ctx.destination);
  return ctx;
}

/** Вызывать по первому пользовательскому жесту. */
export function unlockAudio() {
  ensureCtx();
  if (!ctx) return false;
  if (ctx.state === 'suspended') ctx.resume();
  started = true;
  if (state.music) startMusic();
  return true;
}

export function configure({ sound, music } = {}) {
  if (sound != null) state.sound = !!sound;
  if (music != null) {
    state.music = !!music;
    if (state.music && started) startMusic();
    else stopMusic();
  }
  if (masterSfx) masterSfx.gain.value = state.sound ? 0.5 : 0;
}

export function audioState() {
  return { ...state, ready: started, supported: !!(window.AudioContext || window.webkitAudioContext) };
}

// ── примитивы синтеза ───────────────────────────────────────────────────────

function noiseBuffer(seconds = 0.08) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i += 1) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 2;
  return buf;
}

function envGain(t0, peak, attack, decay) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + attack + decay);
  return g;
}

// ── звуки событий ───────────────────────────────────────────────────────────

/** Удар по качалке: короткий тупой клик. */
export function tap() {
  if (!state.sound || !ensureCtx() || !started) return;
  const t0 = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer(0.06);
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 320;
  filter.Q.value = 1.1;
  const g = envGain(t0, 0.5, 0.004, 0.07);
  src.connect(filter).connect(g).connect(masterSfx);
  src.start(t0);
  src.stop(t0 + 0.09);

  // низкий «тук» под шумом — даёт вес
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(150, t0);
  osc.frequency.exponentialRampToValueAtTime(70, t0 + 0.08);
  const og = envGain(t0, 0.35, 0.004, 0.09);
  osc.connect(og).connect(masterSfx);
  osc.start(t0);
  osc.stop(t0 + 0.1);
}

/** Продажа нефти: восходящий тон. */
export function collect() {
  if (!state.sound || !ensureCtx() || !started) return;
  const t0 = ctx.currentTime;
  const notes = [523.25, 659.25, 783.99];
  notes.forEach((f, i) => {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = f;
    const g = envGain(t0 + i * 0.06, 0.22, 0.01, 0.16);
    osc.connect(g).connect(masterSfx);
    osc.start(t0 + i * 0.06);
    osc.stop(t0 + i * 0.06 + 0.2);
  });
}

/** Крик бригадира: два расстроенных тона с вибрато. */
export function shout() {
  if (!state.sound || !ensureCtx() || !started) return;
  const t0 = ctx.currentTime;
  [110, 116.5].forEach((f) => {
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(f, t0);
    osc.frequency.linearRampToValueAtTime(f * 1.12, t0 + 0.5);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 7;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 4;
    lfo.connect(lfoGain).connect(osc.frequency);
    const g = envGain(t0, 0.16, 0.03, 0.55);
    osc.connect(g).connect(masterSfx);
    osc.start(t0);
    lfo.start(t0);
    osc.stop(t0 + 0.65);
    lfo.stop(t0 + 0.65);
  });
}

/** Апгрейд: короткий аккорд вверх. */
export function upgrade() {
  if (!state.sound || !ensureCtx() || !started) return;
  const t0 = ctx.currentTime;
  [392, 523.25, 659.25].forEach((f, i) => {
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.frequency.value = f;
    const g = envGain(t0 + i * 0.05, 0.12, 0.01, 0.22);
    osc.connect(g).connect(masterSfx);
    osc.start(t0 + i * 0.05);
    osc.stop(t0 + i * 0.05 + 0.25);
  });
}

// ── фоновая тема ────────────────────────────────────────────────────────────

/** Медленное арпеджио на двух осцилляторах, с паузой между фразами. */
const THEME = [146.83, 174.61, 196.0, 220.0, 196.0, 174.61];

function startMusic() {
  stopMusic();
  if (!ensureCtx()) return;
  const beat = 900;
  musicTimer = setInterval(() => {
    if (!state.music || !started || !ctx) return;
    const t0 = ctx.currentTime;
    const f = THEME[musicStep % THEME.length];
    musicStep += 1;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = f;
    const g = envGain(t0, 0.5, 0.12, beat / 1000 + 0.3);
    osc.connect(g).connect(masterMusic);
    osc.start(t0);
    osc.stop(t0 + beat / 1000 + 0.4);

    const pad = ctx.createOscillator();
    pad.type = 'triangle';
    pad.frequency.value = f / 2;
    const pg = envGain(t0, 0.3, 0.25, beat / 1000 + 0.2);
    pad.connect(pg).connect(masterMusic);
    pad.start(t0);
    pad.stop(t0 + beat / 1000 + 0.3);
  }, beat);
}

function stopMusic() {
  if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
}

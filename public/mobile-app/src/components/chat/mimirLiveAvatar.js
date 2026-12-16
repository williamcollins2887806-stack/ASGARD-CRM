/**
 * ASGARD CRM — портрет Олава для мобильного экрана Мимир Live (v3).
 *
 * Рот по RMS playback (setMouthFromRms), кадры:
 * closed → tiny → small → mid → open → wide.
 */

const BASE = '/game/art/mimir-live-v3';
const EMOTIONS = ['idle', 'think', 'stern'];
const MOUTHS = ['closed', 'tiny', 'small', 'mid', 'open', 'wide'];

const STATE_TO_EMOTION = {
  listening: 'idle',
  thinking: 'think',
  speaking: 'idle',
  idle: 'idle',
};

const ERROR_TO_EMOTION = {
  limit: 'stern',
  time_limit: 'stern',
  forbidden: 'stern',
  unauthorized: 'stern',
  no_key: 'stern',
  disabled: 'stern',
  upstream: 'think',
  upstream_error: 'think',
  start_failed: 'think',
};

function mouthFromRms(rms) {
  const v = Number(rms) || 0;
  if (v < 0.018) return 'closed';
  if (v < 0.035) return 'tiny';
  if (v < 0.06) return 'small';
  if (v < 0.1) return 'mid';
  if (v < 0.16) return 'open';
  return 'wide';
}

export function frameUrl(emotion, mouth) {
  const e = EMOTIONS.includes(emotion) ? emotion : 'idle';
  const m = MOUTHS.includes(mouth) ? mouth : 'closed';
  if (e !== 'idle' && m !== 'closed') return `${BASE}/olav-idle-${m}.webp`;
  return `${BASE}/olav-${e}-${m}.webp`;
}

export function createAvatar(root) {
  if (!root) throw new Error('createAvatar: нет корневого элемента');

  const CROSSFADE_MS = 70;
  const MIN_PAINT_MS = 45;
  const layers = [0, 1].map((i) => {
    const img = document.createElement('img');
    img.className = 'mlv-avatar-layer';
    img.alt = i === 0 ? 'Олав Мудрый' : '';
    img.decoding = 'async';
    img.draggable = false;
    img.style.position = 'absolute';
    img.style.inset = '0';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'contain';
    img.style.willChange = 'opacity';
    img.style.transition = `opacity ${CROSSFADE_MS}ms linear`;
    img.style.opacity = i === 0 ? '1' : '0';
    root.appendChild(img);
    return img;
  });

  const glow = document.createElement('div');
  glow.style.position = 'absolute';
  glow.style.inset = '-14% -20%';
  glow.style.borderRadius = '50%';
  glow.style.pointerEvents = 'none';
  glow.style.background =
    'radial-gradient(circle, color-mix(in oklab, var(--gold) 42%, transparent) 0%, transparent 66%)';
  glow.style.opacity = '0.2';
  glow.style.transition = 'opacity .12s linear';
  root.appendChild(glow);

  root.style.position = 'relative';
  if (!root.style.width) root.style.width = 'min(300px, 72vw)';
  root.style.aspectRatio = '3 / 4';

  let emotion = 'idle';
  let mouth = 'closed';
  let front = 0;
  let speaking = false;
  let lastPaintAt = 0;
  let pendingMouth = null;

  function paint(e, m) {
    const nextUrl = frameUrl(e, m);
    const back = 1 - front;
    const backImg = layers[back];
    if (backImg.getAttribute('src') !== nextUrl) {
      backImg.onerror = () => {
        if (m === 'tiny') backImg.src = frameUrl(e, 'small');
        else if (m === 'open') backImg.src = frameUrl(e, 'wide');
        else backImg.style.opacity = '0';
      };
      backImg.src = nextUrl;
    }
    backImg.style.opacity = '1';
    layers[front].style.opacity = '0';
    front = back;
    mouth = m;
    lastPaintAt = performance.now();
  }

  function applyMouth(next, force) {
    if (!MOUTHS.includes(next)) next = 'closed';
    if (next === mouth && !force) return;
    const now = performance.now();
    if (!force && now - lastPaintAt < MIN_PAINT_MS) {
      pendingMouth = next;
      return;
    }
    pendingMouth = null;
    paint(emotion, next);
    if (pendingMouth && pendingMouth !== mouth) {
      const later = pendingMouth;
      pendingMouth = null;
      setTimeout(() => applyMouth(later), MIN_PAINT_MS);
    }
  }

  function setMouthFromRms(rms) {
    if (!speaking) return;
    applyMouth(mouthFromRms(rms));
  }

  function stopSpeech() {
    pendingMouth = null;
    applyMouth('closed', true);
  }

  function setState(next) {
    if (next === 'speaking') {
      speaking = true;
      root.dataset.state = 'speaking';
      return;
    }
    speaking = false;
    stopSpeech();
    root.dataset.state = next || 'idle';
    const e = STATE_TO_EMOTION[next] || 'idle';
    if (e !== emotion) {
      emotion = e;
      paint(emotion, 'closed');
    }
  }

  function setEmotion(next) {
    if (!EMOTIONS.includes(next) || next === emotion) return;
    emotion = next;
    if (!speaking) paint(emotion, 'closed');
  }

  function setError(code) {
    setEmotion(ERROR_TO_EMOTION[code] || 'think');
  }

  function setLevel(level) {
    const v = Math.max(0, Math.min(1, Number(level) || 0));
    glow.style.opacity = String(0.18 + 0.62 * v);
  }

  function destroy() {
    root.innerHTML = '';
  }

  MOUTHS.forEach((m) => {
    const img = new Image();
    img.src = frameUrl('idle', m);
  });
  layers[0].src = frameUrl(emotion, mouth);

  return { setState, setEmotion, setError, setLevel, setMouthFromRms, destroy };
}

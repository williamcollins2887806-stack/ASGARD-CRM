/**
 * ASGARD CRM — Мимир Live: аватар Олава (v3, lip-sync по амплитуде).
 *
 * Рот больше не крутит таймерную волну — открытие берётся из RMS
 * реального playback (AnalyserNode / setMouthFromRms). Кадры:
 * closed → tiny → small → mid → open → wide.
 */

(function () {
  'use strict';

  const BASE = '/game/art/mimir-live-v3';

  const EMOTIONS = ['idle', 'think', 'stern'];
  const MOUTHS = ['closed', 'tiny', 'small', 'mid', 'open', 'wide'];

  const STATE_TO_EMOTION = {
    // «Слушает» = спокойный idle (баннер убрали — эмоция сама говорит).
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

  /** Пороги RMS → кадр рта (подобраны под PCM16 playback). */
  function mouthFromRms(rms) {
    const v = Number(rms) || 0;
    if (v < 0.018) return 'closed';
    if (v < 0.035) return 'tiny';
    if (v < 0.06) return 'small';
    if (v < 0.1) return 'mid';
    if (v < 0.16) return 'open';
    return 'wide';
  }

  function frameUrl(emotion, mouth) {
    const e = EMOTIONS.includes(emotion) ? emotion : 'idle';
    const m = MOUTHS.includes(mouth) ? mouth : 'closed';
    // think/stern есть только closed — при речи всегда idle-кадры рта.
    if (e !== 'idle' && m !== 'closed') {
      return `${BASE}/olav-idle-${m}.webp`;
    }
    return `${BASE}/olav-${e}-${m}.webp`;
  }

  function createAvatar(root, opts = {}) {
    if (!root) throw new Error('createAvatar: нет корневого элемента');

    // Короткий кроссфейд: губы должны успевать за звуком.
    const CROSSFADE_MS = 70;

    const layers = [];
    for (let i = 0; i < 2; i++) {
      const img = document.createElement('img');
      img.className = 'mlv-olav-layer';
      img.alt = i === 0 ? 'Олав Мудрый' : '';
      img.decoding = 'async';
      img.draggable = false;
      img.style.opacity = i === 0 ? '1' : '0';
      root.appendChild(img);
      layers.push(img);
    }

    let emotion = 'idle';
    let mouth = 'closed';
    let front = 0;
    let speaking = false;
    let lastPaintAt = 0;
    let pendingMouth = null;
    let holdTimer = null;

    // Не дёргать кадр чаще ~20 fps и не прыгать closed↔tiny на шуме.
    const MIN_PAINT_MS = 45;
    let lastRmsMouth = 'closed';

    function paint(e, m, instant) {
      const nextUrl = frameUrl(e, m);
      const back = 1 - front;
      const backImg = layers[back];
      const frontImg = layers[front];

      if (backImg.getAttribute('src') !== nextUrl) {
        backImg.onerror = () => {
          // Нет tiny/open — откат на ближайший существующий кадр.
          if (m === 'tiny') backImg.src = frameUrl(e, 'small');
          else if (m === 'open') backImg.src = frameUrl(e, 'wide');
          else backImg.style.opacity = '0';
        };
        backImg.src = nextUrl;
      }
      const ms = instant ? 0 : CROSSFADE_MS;
      backImg.style.transition = `opacity ${ms}ms linear`;
      frontImg.style.transition = `opacity ${ms}ms linear`;
      backImg.style.opacity = '1';
      frontImg.style.opacity = '0';
      front = back;
      mouth = m;
      lastPaintAt = performance.now();
    }

    function applyMouth(next, force) {
      if (!MOUTHS.includes(next)) next = 'closed';
      // Гистерезис: tiny↔closed не хлопает на паузах.
      if (!force && next === 'closed' && lastRmsMouth === 'tiny') {
        // один тик закрытия — ок
      }
      if (next === mouth && !force) return;
      const now = performance.now();
      if (!force && now - lastPaintAt < MIN_PAINT_MS) {
        pendingMouth = next;
        return;
      }
      lastRmsMouth = next;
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
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      applyMouth(mouthFromRms(rms));
    }

    function setMouthLevel(level) {
      // 0..1 — запасной API, если нет Analyser.
      const v = Math.max(0, Math.min(1, Number(level) || 0));
      setMouthFromRms(v * 0.25);
    }

    function stopSpeech() {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      pendingMouth = null;
      applyMouth('closed', true);
    }

    function setEmotion(next) {
      const e = EMOTIONS.includes(next) ? next : 'idle';
      if (e === emotion) return;
      emotion = e;
      if (!speaking) paint(emotion, 'closed', true);
    }

    function setState(state) {
      if (state === 'speaking') {
        speaking = true;
        root.dataset.state = 'speaking';
        return;
      }
      speaking = false;
      stopSpeech();
      root.dataset.state = state || 'idle';
      setEmotion(STATE_TO_EMOTION[state] || 'idle');
    }

    function setStateQuiet(state) {
      speaking = false;
      stopSpeech();
      root.dataset.state = state || 'idle';
    }

    function setError(code) {
      setEmotion(ERROR_TO_EMOTION[code] || 'think');
    }

    function setLevel(level) {
      const v = Math.max(0, Math.min(1, Number(level) || 0));
      root.style.setProperty('--mlv-level', String(v));
    }

    function destroy() {
      if (holdTimer) clearTimeout(holdTimer);
      root.innerHTML = '';
    }

    // Прогрев всех кадров рта, чтобы первая реплика не мигала.
    MOUTHS.forEach((m) => {
      const img = new Image();
      img.src = frameUrl('idle', m);
    });
    layers[0].src = frameUrl(emotion, mouth);

    return {
      setState,
      setStateQuiet,
      setEmotion,
      setError,
      setLevel,
      setMouthFromRms,
      setMouthLevel,
      destroy,
      paint,
    };
  }

  window.AsgardMimirLiveAvatar = {
    createAvatar,
    frameUrl,
    mouthFromRms,
    AVATAR_EMOTIONS: EMOTIONS,
    AVATAR_MOUTHS: MOUTHS,
  };
})();

/**
 * ASGARD CRM — Мимир Live: экран голосового разговора с Олавом.
 *
 * Отдельный экран, не внутри чата. Разговор включается САМ: разрешение на
 * микрофон спрашивается при открытии, дальше речь идёт без кнопок. Кнопка
 * внизу — только «замолчать» (mute), а не «начать говорить».
 *
 * Тема: экран живёт на токенах ASGARD, поэтому светлая и тёмная работают
 * без отдельной ветки стилей. Фон под персонажем даётся токенами, а не
 * фиксированным градиентом ­— иначе в светлой теме он остаётся чёрным.
 *
 * Зависимости: window.AsgardAuth (токен), window.AsgardMimirLiveAvatar.
 */

(function () {
  'use strict';

  const API = '/api/mimir-live';
  const SAMPLE_RATE = 24000;
  const CHUNK_MS = 100;

  const S = {
    open: false,
    ws: null,
    ctx: null,
    micCtx: null,
    media: null,
    workletNode: null,
    source: null,
    playQueue: [],
    playing: false,
    playCtx: null,
    silentGain: null,
    state: 'idle',
    usage: { seconds: 0, cost_rub: 0, limit_rub: 0 },
    transcripts: [],
    userDraft: '',
    olavDraft: '',
    olavPending: '',
    previews: [],
    avatar: null,
    startedAt: 0,
    config: null,
    error: null,
    fatalError: false,
    reconnectAttempt: 0,
    reconnectTimer: null,
    micReady: false,
    userMuted: false,
  };

  function token() {
    try {
      if (window.AsgardAuth && typeof window.AsgardAuth.getToken === 'function') {
        return window.AsgardAuth.getToken() || '';
      }
    } catch (_) {}
    return localStorage.getItem('asgard_token') || localStorage.getItem('token') || '';
  }

  function authHeaders(extra) {
    return Object.assign({ Authorization: 'Bearer ' + token() }, extra || {});
  }

  // ── Стили ──────────────────────────────────────────────────────────────────
  function injectCss() {
    if (document.getElementById('mlv-css')) return;
    const css = `
/* ── Экран разговора ─────────────────────────────────────────────────────
   Все цвета — токены темы. Ни одного хардкода: в светлой теме экран должен
   быть светлым, в тёмной — тёмным, без отдельной ветки. */
.mlv-overlay{
  position:fixed;inset:0;z-index:20150;display:flex;flex-direction:column;
  background:var(--bg1);
  opacity:0;pointer-events:none;transition:opacity .3s ease;
}
.mlv-overlay.in{opacity:1;pointer-events:auto}

/* Тёплое свечение за персонажем: два слоя, чтобы дать глубину, а не плоский фон. */
.mlv-overlay::before{
  content:'';position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(58% 46% at 50% 34%, var(--mlv-halo) 0%, transparent 68%),
    radial-gradient(90% 60% at 50% 112%, var(--mlv-halo-2) 0%, transparent 70%);
}
html[data-theme="light"] .mlv-overlay{
  --mlv-halo:rgba(184,132,26,0.16);
  --mlv-halo-2:rgba(30,77,140,0.07);
}
:root .mlv-overlay, html[data-theme="dark"] .mlv-overlay{
  --mlv-halo:rgba(200,168,75,0.13);
  --mlv-halo-2:rgba(31,77,140,0.20);
}

/* Шапка: тонкая, без рамки-кирпича, с воздухом. */
.mlv-head{
  position:relative;display:flex;align-items:center;gap:14px;
  padding:18px 24px 14px;
}
.mlv-head::after{
  content:'';position:absolute;left:24px;right:24px;bottom:0;height:1px;
  background:linear-gradient(90deg, transparent, var(--border-norse) 18%, var(--border-norse) 82%, transparent);
}
.mlv-brand{display:flex;flex-direction:column;gap:2px;min-width:0}
.mlv-title{
  font-size:15px;font-weight:650;letter-spacing:.01em;color:var(--text-primary);
  display:flex;align-items:center;gap:8px;
}
.mlv-title-dot{
  width:6px;height:6px;border-radius:50%;background:var(--gold);
  box-shadow:0 0 0 3px color-mix(in oklab, var(--gold) 22%, transparent);
  /* Без pulse: жёлтое моргание мешало (07.12.2026 ночь). */
}
.mlv-sub{font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--text-tertiary)}
.mlv-head-right{margin-left:auto;display:flex;align-items:center;gap:10px}

/* Пилюли метрик: таймер и стоимость — как индикаторы прибора, не как текст. */
.mlv-metric{
  display:flex;align-items:center;gap:7px;
  padding:7px 12px;border-radius:11px;
  background:var(--bg2);
  border:1px solid var(--border-norse);
  font-size:12.5px;font-variant-numeric:tabular-nums;
  color:var(--text-secondary);
  box-shadow:0 1px 2px rgba(0,0,0,.04);
}
.mlv-metric svg{opacity:.55}
.mlv-metric.gold{color:var(--gold);border-color:var(--gold-border)}
.mlv-metric.gold svg{opacity:.8}

.mlv-icon-btn{
  width:36px;height:36px;display:grid;place-items:center;border-radius:11px;
  border:1px solid var(--border-norse);background:var(--bg2);
  color:var(--text-secondary);cursor:pointer;
  transition:border-color .16s ease, color .16s ease, background .16s ease;
}
.mlv-icon-btn:hover{color:var(--text-primary);border-color:var(--gold-border)}
.mlv-icon-btn:focus-visible{outline:2px solid var(--gold);outline-offset:2px}

/* Сцена */
.mlv-stage{
  position:relative;flex:1;display:flex;flex-direction:column;
  align-items:center;justify-content:center;min-height:0;padding:0 20px;
}

/* Персонаж: мягкая тень-подставка, чтобы фигура «стояла», а не висела. */
.mlv-figure{position:relative;display:flex;flex-direction:column;align-items:center}
.mlv-avatar{
  position:relative;width:min(400px,56vh);aspect-ratio:3/4;
  filter:drop-shadow(0 24px 46px var(--mlv-shadow));
  /* Дыхание: масштаб 1.00 → 1.012 за 4.2 с. Медленнее — не читается,
     быстрее — начинает раздражать. Покачивание отдельной анимацией,
     чтобы не спорило с артикуляцией рта (та работает внутри). */
  animation:mlv-breathe 4.2s ease-in-out infinite, mlv-sway 7.5s ease-in-out infinite;
  transform-origin:50% 88%;
  will-change:transform;
}
@keyframes mlv-breathe{
  0%,100%{transform:scale(1) rotate(0deg)}
  50%{transform:scale(1.012)}
}
/* Покачивание корпуса: амплитуда крошечная (0.35°), иначе выглядит пьяным. */
@keyframes mlv-sway{
  0%,100%{rotate:0deg}
  30%{rotate:0.35deg}
  70%{rotate:-0.3deg}
}
html[data-theme="light"] .mlv-avatar{--mlv-shadow:rgba(26,29,32,.16)}
:root .mlv-avatar, html[data-theme="dark"] .mlv-avatar{--mlv-shadow:rgba(0,0,0,.55)}

.mlv-olav-layer{
  position:absolute;inset:0;width:100%;height:100%;object-fit:contain;
  will-change:opacity;
}
.mlv-olav-glow{display:none}

/* Подиум: тонкая золотая дуга под фигурой. */
.mlv-plinth{
  position:relative;width:min(280px,42vh);height:16px;margin-top:-6px;
  border-radius:50%;
  background:radial-gradient(ellipse at center, color-mix(in oklab, var(--gold) 26%, transparent) 0%, transparent 72%);
  filter:blur(3px);
}

/* Баннер «слушаю/говорю» убран — состояние видно по эмоции аватара. */
.mlv-state{display:none !important;}

/* Субтитры: только текущая реплика, крупно и спокойно. */
.mlv-subtitles{width:min(760px,94vw);margin:18px auto 0;text-align:center;min-height:70px}
.mlv-sub-user{
  font-size:12.5px;color:var(--text-tertiary);margin-bottom:8px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.mlv-sub-olav{
  font-size:16.5px;line-height:1.5;color:var(--text-primary);
  max-width:66ch;margin:0 auto;
}

/* Подвал */
.mlv-foot{padding:16px 24px 26px;display:flex;flex-direction:column;align-items:center;gap:12px}
.mlv-actions{display:flex;align-items:center;gap:16px}

/* Кнопка mute: спокойная, не кричит. Без неё разговор идёт сам. */
.mlv-mic{
  width:58px;height:58px;border-radius:50%;border:1px solid var(--border-norse);
  background:var(--bg2);color:var(--text-secondary);cursor:pointer;
  display:grid;place-items:center;
  transition:transform .14s ease, border-color .16s ease, color .16s ease, background .16s ease;
}
.mlv-mic:hover{border-color:var(--gold-border);color:var(--text-primary)}
.mlv-mic:active{transform:scale(.95)}
.mlv-mic.muted{background:var(--danger,#C0392B);border-color:transparent;color:#fff}
.mlv-hint{
  font-size:11.5px;color:var(--text-tertiary);text-align:center;
  max-width:520px;line-height:1.55;
}
.mlv-consent{
  font-size:10.5px;color:var(--text-tertiary);text-align:center;
  max-width:600px;line-height:1.5;opacity:.78;
}

/* Предпросмотр: карточка с тенью, а не приклеенная панель. */
.mlv-preview{
  position:absolute;right:24px;top:78px;bottom:118px;width:min(460px,40vw);
  display:flex;flex-direction:column;border-radius:16px;overflow:hidden;
  background:var(--bg2);border:1px solid var(--border-norse);
  box-shadow:0 24px 70px rgba(0,0,0,.28);
  transform:translateX(26px);opacity:0;pointer-events:none;
  transition:transform .26s cubic-bezier(.2,.8,.2,1), opacity .26s ease;
}
.mlv-preview.in{transform:none;opacity:1;pointer-events:auto}
.mlv-preview-head{
  display:flex;align-items:center;gap:10px;padding:12px 14px;
  border-bottom:1px solid var(--border-norse);
}
.mlv-preview-title{
  font-size:13px;font-weight:600;color:var(--text-primary);flex:1;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.mlv-preview-body{flex:1;overflow:auto;padding:12px 14px}

.mlv-tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.mlv-tbl th,.mlv-tbl td{padding:8px 10px;text-align:left;border-bottom:1px solid var(--border-norse)}
.mlv-tbl th{
  font-size:11px;letter-spacing:.04em;text-transform:uppercase;
  color:var(--text-tertiary);font-weight:600;
  position:sticky;top:0;background:var(--bg2);
}
.mlv-tbl td{color:var(--text-primary)}
.mlv-tbl tr:last-child td{border-bottom:none}

.mlv-file{
  display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;
  height:100%;color:var(--text-secondary);font-size:13px;
}
.mlv-file a{color:var(--gold)}

.mlv-error{
  padding:10px 16px;border-radius:11px;font-size:12.5px;
  background:color-mix(in oklab, var(--danger,#C0392B) 14%, transparent);
  border:1px solid color-mix(in oklab, var(--danger,#C0392B) 32%, transparent);
  color:var(--text-primary);max-width:min(720px,92vw);text-align:center;
}

/* Настройки звука: тихая строка, не блок. */
.mlv-audio-note{display:flex;align-items:center;gap:7px;font-size:11.5px;color:var(--text-tertiary)}

@media (max-width:900px){
  .mlv-head{padding:14px 16px 12px;gap:10px}
  .mlv-head::after{left:16px;right:16px}
  .mlv-metric{padding:6px 10px;font-size:12px}
  .mlv-avatar{width:min(300px,64vw)}
  .mlv-sub-olav{font-size:15px;line-height:1.45}
  .mlv-preview{
    position:fixed;left:0;right:0;top:auto;bottom:0;width:100%;
    max-height:64vh;border-radius:18px 18px 0 0;
    transform:translateY(100%);
  }
  .mlv-preview.in{transform:none}
  .mlv-foot{padding:12px 16px 22px}
}
`;
    const el = document.createElement('style');
    el.id = 'mlv-css';
    el.textContent = css;
    document.head.appendChild(el);
  }

  // ── Воспроизведение ────────────────────────────────────────────────────────
  function ensurePlayCtx() {
    if (!S.playCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      S.playCtx = new Ctx({ sampleRate: SAMPLE_RATE });
    }
    return S.playCtx;
  }

  /** Цепочка: BufferSource → Analyser → destination. Analyser кормит рот. */
  function ensurePlayGraph() {
    const ctx = ensurePlayCtx();
    if (!S.playAnalyser) {
      S.playAnalyser = ctx.createAnalyser();
      S.playAnalyser.fftSize = 512;
      S.playAnalyser.smoothingTimeConstant = 0.28;
      S.playAnalyser.connect(ctx.destination);
      S.playTd = new Uint8Array(S.playAnalyser.fftSize);
    }
    return S.playAnalyser;
  }

  let lipRaf = 0;
  function stopLipSync() {
    if (lipRaf) { cancelAnimationFrame(lipRaf); lipRaf = 0; }
  }
  function startLipSync() {
    if (lipRaf) return;
    const tick = () => {
      lipRaf = requestAnimationFrame(tick);
      if (!S.playAnalyser || !S.avatar || !S.avatar.setMouthFromRms) return;
      if (!(activeSources > 0 || S.playQueue.length)) return;
      S.playAnalyser.getByteTimeDomainData(S.playTd);
      let sum = 0;
      const data = S.playTd;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      S.avatar.setMouthFromRms(rms);
    };
    lipRaf = requestAnimationFrame(tick);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /**
   * RMS чанка PCM16 — только для UI рта/лампочки.
   * В плеер чанки НЕ режем: порог 0.012 выкидывал паузы и мягкие окончания
   * и речь шла обрывками (замечание 07.12.2026 ночь).
   */
  function chunkRms(bytes) {
    const samples = Math.floor(bytes.length / 2);
    if (samples < 8) return 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let sum = 0;
    let n = 0;
    const step = Math.max(1, Math.floor(samples / 256));
    for (let i = 0; i < samples; i += step) {
      const s = view.getInt16(i * 2, true) / 32768;
      sum += s * s;
      n++;
    }
    return Math.sqrt(sum / Math.max(1, n));
  }

  /** Рот — только от реального playback. После речи — эмоция «слушает». */
  function setLocalSpeaking(on) {
    if (on) {
      if (S.state === 'speaking') return;
      S.state = 'speaking';
      renderState();
      if (S.avatar) S.avatar.setState('speaking');
      return;
    }
    if (S.state !== 'speaking') return;
    S.state = 'listening';
    renderState();
    if (S.avatar) S.avatar.setState('listening');
  }

  /**
   * PCM-плеер: таймлайн ТОЛЬКО вперёд, чанк встык к предыдущему.
   *
   * История дефектов (08.12.2026):
   *   1. откат nextPlayTime назад при «далёком хвосте» накладывал новые
   *      чанки на уже запланированные → «каша» и бессвязный текст;
   *   2. склейка через таймер 35 мс добавляла задержку на каждую фразу —
   *      «говорит с запозданием»;
   *   3. залипший S.playing глушил микрофон → «перестаёт отвечать».
   * Теперь: никаких откатов, никакой таймерной склейки, watchdog на флаг.
   */
  const PREBUFFER_FIRST = 0.15; // старт фразы: короткий запас, не раздувать задержку
  const PREBUFFER_GAP = 0.08;   // продолжение после фактического разрыва
  // Потолок опережения: если очередь ушла вперёд больше чем на 1.2 с,
  // это сетевой бурст — не растягиваем задержку дальше.
  const MAX_LEAD = 1.2;
  let nextPlayTime = 0;
  let activeSources = 0;
  let mouthArmTimer = null;
  let speakHoldTimer = null;
  let lastAudioScheduledAt = 0;
  const liveSources = new Set();
  // Поколение ответа: barge-in/new turn увеличивает epoch, и звук/текст
  // старого поколения больше не принимается (иначе после перебивания
  // прилетает хвост старого ответа — «фраза вернулась»).
  let audioEpoch = 0;
  // Нечётный байт PCM между дельтами: без него поток сдвигается на байт.
  let pcmCarry = null;

  /** Звук реально идёт прямо сейчас (а не «когда-то играли»). */
  function isPlaybackActive() {
    const ctx = S.playCtx;
    if (!ctx || activeSources <= 0) return false;
    return ctx.currentTime < nextPlayTime - 0.02;
  }

  function armMouthAt(startAt, ctx) {
    const delayMs = Math.max(0, Math.round((startAt - ctx.currentTime) * 1000));
    if (mouthArmTimer) return;
    mouthArmTimer = setTimeout(() => {
      mouthArmTimer = null;
      if (isPlaybackActive() || S.playQueue.length) setLocalSpeaking(true);
    }, delayMs);
  }

  function onSourceEnded(src) {
    if (src) liveSources.delete(src);
    activeSources = Math.max(0, activeSources - 1);
    S.playing = activeSources > 0 || S.playQueue.length > 0;
    if (S.playing) return;
    if (speakHoldTimer) clearTimeout(speakHoldTimer);
    speakHoldTimer = setTimeout(() => {
      speakHoldTimer = null;
      if (activeSources === 0 && !S.playQueue.length) {
        nextPlayTime = 0;
        stopLipSync();
        setLocalSpeaking(false);
      }
    }, 180);
  }

  function schedulePcm(bytes) {
    const samples = Math.floor(bytes.length / 2);
    if (!samples) return;
    const ctx = ensurePlayCtx();
    const dest = ensurePlayGraph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});

    const now = ctx.currentTime;
    // Только вперёд. Если опоздали — добавляем запас после now,
    // но НЕ двигаем таймлайн назад, иначе новый чанк ляжет на старый.
    // PCM не режем: догон через вырезание тишины ломал слоги (08.12.2026).
    let startAt = nextPlayTime;
    if (!startAt || startAt < now) {
      startAt = now + (S.playing ? PREBUFFER_GAP : PREBUFFER_FIRST);
    }
    // Сетевой бурст: не копим секунды впереди. Пропускаем «лишнюю»
    // перегрузку только по времени, звук не режем.
    if (startAt - now > MAX_LEAD) startAt = now + MAX_LEAD;

    const nSamples = samples;
    const buf = ctx.createBuffer(1, nSamples, SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < nSamples; i++) ch[i] = view.getInt16(i * 2, true) / 32768;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(dest);

    nextPlayTime = startAt + buf.duration;
    activeSources += 1;
    S.playing = true;
    lastAudioScheduledAt = Date.now();
    liveSources.add(src);
    startLipSync();
    if (chunkRms(bytes) >= 0.008) armMouthAt(startAt, ctx);
    src.onended = () => onSourceEnded(src);
    try { src.start(startAt); } catch (_) { onSourceEnded(src); }
  }

  function scheduleQueued() {
    while (S.playQueue.length) schedulePcm(S.playQueue.shift());
  }

  function enqueueAudio(b64, epoch) {
    if (!b64) return;
    if (typeof epoch === 'number' && epoch < audioEpoch) return; // хвост старого ответа
    let bytes = b64ToBytes(b64);
    // Нечётная длина: держим байт до следующего чанка, иначе поток сдвигается.
    if (pcmCarry) {
      const merged = new Uint8Array(bytes.length + 1);
      merged[0] = pcmCarry;
      merged.set(bytes, 1);
      bytes = merged;
      pcmCarry = null;
    }
    if (bytes.length % 2) {
      pcmCarry = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (!bytes.length) return;
    S.playQueue.push(bytes);
    scheduleQueued();
  }

  /**
   * Перебивание (barge-in) — ЛОКАЛЬНОЕ, потому что шлюз PlusVibe не умеет
   * его иначе:
   *   • turn_detection отклоняется (`realtime_param_unsupported`, проверено
   *     перебором 08.12.2026, tools/live-vad-probe.js);
   *   • speech_started не приходит (tools/live-duplex-probe.js);
   *   • в audio.delta нет item_id, поэтому conversation.item.truncate
   *     отправить нельзя (tools/live-item-probe.js).
   * Что делаем: человек заговорил → мгновенно гасим звук Олава и слушаем.
   * Реплика при этом доходит до модели: кадры микрофона идут всегда
   * (full duplex), и она отвечает уже на новые слова.
   */
  function handleBargeIn() {
    // Новое поколение: всё, что ещё летит от старого ответа, игнорируется.
    audioEpoch += 1;
    flushAudio();
    S.state = 'listening';
    renderState();
    if (S.avatar) S.avatar.setState('listening');
    // Просим сервер замолчать и не озвучивать старый ответ.
    try {
      if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ type: 'barge_in' }));
    } catch (_) {}
  }

  /**
   * Watchdog: флаг «играю» обязан соответствовать реальности.
   *
   * Опираемся на ЧАСЫ, а не на счётчик activeSources. Если браузер не вызвал
   * onended (вкладка спала, источник прерван), счётчик остаётся положительным
   * навсегда, микрофон не открывается и кажется, что Олав оглох — ровно тот
   * дефект «перестаёт отвечать», на который жаловался заказчик 08.12.2026.
   *
   * Порог 1.2 с: между дельтами шлюза (~90 мс) тишины быть не должно,
   * поэтому речь не рвётся, а зависший флаг снимается.
   */
  function watchPlaybackState() {
    if (!S.open) return;
    const ctx = S.playCtx;
    const now = ctx ? ctx.currentTime : 0;
    // Реальный конец речи — когда часы прошли nextPlayTime. Только тогда
    // допустимо снимать флаг; иначе гасили звук, который ещё играл.
    const speechDone = !nextPlayTime || now > nextPlayTime + 0.05;
    const silentFor = nextPlayTime && now ? now - nextPlayTime : 0;
    const noAudio = Date.now() - lastAudioScheduledAt;

    if (S.playing && !S.playQueue.length && speechDone && (silentFor > 0.6 || noAudio > 1200)) {
      // ВАЖНО: останавливаем источники, а не только чистим множество —
      // раньше «призрачный» звук продолжал играть и накладывался на ответ.
      for (const src of liveSources) {
        try { src.stop(); } catch (_) {}
      }
      S.playing = false;
      nextPlayTime = 0;
      activeSources = 0;
      liveSources.clear();
      stopLipSync();
      setLocalSpeaking(false);
      return;
    }
    // Обратное: звук идёт, а флага нет — вернём, чтобы не резать себя же.
    if (!S.playing && S.playCtx && isPlaybackActive()) S.playing = true;
  }

  function flushAudio() {
    S.playQueue.length = 0;
    for (const src of liveSources) {
      try { src.stop(); } catch (_) {}
    }
    liveSources.clear();
    S.playing = false;
    nextPlayTime = 0;
    activeSources = 0;
    lastAudioScheduledAt = 0;
    stopLipSync();
    if (mouthArmTimer) { clearTimeout(mouthArmTimer); mouthArmTimer = null; }
    if (speakHoldTimer) { clearTimeout(speakHoldTimer); speakHoldTimer = null; }
    setLocalSpeaking(false);
  }

  // ── Микрофон ───────────────────────────────────────────────────────────────
  async function startMic() {
    // Отдельный AudioContext для захвата: если мик и плеер на одном ctx,
    // на части устройств появляется посторонний шум и «заикание».
    const Ctx = window.AudioContext || window.webkitAudioContext;
    // Нативный sampleRate: forced 24 kHz + MediaStream на части Chrome
    // даёт тишину/кривой ресемпл. Даунсемпл до 24 kHz — явно ниже.
    if (!S.micCtx) S.micCtx = new Ctx();
    const ctx = S.micCtx;
    const playCtx = ensurePlayCtx();
    // AudioContext создаётся до жеста пользователя, поэтому браузер держит его
    // в suspended. Разговор начинается сам, но звук требует resume — делаем
    // его и по клику, и при первом событии.
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }
    if (playCtx.state === 'suspended') { try { await playCtx.resume(); } catch (_) {} }

    const force = {
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    };
    try {
      S.media = await navigator.mediaDevices.getUserMedia(force);
    } catch (e) {
      S.micReady = false;
      renderMicNote('Микрофон недоступен: ' + (e && e.name === 'NotAllowedError' ? 'разрешение отклонено' : (e.message || e.name)));
      return;
    }

    S.micReady = true;
    renderMicNote('');
    S.ctx = ctx;
    S.source = ctx.createMediaStreamSource(S.media);

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    S.source.connect(analyser);
    const levels = new Uint8Array(analyser.frequencyBinCount);
    let loudTicks = 0;
    const levelTimer = setInterval(() => {
      if (!S.open) { clearInterval(levelTimer); if (S.levelTimer === levelTimer) S.levelTimer = null; return; }
      analyser.getByteTimeDomainData(levels);
      let sum = 0;
      for (let i = 0; i < levels.length; i++) {
        const v = (levels[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / levels.length);
      if (S.avatar) S.avatar.setLevel(Math.min(1, rms * 4));

      // Перебивание: человек говорит поверх Олава. Реакция 4 тика по 80 мс
      // (~320 мс) при пороге 0.09: раньше 8 тиков давали 640 мс, и Олав
      // продолжал говорить уже поверх человека.
      if (S.playing && !S.userMuted && rms > 0.09) {
        loudTicks += 1;
        if (loudTicks >= 4) {
          loudTicks = 0;
          handleBargeIn();
        }
      } else {
        loudTicks = 0;
      }
    }, 80);
    S.levelTimer = levelTimer;

    const node = ctx.createScriptProcessor(4096, 1, 1);
    let acc = [];
    const target = Math.round((SAMPLE_RATE * CHUNK_MS) / 1000);
    // Фаза ресемплера между блоками: без неё на каждом блоке теряется
    // дробная часть шага, тон «дрожит» и на стыках слышны щелчки.
    let resamplePhase = 0;
    node.onaudioprocess = (e) => {
      if (!S.ws || S.ws.readyState !== 1) return;
      // FULL DUPLEX: микрофон идёт ВСЕГДА, даже когда Олав говорит.
      // GPT-Live умеет слушать и говорить одновременно, а прежний запрет
      // `if (S.playing) return` превращал его в рацию: перебить нельзя,
      // и ответ ждал полной тишины (08.12.2026).
      // Блокируем только явный mute пользователя.
      if (S.userMuted) return;
      const input = e.inputBuffer.getChannelData(0);
      const ratio = ctx.sampleRate / SAMPLE_RATE;
      // Линейная интерполяция с переносом фазы: целые шаги без интерполяции
      // давали алиасинг и «неровный» голос на входе.
      let pos = resamplePhase;
      while (pos < input.length - 1) {
        const i0 = Math.floor(pos);
        const frac = pos - i0;
        const a = input[i0] || 0;
        const b = input[i0 + 1] || a;
        acc.push(a + (b - a) * frac);
        pos += ratio;
      }
      resamplePhase = pos - input.length;
      while (acc.length >= target) {
        const slice = acc.slice(0, target);
        acc = acc.slice(target);
        const pcm = new Int16Array(slice.length);
        for (let i = 0; i < slice.length; i++) {
          const s = Math.max(-1, Math.min(1, slice[i]));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        try { S.ws.send(JSON.stringify({ type: 'audio.append', delta: btoa(bin) })); } catch (_) {}
      }
    };
    S.source.connect(node);
    // ВАЖНО: НЕ подключаем node к ctx.destination — это создаёт акустическую
    // петлю «микрофон → колонки» и слышится как эхо, треск и посторонний звук
    // (замечание 07.12.2026). Processor'у звук на выход не нужен: он только
    // читает буфер и отправляет чанки на сервер.
    // Чтобы браузер не останавливал обработку «висящего» узла, подключаем его
    // к нулевому гейну: граф живой, звука в динамиках нет.
    if (!S.silentGain) {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(ctx.destination);
      S.silentGain = g;
    }
    node.connect(S.silentGain);
    S.workletNode = node;
  }

  function stopMic() {
    try { if (S.workletNode) S.workletNode.disconnect(); } catch (_) {}
    try { if (S.source) S.source.disconnect(); } catch (_) {}
    try { if (S.media) S.media.getTracks().forEach((t) => t.stop()); } catch (_) {}
    // Таймер уровня не очищался: после переподключений копились интервалы,
    // которые тикали над отключённым анализатором.
    if (S.levelTimer) { clearInterval(S.levelTimer); S.levelTimer = null; }
    S.media = null;
    S.source = null;
    S.workletNode = null;
    S.micReady = false;
  }

  // ── Отрисовка ──────────────────────────────────────────────────────────────
  const STATE_LABEL = {
    listening: 'Слушаю вас',
    thinking: 'Смотрю данные',
    speaking: 'Отвечаю',
    idle: 'Готов',
  };

  function renderState() {
    const el = document.querySelector('[data-mlv-state]');
    if (!el) return;
    el.dataset.state = S.state;
    const txt = el.querySelector('[data-mlv-state-text]');
    if (txt) txt.textContent = STATE_LABEL[S.state] || S.state;
  }

  function renderUsage() {
    // Показатели времени и суммы УБРАНЫ с экрана (просьба 07.12.2026):
    // директору не нужен счётчик перед глазами во время разговора.
    // Расход по-прежнему считается и пишется в mimir_live_sessions —
    // его видно в админке, но не в самом разговоре.
  }

  function renderTranscripts() {
    const userEl = document.querySelector('[data-mlv-sub-user]');
    const olavEl = document.querySelector('[data-mlv-sub-olav]');
    if (!userEl || !olavEl) return;
    // Full duplex: у пользователя и Олава РАЗНЫЕ буферы. Раньше оба жили в
    // одном массиве, и при чередовании реплик текст терялся.
    userEl.textContent = S.userDraft ? 'Вы: ' + S.userDraft : '';
    olavEl.textContent = S.olavDraft || '';
  }

  function appendTranscript(who, text) {
    if (!text) return;
    if (who === 'user') {
      S.userDraft = (S.userDraft ? S.userDraft + ' ' : '') + text;
      if (S.userDraft.length > 600) S.userDraft = S.userDraft.slice(-600);
    } else {
      S.olavDraft = (S.olavDraft || '') + text;
      if (S.olavDraft.length > 1200) S.olavDraft = S.olavDraft.slice(-1200);
      // Субтитр Олава показываем только когда звук реально идёт: текст не
      // должен опережать голос (замечание 15.12.2026).
      if (!S.playing) return renderTranscripts();
      S.olavPending = (S.olavPending || '') + text;
    }
    renderTranscripts();
  }

  /** Вытолкнуть в субтитр ту часть, что уже звучит (по таймлайну плеера). */
  function pumpOlavSubtitle() {
    if (!S.olavPending) return;
    S.olavDraft = (S.olavDraft || '') + S.olavPending;
    S.olavPending = '';
    if (S.olavDraft.length > 1200) S.olavDraft = S.olavDraft.slice(-1200);
    renderTranscripts();
  }
  function pushFinalTranscript(who, text) {
    if (who === 'user') {
      S.userDraft = String(text || '');
    } else {
      // Финал: сливаем отложенное и оставляем последний произнесённый текст.
      S.olavDraft = String(text || S.olavDraft || '');
      S.olavPending = '';
    }
    renderTranscripts();
  }

  function resetTranscripts() {
    S.transcripts.length = 0;
    S.userDraft = '';
    S.olavDraft = '';
    S.olavPending = '';
    renderTranscripts();
  }

  function renderPreview() {
    const panel = document.querySelector('[data-mlv-preview]');
    const title = document.querySelector('[data-mlv-preview-title]');
    const body = document.querySelector('[data-mlv-preview-body]');
    if (!panel || !body) return;
    const block = S.previews[S.previews.length - 1];
    if (!block) { panel.classList.remove('in'); return; }

    if (title) title.textContent = block.title || block.name || 'Просмотр';
    body.innerHTML = '';

    const payload = block.block || block;
    if (payload && payload.type === 'table' && Array.isArray(payload.rows)) {
      const table = document.createElement('table');
      table.className = 'mlv-tbl';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      (payload.columns || []).forEach((c) => {
        const th = document.createElement('th');
        th.textContent = typeof c === 'string' ? c : (c.label || c.key || '');
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      payload.rows.slice(0, 200).forEach((row) => {
        const tr = document.createElement('tr');
        const cells = Array.isArray(row) ? row : (payload.columns || []).map((c) => row[typeof c === 'string' ? c : c.key]);
        cells.forEach((v) => {
          const td = document.createElement('td');
          td.textContent = v == null ? '' : String(v);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      body.appendChild(table);
    } else if (payload && (payload.url || block.url)) {
      const wrap = document.createElement('div');
      wrap.className = 'mlv-file';
      const a = document.createElement('a');
      a.href = payload.url || block.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = payload.name || block.title || 'Открыть файл';
      wrap.appendChild(a);
      body.appendChild(wrap);
    } else {
      const pre = document.createElement('pre');
      pre.style.whiteSpace = 'pre-wrap';
      pre.style.fontSize = '12px';
      pre.textContent = JSON.stringify(payload, null, 2).slice(0, 4000);
      body.appendChild(pre);
    }
    panel.classList.add('in');
  }

  function renderError(msg) {
    const el = document.querySelector('[data-mlv-error]');
    if (!el) return;
    if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
    el.style.display = 'block';
    el.textContent = msg;
  }

  /**
   * Эмоция по смыслу ответа.
   *
   * Верификатор справедливо указал: `setEmotion` из экрана не вызывался ни
   * разу, поэтому `speak_sure`, `explain`, `pleased`, `stern`, `puzzled`
   * были недостижимы — висели три состояния из восьми.
   *
   * Смысл определяем по тексту ответа: цифры и суммы — уверенно, длинный
   * ответ — объяснение, отказ или «нет прав» — строго, вопрос — озадаченно.
   * Это дешевле, чем просить модель отдавать эмоцию полем, и не ломает
   * протокол шлюза (лишние поля он отклоняет).
   */
  /**
   * Эмоция по смыслу ответа — ТЕПЕРЬ ИЗ ТРЁХ.
   *
   * Раньше возвращались восемь разных значений (speak_sure, explain,
   * pleased, puzzled...), но на экране они жили один тик: сервер присылает
   * idle сразу после реплики. Заказчик справедливо попросил меньше эмоций
   * и плавности — теперь есть только три состояния, и они реально видны.
   *
   *   stern  — отказ, нет прав, ошибка;
   *   think  — нужен уточняющий вопрос или данных нет;
   *   idle   — всё остальное (и говорит, и слушает).
   */
  function emotionForText(text, kind) {
    const t = String(text || '').toLowerCase();
    if (!t) return null;
    if (kind === 'error' || /нет прав|недоступн|нельзя|отказ|запрещ|не сыскал|ошибк/i.test(t)) return 'stern';
    if (/\?$/.test(t.trim()) || /уточните|повторите|не расслышал|не понял|назовите/i.test(t)) return 'think';
    return 'idle';
  }

  function renderMicNote(msg) {
    const el = document.querySelector('[data-mlv-audio-note]');
    if (!el) return;
    el.textContent = msg || '';
    el.style.display = msg ? 'flex' : 'none';
  }

  // ── Сокет ──────────────────────────────────────────────────────────────────
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}${API}/session?token=${encodeURIComponent(token())}`;
    const ws = new WebSocket(url);
    S.ws = ws;

    ws.onopen = async () => {
      renderError('');
      S.startedAt = Date.now();
      // Разговор начинается сам: микрофон поднимаем сразу после соединения.
      try { await startMic(); } catch (e) {
        renderError('Не удалось начать разговор: ' + (e.message || ''));
      }
    };

    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (_) { return; }
      switch (msg.type) {
        case 'ready': S.state = 'idle'; renderState(); break;
        case 'state': {
          const next = msg.state || 'idle';
          // speaking UI ведёт локальный плеер (см. setLocalSpeaking). Серверный
          // speaking игнорируем — иначе губы опережают звук и залипают на тишине.
          if (next === 'speaking') break;
          // Пока ещё играем ответ — не гасим рот серверным idle/listening.
          if (S.playing && (next === 'idle' || next === 'listening')) break;
          S.state = next;
          renderState();
          if (S.avatar) {
            if (next === 'idle') S.avatar.setStateQuiet && S.avatar.setStateQuiet('idle');
            else S.avatar.setState(next);
          }
          break;
        }
        case 'transcript':
          if (msg.final) {
            pushFinalTranscript(msg.who, msg.text || '');
            // Эмоция по смыслу произнесённой реплики: раньше setEmotion не
            // вызывался вовсе, и 5 из 8 эмоций были недостижимы.
            if (msg.who === 'olav' && S.avatar) {
              const emo = emotionForText(msg.text, 'ok');
              if (emo) S.avatar.setEmotion(emo);
            }
          } else {
            appendTranscript(msg.who, msg.text);
          }
          break;
        case 'audio': {
          enqueueAudio(msg.delta, msg.epoch);
          break;
        }
        case 'preview': S.previews.push(msg.block); renderPreview(); break;
        case 'usage': S.usage = msg; renderUsage(); break;
        case 'muted':
          S.gatewayMuted = !!msg.muted;
          break;
        case 'error':
          renderError(msg.message || msg.code);
          if (S.avatar) S.avatar.setError(msg.code);
          // Фатальные коды: переподключаться бессмысленно, иначе 5 попыток
          // подряд упираются в ту же ошибку.
          // D-580 (WP3-H): terminal:true от сервера и терминальные коды шлюза
          // (insufficient_funds/invalid_api_key/model_not_allowed/payment_required
          // и HTTP 401/402/403) — БЕЗ автопереподключения.
          if (msg.terminal === true
              || ['limit', 'disabled', 'no_key', 'unauthorized', 'forbidden', 'time_limit',
                'insufficient_funds', 'invalid_api_key', 'model_not_allowed', 'payment_required',
                'payment_required_error', 'auth', 'quota_exceeded', 'billing_hard_limit_reached'].includes(msg.code)) {
            S.fatalError = true;
          }
          break;
        case 'closed':
          closeLive(msg.reason === 'upstream_closed' ? 'Связь с голосовым шлюзом закрыта' : '');
          break;
        default: break;
      }
    };

    ws.onerror = () => renderError('Сбой связи с сервером');
    ws.onclose = () => {
      stopMic();
      // Обрыв: гасим звук и очередь, иначе старый ответ играет поверх нового
      // приветствия после переподключения.
      audioEpoch += 1;
      flushAudio();
      if (speakHoldTimer) { clearTimeout(speakHoldTimer); speakHoldTimer = null; }
      if (mouthArmTimer) { clearTimeout(mouthArmTimer); mouthArmTimer = null; }
      S.state = 'idle';
      renderState();
      if (S.avatar) S.avatar.setStateQuiet && S.avatar.setStateQuiet('idle');
      // Автопереподключение: раньше закрытие сокета оставляло «мёртвый»
      // экран, и казалось, что Олав перестал отвечать (08.12.2026).
      if (!S.open || S.closing) return;
      if (S.fatalError) return; // лимит/выключено/нет ключа — переподключение бессмысленно
      if (S.reconnectTimer) return;
      S.reconnectAttempt = (S.reconnectAttempt || 0) + 1;
      if (S.reconnectAttempt > 5) {
        renderError('Связь потеряна. Закройте и откройте разговор заново.');
        return;
      }
      const delay = Math.min(5000, 700 * S.reconnectAttempt);
      renderError('Переподключаюсь…');
      S.reconnectTimer = setTimeout(() => {
        S.reconnectTimer = null;
        if (!S.open || S.closing) return;
        connect();
      }, delay);
    };
  }

  // ── Открыть / закрыть ──────────────────────────────────────────────────────
  function mount() {
    injectCss();
    const overlay = document.createElement('div');
    overlay.className = 'mlv-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Голосовой разговор с Олавом');
    overlay.innerHTML = `
      <div class="mlv-head">
        <div class="mlv-brand">
          <div class="mlv-title"><span class="mlv-title-dot"></span>Олав Мудрый</div>
          <div class="mlv-sub">Голосовой разговор · Мимир Live</div>
        </div>
        <div class="mlv-head-right">
          <button class="mlv-icon-btn" data-mlv-close title="Завершить разговор" aria-label="Завершить разговор">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>

      <div class="mlv-stage">
        <div class="mlv-figure">
          <div class="mlv-avatar" data-mlv-avatar></div>
          <div class="mlv-plinth"></div>
        </div>
        <div class="mlv-state" data-mlv-state data-state="idle">
          <span class="mlv-state-led"></span>
          <span data-mlv-state-text>Готов</span>
        </div>
        <div class="mlv-subtitles">
          <div class="mlv-sub-user" data-mlv-sub-user></div>
          <div class="mlv-sub-olav" data-mlv-sub-olav></div>
        </div>
      </div>

      <div class="mlv-preview" data-mlv-preview>
        <div class="mlv-preview-head">
          <span class="mlv-preview-title" data-mlv-preview-title>Просмотр</span>
          <button class="mlv-icon-btn" data-mlv-preview-close title="Скрыть" aria-label="Скрыть">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="mlv-preview-body" data-mlv-preview-body></div>
      </div>

      <div class="mlv-foot">
        <div class="mlv-error" data-mlv-error style="display:none"></div>
        <div class="mlv-audio-note" data-mlv-audio-note style="display:none"></div>
        <div class="mlv-actions">
          <button class="mlv-mic" data-mlv-mic title="Замолчать" aria-label="Замолчать">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>
            </svg>
          </button>
        </div>
        <div class="mlv-hint">Просто говорите — Олав слушает сам. Кнопка справа временно выключает микрофон.</div>
        <div class="mlv-consent">Разговор обрабатывается за пределами РФ. Аудио не сохраняется: в историю попадают только выводы, отчёты и файлы.</div>
      </div>
    `;
    document.body.appendChild(overlay);
    S.overlay = overlay;
    S.avatar = window.AsgardMimirLiveAvatar.createAvatar(overlay.querySelector('[data-mlv-avatar]'));
    window.__mlvAvatar = S.avatar;
  }

  async function openLive() {
    if (S.open) return;
    injectCss();
    if (!S.overlay) mount();

    let cfg = null;
    try {
      const r = await fetch(API + '/config', { headers: authHeaders() });
      cfg = await r.json();
    } catch (_) {}
    S.config = cfg;

    S.open = true;
    S.closing = false;
    S.fatalError = false;
    S.reconnectAttempt = 0;
    if (S.reconnectTimer) { clearTimeout(S.reconnectTimer); S.reconnectTimer = null; }
    // Чистое состояние: иначе после предыдущего разговора видны старые
    // субтитры, превью и залипший mute.
    resetTranscripts();
    S.previews = [];
    S.userMuted = false;
    audioEpoch += 1;
    flushAudio();
    S.usage = { seconds: 0, cost_rub: 0, limit_rub: cfg ? cfg.daily_limit_rub : 0 };
    S.state = 'idle';
    S.overlay.classList.add('in');
    renderError('');
    renderTranscripts();
    renderUsage();
    renderState();

    if (cfg && !cfg.enabled) {
      const why = !cfg.allowed ? 'недоступен для вашей роли'
        : !cfg.has_key ? 'не настроен ключ голосового шлюза'
          : 'выключен администратором';
      renderError('Голосовой разговор ' + why);
      return;
    }

    // Клик по Live — жест пользователя: будим AudioContext ДО сокета,
    // иначе первый ответ Олава молчит до следующего тапа.
    try {
      const playCtx = ensurePlayCtx();
      if (playCtx.state === 'suspended') playCtx.resume().catch(() => {});
    } catch (_) {}

    // Разговор стартует без нажатий: соединение и микрофон — сразу.
    connect();
  }

  function closeLive(reasonText) {
    if (!S.open && !reasonText) return;
    S.open = false;
    S.closing = true;
    if (S.reconnectTimer) { clearTimeout(S.reconnectTimer); S.reconnectTimer = null; }
    audioEpoch += 1;
    flushAudio();
    stopMic();
    // Graceful close: просим сервер закрыть сессию, чтобы финальный usage
    // дошёл до журнала, но не ждём вечно — закрываем сокет следом.
    try {
      if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify({ type: 'close' }));
    } catch (_) {}
    const wsToClose = S.ws;
    S.ws = null;
    setTimeout(() => { try { if (wsToClose) wsToClose.close(); } catch (_) {} }, 400);
    S.state = 'idle';
    S.userMuted = false;
    try { S.avatar && S.avatar.setStateQuiet && S.avatar.setStateQuiet('idle'); } catch (_) {}
    if (S.playCtx) { try { S.playCtx.suspend(); } catch (_) {} }
    if (S.overlay) S.overlay.classList.remove('in');
    if (reasonText) setTimeout(() => renderError(reasonText), 300);
  }

  // ── Кнопка Live в шапке чата ───────────────────────────────────────────────
  function addHeaderButton() {
    const head = document.querySelector('[data-mca-head]');
    if (!head || head.querySelector('[data-mca-live]')) return;
    const btn = document.createElement('button');
    btn.className = 'mca-cmode';
    btn.setAttribute('data-mca-live', '1');
    btn.title = 'Голосовой разговор';
    btn.setAttribute('aria-label', 'Голосовой разговор');
    btn.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" style="vertical-align:-2px;margin-right:5px">' +
      '<rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></svg>Live';
    head.appendChild(btn);
  }

  function bind() {
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-mca-live]')) { e.preventDefault(); openLive(); return; }
      if (e.target.closest('[data-mlv-close]')) { closeLive(); return; }
      // Клик по подложке: `.mlv-overlay` — это flex-контейнер на всю площадь,
      // поэтому e.target === S.overlay не срабатывает НИКОГДА (верификатор
      // 07.12.2026: hits 0 из 18080). Закрываем по клику на пустую сцену —
      // это зона `.mlv-stage` вне фигуры, субтитров и панели.
      const stage = e.target.closest('.mlv-stage');
      if (stage && !e.target.closest('.mlv-figure, .mlv-state, .mlv-subtitles, .mlv-preview')) {
        closeLive();
        return;
      }
      if (e.target.closest('[data-mlv-preview-close]')) {
        const panel = document.querySelector('[data-mlv-preview]');
        if (panel) panel.classList.remove('in');
        return;
      }
      const mic = e.target.closest('[data-mlv-mic]');
      if (mic) {
        const muted = mic.classList.toggle('muted');
        S.userMuted = muted;
        try { S.ws && S.ws.send(JSON.stringify({ type: muted ? 'mute' : 'unmute' })); } catch (_) {}
        mic.title = muted ? 'Включить микрофон' : 'Замолчать';
        // Пока молчим — фигура слушает, но глохнет: это честное состояние.
        if (muted && S.avatar) S.avatar.setState('idle');
      }
    });

    // Браузер не даёт звук до жеста. Первый клик/тап в любом месте экрана
    // будит AudioContext — разговор при этом уже идёт.
    const resume = () => {
      if (S.playCtx && S.playCtx.state === 'suspended') S.playCtx.resume().catch(() => {});
      if (S.micCtx && S.micCtx.state === 'suspended') S.micCtx.resume().catch(() => {});
    };
    document.addEventListener('pointerdown', resume, { passive: true });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.open) closeLive();
    });

    const obs = new MutationObserver(() => addHeaderButton());
    obs.observe(document.body, { childList: true, subtree: true });
    addHeaderButton();
  }

  setInterval(() => { if (S.open) renderUsage(); }, 1000);
  setInterval(() => { if (S.open) watchPlaybackState(); }, 500);
  // Субтитр Олава появляется, когда звук реально дошёл до колонок.
  setInterval(() => { if (S.open && S.playing) pumpOlavSubtitle(); }, 120);

  window.AsgardMimirLive = { open: openLive, close: closeLive };

  // Тестовый люк для машинной проверки плеера (?mlvtest=1). В обычной
  // странице не включается — прод-поведение не меняется.
  if (typeof location !== 'undefined' && /[?&]mlvtest=1/.test(location.search)) {
    window.__mlvTest = {
      enqueue: enqueueAudio,
      flush: flushAudio,
      watch: watchPlaybackState,
      bargeIn: handleBargeIn,
      sent: [],
      get playing() { return S.playing; },
      get timeline() { return nextPlayTime; },
      get sources() { return liveSources.size; },
      get active() { return activeSources; },
      setItem() {}, // совместимость тестов; item_id шлюз не отдаёт
      captureWs(sent) { S.ws = { readyState: 1, send: (m) => sent.push(m) }; },
      // Сторож работает только на открытом экране; тесту нужен этот флаг.
      setOpen(v) { S.open = !!v; },
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();

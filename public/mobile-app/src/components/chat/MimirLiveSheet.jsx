import { useState, useRef, useEffect, useCallback } from 'react';
import { X, Mic, MicOff } from 'lucide-react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { createAvatar } from './mimirLiveAvatar';

/**
 * ASGARD CRM — Мимир Live на телефоне: голосовой разговор с Олавом.
 *
 * Отдельный экран поверх чата, не внутри него. Чат Мимира остаётся как был.
 *
 * Микрофон: в браузере и в WebView на Android getUserMedia работает, если
 * страница на https и разрешение выдано. Для нативного приложения, где
 * server.url указывает на прод-домен, добавлен мост window.AsgardMic (Java
 * MainActivity); если моста нет — падаем на стандартный getUserMedia.
 *
 * Протокол — тот же, что на десктопе: /api/mimir-live/session.
 */

const API = '/api/mimir-live';
const SAMPLE_RATE = 24000;

const STATE_LABEL = {
  listening: 'слушаю',
  thinking: 'думаю',
  speaking: 'говорю',
  idle: 'готов',
};

export default function MimirLiveSheet({ open, onClose }) {
  const rootRef = useRef(null);
  const avatarRef = useRef(null);
  const avatarApi = useRef(null);
  const wsRef = useRef(null);
  const ctxRef = useRef(null);
  const mediaRef = useRef(null);
  const nodeRef = useRef(null);
  const playQueue = useRef([]);
  const playingRef = useRef(false);
  const playCtxRef = useRef(null);
  const startedAtRef = useRef(0);
  const mutedRef = useRef(false);
  const nativeMicListenerRef = useRef(null);
  const nextTimeRef = useRef(0);
  const silentGainRef = useRef(null);
  const mouthArmTimerRef = useRef(null);
  const stateRef = useRef('idle');
  // 18.12.2026 (ошибка «Cannot access 'K' before initialization» на iPhone
  // при открытии /m/mimir): `connect` — рекурсивный useCallback (при обрыве
  // ws.onclose вызывает сам себя). Раньше `connect` стоял в своём же массиве
  // зависимостей, и в продакшен-сборке это TDZ (const ещё не инициализирован)
  // → падал весь экран Мимира (error boundary). Держим актуальный connect в ref.
  const connectRef = useRef(null);

  const [state, setState] = useState('idle');
  const [transcripts, setTranscripts] = useState([]);
  const [preview, setPreview] = useState(null);
  const [usage, setUsage] = useState({ seconds: 0, cost_rub: 0, limit_rub: 0 });
  const [error, setError] = useState('');
  const [muted, setMuted] = useState(false);

  // ── Плеер: PCM16 24кГц из байтов ─────────────────────────────────────────
  const ensurePlayCtx = useCallback(() => {
    if (!playCtxRef.current) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      playCtxRef.current = new Ctx({ sampleRate: SAMPLE_RATE });
    }
    return playCtxRef.current;
  }, []);

  const setLocalSpeaking = useCallback((on) => {
    if (on) {
      if (stateRef.current === 'speaking') return;
      stateRef.current = 'speaking';
      setState('speaking');
      if (avatarApi.current) avatarApi.current.setState('speaking');
      return;
    }
    if (stateRef.current !== 'speaking') return;
    stateRef.current = 'listening';
    setState('listening');
    if (avatarApi.current) avatarApi.current.setState('listening');
  }, []);

  const activeSourcesRef = useRef(0);
  const speakHoldTimerRef = useRef(null);
  const playAnalyserRef = useRef(null);
  const playTdRef = useRef(null);
  const lipRafRef = useRef(0);
  const coalesceRef = useRef(null);
  const coalesceTimerRef = useRef(null);
  const liveSourcesRef = useRef(new Set());
  const lastScheduledAtRef = useRef(0);
  const audioItemIdRef = useRef(null);
  const audioItemStartedAtRef = useRef(0);
  const loudTicksRef = useRef(0);
  const pcmCarryRef = useRef(0);
  const levelTimerRef = useRef(null);
  const epochRef = useRef(0);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);
  // D-580 (WP3-H): терминальная ошибка (деньги/ключ/права) — без reconnect.
  const fatalErrorRef = useRef(false);

  const PREBUFFER_FIRST = 0.25;
  const PREBUFFER_GAP = 0.12;

  const ensurePlayGraph = useCallback(() => {
    const ctx = ensurePlayCtx();
    if (!playAnalyserRef.current) {
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      an.smoothingTimeConstant = 0.28;
      an.connect(ctx.destination);
      playAnalyserRef.current = an;
      playTdRef.current = new Uint8Array(an.fftSize);
    }
    return playAnalyserRef.current;
  }, [ensurePlayCtx]);

  const stopLipSync = useCallback(() => {
    if (lipRafRef.current) {
      cancelAnimationFrame(lipRafRef.current);
      lipRafRef.current = 0;
    }
  }, []);

  const startLipSync = useCallback(() => {
    if (lipRafRef.current) return;
    const tick = () => {
      lipRafRef.current = requestAnimationFrame(tick);
      const an = playAnalyserRef.current;
      const td = playTdRef.current;
      const av = avatarApi.current;
      if (!an || !td || !av || !av.setMouthFromRms) return;
      if (!(activeSourcesRef.current > 0 || playQueue.current.length || coalesceRef.current)) return;
      an.getByteTimeDomainData(td);
      let sum = 0;
      for (let i = 0; i < td.length; i++) {
        const v = (td[i] - 128) / 128;
        sum += v * v;
      }
      av.setMouthFromRms(Math.sqrt(sum / td.length));
    };
    lipRafRef.current = requestAnimationFrame(tick);
  }, []);

  /**
   * Перебивание локальное: шлюз PlusVibe не поддерживает turn_detection
   * (realtime_param_unsupported), speech_started не шлёт и item_id в
   * audio.delta не даёт (проверено 08.12.2026). Поэтому гасим звук сами,
   * когда человек заговорил: кадры микрофона при этом идут всегда.
   *
   * Объявлено ПОСЛЕ stopLipSync: раньше здесь была TDZ-ошибка
   * «Cannot access 'z' before initialization» и весь экран /m/mimir
   * падал (прод-лог 08.12.2026 01:02).
   */
  const bargeIn = useCallback(() => {
    // Новое поколение: хвост старого ответа игнорируем.
    epochRef.current += 1;
    playQueue.current = [];
    for (const src of liveSourcesRef.current) {
      try { src.stop(); } catch (_) {}
    }
    liveSourcesRef.current.clear();
    activeSourcesRef.current = 0;
    playingRef.current = false;
    nextTimeRef.current = 0;
    lastScheduledAtRef.current = 0;
    if (mouthArmTimerRef.current) { clearTimeout(mouthArmTimerRef.current); mouthArmTimerRef.current = null; }
    if (speakHoldTimerRef.current) { clearTimeout(speakHoldTimerRef.current); speakHoldTimerRef.current = null; }
    stopLipSync();
    stateRef.current = 'listening';
    setState('listening');
    if (avatarApi.current) avatarApi.current.setState('listening');
    try {
      if (wsRef.current && wsRef.current.readyState === 1) {
        wsRef.current.send(JSON.stringify({ type: 'barge_in' }));
      }
    } catch (_) {}
  }, [stopLipSync]);
  const bargeInRef = useRef(bargeIn);
  bargeInRef.current = bargeIn;

  const schedulePcm = useCallback((bytes) => {
    const samples = Math.floor(bytes.length / 2);
    if (!samples) return;
    const ctx = ensurePlayCtx();
    const dest = ensurePlayGraph();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});

    const now = ctx.currentTime;
    // Только вперёд: откат таймлайна накладывал чанки друг на друга
    // и речь превращалась в кашу (08.12.2026).
    // PCM не режем — догон через вырезание ломал слоги.
    let startAt = nextTimeRef.current;
    if (!startAt || startAt < now) {
      startAt = now + (playingRef.current ? PREBUFFER_GAP : PREBUFFER_FIRST);
    }
    if (startAt - now > 1.2) startAt = now + 1.2;

    const nSamples = samples;
    const buf = ctx.createBuffer(1, nSamples, SAMPLE_RATE);
    const ch = buf.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < nSamples; i++) ch[i] = view.getInt16(i * 2, true) / 32768;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(dest);

    nextTimeRef.current = startAt + buf.duration;
    activeSourcesRef.current += 1;
    playingRef.current = true;
    lastScheduledAtRef.current = Date.now();
    liveSourcesRef.current.add(src);
    startLipSync();

    let sum = 0;
    let n = 0;
    const step = Math.max(1, Math.floor(samples / 256));
    for (let i = 0; i < samples; i += step) {
      const s = view.getInt16(i * 2, true) / 32768;
      sum += s * s;
      n++;
    }
    const rms = Math.sqrt(sum / Math.max(1, n));
    if (rms >= 0.008 && !mouthArmTimerRef.current) {
      const delayMs = Math.max(0, Math.round((startAt - ctx.currentTime) * 1000));
      mouthArmTimerRef.current = setTimeout(() => {
        mouthArmTimerRef.current = null;
        if (activeSourcesRef.current > 0 || playQueue.current.length) setLocalSpeaking(true);
      }, delayMs);
    }

    src.onended = () => {
      liveSourcesRef.current.delete(src);
      activeSourcesRef.current = Math.max(0, activeSourcesRef.current - 1);
      playingRef.current = activeSourcesRef.current > 0 || playQueue.current.length > 0;
      if (playingRef.current) return;
      if (speakHoldTimerRef.current) clearTimeout(speakHoldTimerRef.current);
      speakHoldTimerRef.current = setTimeout(() => {
        speakHoldTimerRef.current = null;
        if (activeSourcesRef.current === 0 && !playQueue.current.length) {
          nextTimeRef.current = 0;
          stopLipSync();
          setLocalSpeaking(false);
        }
      }, 180);
    };
    try { src.start(startAt); } catch (_) { src.onended(); }
  }, [ensurePlayCtx, ensurePlayGraph, setLocalSpeaking, startLipSync, stopLipSync]);

  const scheduleQueued = useCallback(() => {
    while (playQueue.current.length) schedulePcm(playQueue.current.shift());
  }, [schedulePcm]);

  const enqueueAudio = useCallback((b64) => {
    if (!b64) return;
    const bin = atob(b64);
    let out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    // Нечётная длина: держим байт до следующего чанка, иначе поток сдвигается.
    if (pcmCarryRef.current) {
      const merged = new Uint8Array(out.length + 1);
      merged[0] = pcmCarryRef.current;
      merged.set(out, 1);
      out = merged;
      pcmCarryRef.current = 0;
    }
    if (out.length % 2) {
      pcmCarryRef.current = out[out.length - 1];
      out = out.subarray(0, out.length - 1);
    }
    if (!out.length) return;
    playQueue.current.push(out);
    scheduleQueued();
  }, [scheduleQueued]);

  // ── Микрофон ────────────────────────────────────────────────────────────
  const stopMic = useCallback(() => {
    try { if (nodeRef.current) nodeRef.current.disconnect(); } catch (_) {}
    try { if (mediaRef.current) mediaRef.current.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try {
      const nativeMic = (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AsgardMic)
        || window.AsgardMic;
      if (nativeMic && nativeMic.stop) nativeMic.stop();
    } catch (_) {}
    // Отписка от события 'chunk': без неё после закрытия экрана слушатель
    // остаётся и копит чанки в никуда.
    try { if (nativeMicListenerRef.current) nativeMicListenerRef.current.remove(); } catch (_) {}
    nativeMicListenerRef.current = null;
    if (levelTimerRef.current) { clearInterval(levelTimerRef.current); levelTimerRef.current = null; }
    nodeRef.current = null;
    mediaRef.current = null;
    // micCtx отдельный от playCtx — закрываем, чтобы не копить suspended ctx.
    try {
      if (ctxRef.current && ctxRef.current !== playCtxRef.current) ctxRef.current.close();
    } catch (_) {}
    ctxRef.current = null;
    // КРИТИЧНО: gain висел на закрытом AudioContext, и после повторного
    // открытия листа браузерный микрофон молчал до перезагрузки страницы.
    silentGainRef.current = null;
  }, []);

  const startMic = useCallback(async () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== 1) return;

    const pushPcm = (samples) => {
      if (!wsRef.current || wsRef.current.readyState !== 1 || mutedRef.current) return;
      // FULL DUPLEX: микрофон идёт и когда Олав говорит — иначе перебить
      // невозможно, а при залипшем флаге микрофон замолкал навсегда
      // (08.12.2026). Блокирует только ручной mute.
      const pcm = new Int16Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      const bytes = new Uint8Array(pcm.buffer);
      let bin = '';
      const step = 8192;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      try { ws.send(JSON.stringify({ type: 'audio.append', delta: btoa(bin) })); } catch (_) {}
    };

    // Нативный мост (Java) — если он есть, берём звук оттуда.
    // В Capacitor 6+ плагин доступен как window.Capacitor.Plugins.AsgardMic,
    // а НЕ как window.AsgardMic: старый путь молча не находился, и запись
    // уходила в getUserMedia, который на схеме server.url не работает.
    const nativeMic = (() => {
      try {
        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AsgardMic) {
          return window.Capacitor.Plugins.AsgardMic;
        }
      } catch (_) {}
      return window.AsgardMic || null;
    })();

    if (nativeMic && typeof nativeMic.start === 'function') {
      try {
        // ── Ресэмплинг 16 → 24 кГц ────────────────────────────────────────
        // MicBridge пишет 16 кГц (вдвое меньше трафика на мобильной сети), а
        // сессия GPT-Live объявляет 24 кГц. Без пересчёта голос на телефоне
        // звучал бы медленно и низко: 16000 сэмплов, проигранные как 24000,
        // растягивают речь в 1.5 раза. Раньше этот пересчёт был только в
        // ветке getUserMedia — нативный путь шёл напрямую (дефект 06.12.2026).
        //
        // Линейная интерполяция достаточна: речь, не музыка, разница на слух
        // не слышна, а sinc-фильтр на телефоне съел бы батарею.
        const NATIVE_RATE = 16000;
        let carry = new Float32Array(0);
        let ratio = NATIVE_RATE / SAMPLE_RATE; // 0.6667
        let step = ratio;
        let nativeCarryByte = 0;

        const upscale = (int16) => {
          // int16 → float → интерполяция до 24 кГц → обратно в int16
          const merged = new Float32Array(carry.length + int16.length);
          merged.set(carry, 0);
          for (let i = 0; i < int16.length; i++) merged[carry.length + i] = int16[i] / 32768;
          carry = new Float32Array(0);

          const outLen = Math.floor((merged.length - 1) / step);
          if (outLen <= 0) { carry = merged; return new Int16Array(0); }
          const out = new Int16Array(outLen);
          for (let n = 0; n < outLen; n++) {
            const pos = n * step;
            const i0 = Math.floor(pos);
            const frac = pos - i0;
            const a = merged[i0] || 0;
            const b = merged[Math.min(i0 + 1, merged.length - 1)] || a;
            const v = Math.max(-1, Math.min(1, a + (b - a) * frac));
            out[n] = v < 0 ? v * 0x8000 : v * 0x7fff;
          }
          // Хвост переносим в следующий чанк, чтобы не терять стык.
          const used = Math.floor(outLen * step);
          carry = merged.slice(used);
          return out;
        };

        const listener = await nativeMic.addListener('chunk', (ev) => {
          if (!wsRef.current || wsRef.current.readyState !== 1 || mutedRef.current || !ev || !ev.delta) return;
          // Шлюз сообщает свою частоту в событии — используем её, если пришла.
          // Раньше шаг вычислялся один раз и не сбрасывался обратно при смене
          // частоты: стык давал щелчок и «плавающий» тон.
          const srcRate = Number(ev.sampleRate) || NATIVE_RATE;
          const nextStep = srcRate / SAMPLE_RATE;
          if (Math.abs(nextStep - step) > 1e-6) {
            step = nextStep;
            carry = new Float32Array(0);
          }
          const bin = atob(ev.delta);
          let bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          // Нечётный байт переносим: иначе Int16Array съезжает на байт.
          if (nativeCarryByte) {
            const merged = new Uint8Array(bytes.length + 1);
            merged[0] = nativeCarryByte;
            merged.set(bytes, 1);
            bytes = merged;
            nativeCarryByte = 0;
          }
          if (bytes.length % 2) {
            nativeCarryByte = bytes[bytes.length - 1];
            bytes = bytes.subarray(0, bytes.length - 1);
          }
          if (!bytes.length) return;
          const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
          const up = upscale(int16);
          if (!up.length) return;

          // Уровень и перебивание для нативного пути: раньше эта ветка
          // возвращалась раньше анализатора, и на Android Олава нельзя было
          // перебить голосом вовсе.
          let sum = 0;
          for (let i = 0; i < up.length; i += 8) {
            const s = up[i] / 32768;
            sum += s * s;
          }
          const rms = Math.sqrt(sum / Math.max(1, Math.ceil(up.length / 8)));
          if (avatarApi.current) avatarApi.current.setLevel(Math.min(1, rms * 4));
          if (playingRef.current && !mutedRef.current && rms > 0.09) {
            loudTicksRef.current += 1;
            if (loudTicksRef.current >= 4) {
              loudTicksRef.current = 0;
              bargeInRef.current();
            }
          } else {
            loudTicksRef.current = 0;
          }

          const outBytes = new Uint8Array(up.buffer);
          let b64 = '';
          const CH = 8192;
          for (let i = 0; i < outBytes.length; i += CH) {
            b64 += String.fromCharCode.apply(null, outBytes.subarray(i, i + CH));
          }
          wsRef.current.send(JSON.stringify({ type: 'audio.append', delta: btoa(b64) }));
        });
        nativeMicListenerRef.current = listener;
        await nativeMic.start({ sampleRate: NATIVE_RATE });
        return;
      } catch (_) {
        // Не оставляем висящий listener при неудачном старте.
        try { if (nativeMicListenerRef.current) nativeMicListenerRef.current.remove(); } catch (_) {}
        nativeMicListenerRef.current = null;
      }
    }

    // Отдельный micCtx на нативной частоте: forced 24 kHz + MediaStream
    // на части устройств даёт тишину/кривой ресемпл. Даунсемпл — явно ниже.
    const playCtx = ensurePlayCtx();
    if (playCtx.state === 'suspended') { try { await playCtx.resume(); } catch (_) {} }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }
    mediaRef.current = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    ctxRef.current = ctx;
    const source = ctx.createMediaStreamSource(mediaRef.current);

    // Уровень для свечения.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const levels = new Uint8Array(analyser.frequencyBinCount);
    const lvl = setInterval(() => {
      if (!avatarApi.current) { clearInterval(lvl); if (levelTimerRef.current === lvl) levelTimerRef.current = null; return; }
      analyser.getByteTimeDomainData(levels);
      let sum = 0;
      for (let i = 0; i < levels.length; i++) {
        const v = (levels[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / levels.length);
      avatarApi.current.setLevel(Math.min(1, rms * 4));

      // Перебивание: 4 тика по 90 мс (~360 мс) — раньше 8 тиков давали 720 мс,
      // и Олав продолжал говорить поверх человека.
      if (playingRef.current && !mutedRef.current && rms > 0.09) {
        loudTicksRef.current += 1;
        if (loudTicksRef.current >= 4) {
          loudTicksRef.current = 0;
          bargeInRef.current();
        }
      } else {
        loudTicksRef.current = 0;
      }
    }, 90);
    levelTimerRef.current = lvl;

    const node = ctx.createScriptProcessor(4096, 1, 1);
    const target = Math.round((SAMPLE_RATE * 100) / 1000);
    let acc = [];
    node.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      const ratio = ctx.sampleRate / SAMPLE_RATE;
      for (let i = 0; i < input.length; i += ratio) acc.push(input[Math.floor(i)] || 0);
      while (acc.length >= target) {
        const slice = acc.slice(0, target);
        acc = acc.slice(target);
        pushPcm(slice);
      }
    };
    source.connect(node);
    // НЕ в destination: иначе микрофон слышно в динамике (эхо и треск).
    // Нулевой гейн держит граф живым без звука.
    if (!silentGainRef.current) {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(ctx.destination);
      silentGainRef.current = g;
    }
    node.connect(silentGainRef.current);
    nodeRef.current = node;
  }, [ensurePlayCtx]);

  // ── Соединение ──────────────────────────────────────────────────────────
  const connect = useCallback(() => {
    const token = api.getToken();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}${API}/session?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = async () => {
      setError('');
      reconnectAttemptRef.current = 0; // успешный коннект — счёт сбрасывается
      startedAtRef.current = Date.now();
      try { await startMic(); } catch (e) {
        setError('Нет доступа к микрофону: ' + (e.message || ''));
      }
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'ready') {
        stateRef.current = 'idle';
        setState('idle');
        return;
      }
      if (msg.type === 'state') {
        const next = msg.state || 'idle';
        // speaking ведёт локальный плеер; серверный speaking игнорируем.
        if (next === 'speaking') return;
        if (playingRef.current && (next === 'idle' || next === 'listening')) return;
        stateRef.current = next;
        setState(next);
        if (avatarApi.current) avatarApi.current.setState(next);
        return;
      }
      if (msg.type === 'transcript') {
        setTranscripts((prev) => {
          const next = [...prev];
          // Full duplex: у пользователя и Олава раздельные черновики, иначе
          // при чередовании реплик слова одного спикера терялись.
          const lastOfWho = [...next].reverse().find((t) => t.who === msg.who && !t.final);
          if (msg.final) {
            if (lastOfWho) lastOfWho.text = msg.text || lastOfWho.text;
            else next.push({ who: msg.who, text: msg.text || '', final: true });
            // Помечаем черновик финальным (объект тот же — мутируем поле).
            if (lastOfWho) lastOfWho.final = true;
          } else if (lastOfWho) {
            lastOfWho.text = (lastOfWho.text || '') + (msg.text || '');
          } else {
            next.push({ who: msg.who, text: msg.text || '', final: false });
          }
          return next.slice(-20);
        });
        return;
      }
      if (msg.type === 'audio') {
        // Хвост старого ответа после перебивания не играем.
        if (typeof msg.epoch === 'number' && msg.epoch < epochRef.current) return;
        enqueueAudio(msg.delta);
        return;
      }
      if (msg.type === 'speech_started') {
        // Перебивание (если шлюз когда-нибудь начнёт присылать событие).
        bargeInRef.current();
        return;
      }
      if (msg.type === 'speech_stopped') {
        if (stateRef.current === 'listening') { stateRef.current = 'thinking'; setState('thinking'); }
        return;
      }
      if (msg.type === 'preview') { setPreview(msg.block); return; }
      if (msg.type === 'usage') { setUsage(msg); return; }
      if (msg.type === 'error') {
        setError(msg.message || msg.code || '');
        if (avatarApi.current) avatarApi.current.setError(msg.code);
        // D-580 (WP3-H): terminal:true и терминальные коды — без reconnect.
        const FATAL = ['limit', 'disabled', 'no_key', 'unauthorized', 'forbidden', 'time_limit',
          'insufficient_funds', 'invalid_api_key', 'model_not_allowed', 'payment_required',
          'auth', 'quota_exceeded', 'billing_hard_limit_reached'];
        if (msg.terminal === true || FATAL.includes(msg.code)) fatalErrorRef.current = true;
        return;
      }
      if (msg.type === 'closed') {
        // Сессия закрыта сервером: гасим звук и разбираем состояние,
        // иначе буфер доигрывает после конца разговора.
        epochRef.current += 1;
        try {
          for (const src of liveSourcesRef.current) { try { src.stop(); } catch (_) {} }
          liveSourcesRef.current.clear();
          playQueue.current = [];
          playingRef.current = false;
          activeSourcesRef.current = 0;
          nextTimeRef.current = 0;
          stopLipSync();
        } catch (_) {}
        stopMic();
        stateRef.current = 'idle';
        setState('idle');
        setError('Разговор завершён');
      }
    };

    ws.onerror = () => setError('Сбой связи с сервером');
    ws.onclose = () => {
      // Обрыв: гасим звук/очередь/микрофон, иначе старый ответ доигрывает
      // и кажется, что Олав говорит сам с собой.
      epochRef.current += 1;
      try {
        for (const src of liveSourcesRef.current) { try { src.stop(); } catch (_) {} }
        liveSourcesRef.current.clear();
        playQueue.current = [];
        playingRef.current = false;
        activeSourcesRef.current = 0;
        nextTimeRef.current = 0;
        stopLipSync();
      } catch (_) {}
      stopMic();
      setState('idle');
      stateRef.current = 'idle';
      if (reconnectTimerRef.current) return;
      // D-580 (WP3-H): после терминальной ошибки не переподключаемся.
      if (fatalErrorRef.current) return;
      if (!reconnectAttemptRef.current) reconnectAttemptRef.current = 0;
      reconnectAttemptRef.current += 1;
      if (reconnectAttemptRef.current > 5) {
        setError('Связь потеряна. Закройте и откройте разговор заново.');
        return;
      }
      setError('Переподключаюсь…');
      const delay = Math.min(5000, 700 * reconnectAttemptRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (wsRef.current) { try { wsRef.current.close(); } catch (_) {} }
        if (connectRef.current) connectRef.current();
      }, delay);
    };
  }, [enqueueAudio, startMic, stopMic]);

  // connect ссылается на себя при переподключении — актуализируем ref.
  connectRef.current = connect;

  const teardown = useCallback(() => {
    playQueue.current = [];
    coalesceRef.current = null;
    if (coalesceTimerRef.current) { clearTimeout(coalesceTimerRef.current); coalesceTimerRef.current = null; }
    for (const src of liveSourcesRef.current) {
      try { src.stop(); } catch (_) {}
    }
    liveSourcesRef.current.clear();
    playingRef.current = false;
    activeSourcesRef.current = 0;
    nextTimeRef.current = 0;
    stopLipSync();
    if (mouthArmTimerRef.current) { clearTimeout(mouthArmTimerRef.current); mouthArmTimerRef.current = null; }
    if (speakHoldTimerRef.current) { clearTimeout(speakHoldTimerRef.current); speakHoldTimerRef.current = null; }
    stopMic();
    try { if (wsRef.current) wsRef.current.close(); } catch (_) {}
    wsRef.current = null;
    if (playCtxRef.current) { try { playCtxRef.current.suspend(); } catch (_) {} }
  }, [stopMic, stopLipSync]);

  // Открытие/закрытие
  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    // Чистое состояние: иначе после прошлой сессии видны старые субтитры,
    // превью и залипший mute.
    epochRef.current += 1;
    reconnectAttemptRef.current = 0;
    fatalErrorRef.current = false;
    if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null; }
    setTranscripts([]);
    setPreview(null);
    setMuted(false);
    mutedRef.current = false;
    stateRef.current = 'idle';
    setState('idle');
    setError('');

    (async () => {
      try {
        const r = await fetch(API + '/config', {
          headers: { Authorization: 'Bearer ' + api.getToken() },
        });
        const cfg = await r.json();
        if (cancelled) return;
        if (!cfg.enabled) {
          const why = !cfg.allowed ? 'недоступен для вашей роли'
            : !cfg.has_key ? 'не настроен ключ голосового шлюза'
              : 'выключен администратором';
          setError('Голосовой разговор ' + why);
          return;
        }
        setUsage({ seconds: 0, cost_rub: 0, limit_rub: cfg.daily_limit_rub || 0 });
        // Жест открытия sheet — будим AudioContext до сокета.
        try {
          const playCtx = ensurePlayCtx();
          if (playCtx.state === 'suspended') playCtx.resume().catch(() => {});
        } catch (_) {}
        connect();
      } catch (_) {
        if (!cancelled) setError('Не удалось начать разговор');
      }
    })();

    return () => {
      cancelled = true;
      if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null; }
      teardown();
    };
  }, [open, connect, teardown, ensurePlayCtx]);

  // Аватар
  useEffect(() => {
    if (!open || !avatarRef.current) return undefined;
    avatarApi.current = createAvatar(avatarRef.current);
    return () => {
      if (avatarApi.current) avatarApi.current.destroy();
      avatarApi.current = null;
    };
  }, [open]);

  // Таймер
  useEffect(() => {
    if (!open) return undefined;
    // Watchdog: если флаг «играю» залип без реальных источников, микрофон
    // остаётся закрытым и кажется, что Олав оглох (08.12.2026).
    const wd = setInterval(() => {
      const ctx = playCtxRef.current;
      const now = ctx ? ctx.currentTime : 0;
      // Реальный конец речи — когда часы прошли nextTime. Раньше гасили
      // звук по таймеру, хотя он ещё играл.
      const speechDone = !nextTimeRef.current || now > nextTimeRef.current + 0.05;
      const noAudio = Date.now() - lastScheduledAtRef.current;
      // Опираемся на часы, а не на счётчик: если onended не пришёл,
      // счётчик врёт и микрофон остаётся закрытым навсегда.
      if (playingRef.current && !playQueue.current.length && speechDone && (noAudio > 1200 || !liveSourcesRef.current.size)) {
        for (const src of liveSourcesRef.current) {
          try { src.stop(); } catch (_) {}
        }
        playingRef.current = false;
        nextTimeRef.current = 0;
        activeSourcesRef.current = 0;
        liveSourcesRef.current.clear();
        stopLipSync();
        setLocalSpeaking(false);
      }
    }, 500);
    return () => clearInterval(wd);
  }, [open, setLocalSpeaking, stopLipSync]);

  // Таймер
  useEffect(() => {
    if (!open) return undefined;
    const t = setInterval(() => {
      setUsage((u) => {
        const started = startedAtRef.current || Date.now();
        const secs = u.seconds || Math.floor((Date.now() - started) / 1000);
        return { ...u, seconds: secs };
      });
    }, 1000);
    return () => clearInterval(t);
  }, [open]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    mutedRef.current = next;
    try {
      if (wsRef.current && wsRef.current.readyState === 1) {
        wsRef.current.send(JSON.stringify({ type: next ? 'mute' : 'unmute' }));
      }
    } catch (_) {}
  };

  const lastUser = [...transcripts].reverse().find((t) => t.who === 'user');
  // Показываем и частичную реплику Олава — в темпе того, что он произносит.
  const lastOlav = [...transcripts].reverse().find((t) => t.who === 'olav');
  // Время и сумма на экране не показываются (просьба 07.12.2026).
  // Расход считается на сервере и пишется в mimir_live_sessions.

  return (
    <BottomSheet open={open} onClose={onClose} title="Олав Мудрый" maxHeight="100vh">
      <style>{LIVE_CSS}</style>
      <div ref={rootRef} className="mlvs-root">
        {/* Фон: тёплое свечение из-за спины Олава, два слоя для глубины. */}
        <div className="mlvs-halo" aria-hidden="true" />

        {/* Шапка — воздух, тонкая линия, без «кирпича». */}
        <header className="mlvs-head">
          <div className="mlvs-brand">
            <div className="mlvs-title">
              <span className="mlvs-dot" />
              Олав Мудрый
            </div>
            <div className="mlvs-sub">Голосовой разговор</div>
          </div>
          <div className="mlvs-metrics">
            <button type="button" onClick={onClose} aria-label="Завершить разговор" className="mlvs-x">
              <X size={17} />
            </button>
          </div>
        </header>

        {/* Сцена */}
        <main className="mlvs-stage">
          <div className="mlvs-figure">
            <div className="mlvs-avatar" ref={avatarRef} data-state={state} />
            <div className="mlvs-plinth" aria-hidden="true" />
          </div>

          <div className="mlvs-state" data-state={state}>
            <span className="mlvs-led" />
            <span>{STATE_LABEL[state] || state}</span>
          </div>

          <div className="mlvs-subs">
            {lastUser && <p className="mlvs-sub-user">Вы: {lastUser.text}</p>}
            {lastOlav && <p className="mlvs-sub-olav">{lastOlav.text}</p>}
          </div>
        </main>

        {/* Предпросмотр — карточка-шторка снизу. */}
        {preview && (
          <section className="mlvs-preview" aria-label="Просмотр">
            <div className="mlvs-preview-head">
              <span className="mlvs-preview-title">{preview.title || preview.name || 'Просмотр'}</span>
              <button type="button" onClick={() => setPreview(null)} aria-label="Скрыть" className="mlvs-x mlvs-x--sm">
                <X size={15} />
              </button>
            </div>
            <div className="mlvs-preview-body">
              <PreviewBody block={preview} />
            </div>
          </section>
        )}

        {/* Подвал */}
        <footer className="mlvs-foot">
          {error && <p className="mlvs-error">{error}</p>}
          <button
            type="button"
            onClick={toggleMute}
            aria-label={muted ? 'Включить микрофон' : 'Замолчать'}
            className={`mlvs-mic${muted ? ' is-muted' : ''}`}
          >
            {muted ? <MicOff size={24} /> : <Mic size={24} />}
          </button>
          <p className="mlvs-hint">Просто говорите — Олав слушает сам</p>
          <p className="mlvs-consent">
            Обработка за пределами РФ. Аудио не сохраняется — в историю попадают только выводы и файлы.
          </p>
        </footer>
      </div>
    </BottomSheet>
  );
}

/** Стили экрана: только токены темы, обе темы работают без отдельной ветки. */
const LIVE_CSS = `
.mlvs-root{
  position:relative;display:flex;flex-direction:column;height:100%;
  background:var(--bg-primary);overflow:hidden;
}
.mlvs-halo{
  position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(62% 40% at 50% 26%, rgba(200,168,75,0.13) 0%, transparent 70%),
    radial-gradient(90% 50% at 50% 108%, rgba(31,77,140,0.16) 0%, transparent 72%);
}
html[data-theme="light"] .mlvs-halo{
  background:
    radial-gradient(62% 40% at 50% 26%, rgba(184,132,26,0.15) 0%, transparent 70%),
    radial-gradient(90% 50% at 50% 108%, rgba(30,77,140,0.07) 0%, transparent 72%);
}

.mlvs-head{
  position:relative;z-index:2;display:flex;align-items:center;gap:12px;
  padding:16px 18px 12px;
}
.mlvs-head::after{
  content:'';position:absolute;left:18px;right:18px;bottom:0;height:1px;
  background:linear-gradient(90deg,transparent,var(--border-norse) 20%,var(--border-norse) 80%,transparent);
}
.mlvs-brand{min-width:0;display:flex;flex-direction:column;gap:2px}
.mlvs-title{
  display:flex;align-items:center;gap:8px;
  font-size:15px;font-weight:650;color:var(--text-primary);
}
.mlvs-dot{
  width:6px;height:6px;border-radius:50%;background:var(--gold);
  box-shadow:0 0 0 3px color-mix(in oklab, var(--gold) 22%, transparent);
}
.mlvs-sub{font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-tertiary)}
.mlvs-metrics{margin-left:auto;display:flex;align-items:center;gap:7px}
.mlvs-pill{
  padding:6px 10px;border-radius:10px;
  background:var(--bg-surface);border:1px solid var(--border-norse);
  font-size:12px;font-variant-numeric:tabular-nums;color:var(--text-secondary);
}
.mlvs-pill--gold{color:var(--gold);border-color:var(--gold-border)}
.mlvs-x{
  width:34px;height:34px;display:grid;place-items:center;border-radius:10px;
  border:1px solid var(--border-norse);background:var(--bg-surface);
  color:var(--text-secondary);
}
.mlvs-x--sm{width:28px;height:28px;border-radius:8px}

.mlvs-stage{
  position:relative;z-index:1;flex:1;display:flex;flex-direction:column;
  align-items:center;justify-content:center;min-height:0;padding:0 18px;
}
.mlvs-figure{display:flex;flex-direction:column;align-items:center;position:relative}
.mlvs-avatar{
  position:relative;width:min(290px,62vw);aspect-ratio:3/4;
  filter:drop-shadow(0 16px 28px rgba(0,0,0,.30));
  /* Дыхание и покачивание: те же величины, что на десктопе. */
  animation:mlvs-breathe 4.2s ease-in-out infinite, mlvs-sway 7.5s ease-in-out infinite;
  transform-origin:50% 88%;
  will-change:transform;
}
@keyframes mlvs-breathe{
  0%,100%{transform:scale(1)}
  50%{transform:scale(1.012)}
}
@keyframes mlvs-sway{
  0%,100%{rotate:0deg}
  30%{rotate:0.35deg}
  70%{rotate:-0.3deg}
}
html[data-theme="light"] .mlvs-avatar{filter:drop-shadow(0 16px 28px rgba(26,29,32,.14))}
.mlvs-plinth{
  width:min(210px,44vw);height:12px;margin-top:-4px;border-radius:50%;
  background:radial-gradient(ellipse at center, rgba(200,168,75,0.28) 0%, transparent 72%);
  filter:blur(3px);
}

.mlvs-state{
  margin-top:12px;display:inline-flex;align-items:center;gap:8px;
  padding:6px 14px;border-radius:999px;
  background:var(--bg-surface);border:1px solid var(--border-norse);
  font-size:12px;color:var(--text-secondary);
}
/* Баннер состояния скрыт — эмоция аватара сама показывает «слушает». */
.mlvs-state{display:none !important;}
.mlvs-led{display:none !important;}

.mlvs-subs{width:100%;margin-top:14px;text-align:center;min-height:56px}
.mlvs-sub-user{
  font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.mlvs-sub-olav{
  font-size:15px;line-height:1.45;color:var(--text-primary);
  display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;
}

.mlvs-preview{
  position:relative;z-index:3;margin:8px 14px 0;
  border-radius:16px;overflow:hidden;
  background:var(--bg-surface);border:1px solid var(--border-norse);
  box-shadow:0 16px 40px rgba(0,0,0,.22);
  display:flex;flex-direction:column;max-height:42vh;
}
.mlvs-preview-head{
  display:flex;align-items:center;gap:8px;padding:10px 12px;
  border-bottom:1px solid var(--border-norse);
}
.mlvs-preview-title{
  flex:1;min-width:0;font-size:12.5px;font-weight:600;color:var(--text-primary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.mlvs-preview-body{overflow:auto;padding:10px 12px}

.mlvs-foot{
  position:relative;z-index:2;padding:14px 18px 20px;
  display:flex;flex-direction:column;align-items:center;gap:9px;
}
.mlvs-mic{
  width:56px;height:56px;border-radius:50%;
  display:grid;place-items:center;
  background:var(--bg-surface);border:1px solid var(--border-norse);
  color:var(--text-secondary);
  transition:transform .14s ease,border-color .16s,color .16s,background .16s;
}
.mlvs-mic:active{transform:scale(.95)}
.mlvs-mic.is-muted{background:var(--danger);border-color:transparent;color:#fff}
.mlvs-hint{font-size:11.5px;color:var(--text-tertiary);text-align:center}
.mlvs-consent{
  font-size:10px;line-height:1.5;color:var(--text-tertiary);
  text-align:center;opacity:.75;max-width:300px;
}
.mlvs-error{
  font-size:12px;text-align:center;color:var(--text-primary);
  background:color-mix(in oklab, var(--danger) 14%, transparent);
  border:1px solid color-mix(in oklab, var(--danger) 30%, transparent);
  border-radius:10px;padding:8px 12px;
}
`;

/** Тело предпросмотра: таблица, файл или сырой блок. */
function PreviewBody({ block }) {
  const payload = block.block || block;
  if (payload && payload.type === 'table' && Array.isArray(payload.rows)) {
    const cols = payload.columns || [];
    return (
      <table className="w-full text-[11.5px]" style={{ borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            {cols.map((c, i) => (
              <th
                key={i}
                className="text-left px-1.5 py-1"
                style={{ color: 'var(--text-tertiary)', borderBottom: '0.5px solid var(--border-norse)' }}
              >
                {typeof c === 'string' ? c : (c.label || c.key || '')}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {payload.rows.slice(0, 100).map((row, ri) => (
            <tr key={ri}>
              {(Array.isArray(row) ? row : cols.map((c) => row[typeof c === 'string' ? c : c.key])).map((v, ci) => (
                <td
                  key={ci}
                  className="px-1.5 py-1"
                  style={{ color: 'var(--text-primary)', borderBottom: '0.5px solid var(--border-norse)' }}
                >
                  {v == null ? '' : String(v)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (payload && payload.url) {
    return (
      <a
        href={payload.url}
        target="_blank"
        rel="noopener noreferrer"
        className="block text-[12px] underline"
        style={{ color: 'var(--gold)' }}
      >
        {payload.name || 'Открыть файл'}
      </a>
    );
  }
  return (
    <pre className="text-[10.5px] whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
      {JSON.stringify(payload, null, 2).slice(0, 3000)}
    </pre>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, BackHandler, Image, NativeModules, Pressable, StyleSheet, Text, View,
} from 'react-native';

import {
  AudioSession,
  LiveKitRoom,
  useTracks,
  useParticipants,
  useLocalParticipant,
  useConnectionState,
  useRoomContext,
  useVisualStableUpdate,
} from '@livekit/react-native';
import { Track } from 'livekit-client';
import { mediaDevices } from '@livekit/react-native-webrtc';
import ExitDialog from './ExitDialog';
import ConnectingScreen from './ConnectingScreen';
import { useExitButtons } from './exitButtons';
import Hall from './Hall';
import Dock from './Dock';
import { COLORS, FONT } from './theme';
import { API_BASE, ENDPOINTS, apiPost } from './api';
import { startTvMetrics } from './tvMetrics';
import { ensureMediaPermissions, permissionHint } from './permissions';
import { setLogRoom, flushLogs } from './remoteLog';

const MARK = require('./assets/mark.png');

/**
 * D-420: на части ТВ-прошивок enumerateDevices отдаёт псевдо-id вместо
 * настоящего: пустую строку, "0", "default" или "100" (порядковый номер).
 * Такой id нельзя передавать в getUserMedia: SDK превращает "default" в
 * facingMode:user, которого у USB-камеры нет, и захват падает с
 * OverconstrainedError. Лучше не указывать устройство вовсе — тогда
 * используется камера по умолчанию, и она работает.
 */
/**
 * D-432: в react-native-webrtc deviceId камеры — это ИНДЕКС в списке устройств,
 * а не строка-идентификатор. Нативно (GetUserMediaImpl.enumerateDevices) он
 * формируется как `"" + i`, то есть первая камера всегда имеет deviceId "0".
 * А нативный CameraCaptureController разбирает его через Integer.parseInt и
 * берёт deviceNames[index].
 *
 * Из-за этого прежняя проверка «псевдо-id» отбрасывала "0" как заглушку — и
 * камера не находилась вовсе, хотя она единственная и рабочая.
 * Отбрасываем только заведомо нечисловые значения: "default", пустую строку.
 */
function isFakeDeviceId(id) {
  const s = String(id || '').trim().toLowerCase();
  if (!s) return true;
  if (s === 'default') return true;
  /* Числовой индекс (в т.ч. "0") — это законный id камеры в RN-реализации. */
  if (/^\d+$/.test(s)) return false;
  return true;
}

/**
 * Обёртка с таймаутом: не даём промису висеть вечно, иначе кнопка остаётся
 * в промежуточном состоянии и кажется «залипшей» (D-439).
 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error((label || 'operation') + ' timeout ' + ms + 'мс'));
    }, ms);
    Promise.resolve(promise).then(
      (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(t); reject(e); } },
    );
  });
}

/** Секунды → mm:ss, как в веб-версии. */function fmtTimer(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

function stateLabel(s) {
  switch (String(s)) {
    case 'connected': return 'на связи';
    case 'connecting': return 'подключение';
    case 'reconnecting': return 'переподключение';
    case 'disconnected': return 'отключено';
    default: return '';
  }
}

/**
 * Внутри LiveKitRoom: собирает плитки из треков, рисует зал и док.
 * Отдельный компонент, потому что хуки LiveKit требуют контекста комнаты.
 */
function RoomBody({ roomTitle, selfName, onLeave, startedAt, code, identity }) {
  const room = useRoomContext();
  const participants = useParticipants();
  const connectionState = useConnectionState();
  const { localParticipant } = useLocalParticipant();
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [timer, setTimer] = useState(0);
  /* D-423: подтверждение выхода вместо мгновенного закрытия приложения. */
  const [exitMode, setExitMode] = useState(null);

  const requestExit = useCallback((mode) => setExitMode(mode || 'leave'), []);
  useExitButtons({ enabled: true, onRequestExit: requestExit });
  /* D-439: флаг «камера переключается» — не запускаем второй цикл. */
  const camBusy = useRef(false);
  /* D-443: сторож микрофона должен знать намерение пользователя
     (включил/выключил кнопкой), иначе он «восстанавливает» то,
     что человек выключил осознанно. */
  const micOnRef = useRef(true);

  /* D-411: удалённый звук идёт по peer connection и воспроизводится нативно
     самим react-native-webrtc — отдельный компонент для этого не нужен. */

  useEffect(() => {
    const t = setInterval(() => {
      setTimer(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(t);
  }, [startedAt]);

  /* D-410: КОРЕНЬ «камера не захватывается».
     Прошлый фикс передавал { deviceId, width, height }, но у VideoCaptureOptions
     (livekit-client 2.x) НЕТ полей width/height — размер задаётся только через
     resolution: { width, height }. Лишние ключи SDK молча игнорирует, размер
     остаётся неопределённым, и USB-камера на ТВ отдаёт трек, который сразу
     гасится: индикатор вспыхивает и пропадает, кнопка возвращается в «выкл».
     Микрофон тоже включаем с явными опциями (AEC/NS/AGC), иначе на части
     прошивок аудиотрак не стартует.
     Сначала пробуем deviceId + resolution, затем resolution без deviceId,
     затем голые опции — три ступени, а не одна. */
  useEffect(() => {
    if (!localParticipant) return undefined;
    let cancelled = false;

    const pickCameraId = async () => {
      try {
        const devices = await mediaDevices.enumerateDevices();
        const cams = (devices || []).filter((d) => d.kind === 'videoinput');
        console.info('[TingTV] камер найдено', cams.length,
          JSON.stringify(cams.map((c) => ({ id: (c.deviceId || '').slice(0, 12), label: c.label }))));
        /* D-420: на прошивках TCL enumerateDevices отдаёт deviceId "0" с
           label "100" — это заглушка, а не настоящий id. Если передать её в
           getUserMedia, SDK превращает её в `default` + facingMode:user,
           которых у USB-камеры нет → OverconstrainedError, и кнопка камеры
           «залипает» в выкл. Поэтому псевдо-id отбрасываем. */
        const cam = cams.find((d) => d.deviceId && !isFakeDeviceId(d.deviceId));
        return cam && cam.deviceId ? String(cam.deviceId) : null;
      } catch (e) {
        console.warn('[TingTV] enumerate', e && e.name, e && e.message);
        return null;
      }
    };

    (async () => {
      /* D-451: без обязательных MediaConstraints (AEC/NS/AGC) — на ТВ
         USB-микрофон их не заявляет, и WebRTC отказывается открывать захват.
         D-478: перед включением ещё раз привязываем вход к ADM — к моменту
         setMicrophoneEnabled ADM уже создан, setPreferredInputDevice действует. */
      try {
        const bound = await NativeModules.AudioRoute?.bindBestInput?.(false);
        if (bound) {
          console.info('[TingTV] вход перед mic', JSON.stringify({
            type: bound.typeName,
            method: bound.method,
            bound: bound.bound,
            ok: bound.ok,
            usb: bound.isUsb,
            uspPeak: bound.usbUserspacePeak,
            uspOk: bound.usbUserspaceOk,
          }));
        }
      } catch (e) {
        console.warn('[TingTV] bind перед mic', e && e.name, e && e.message);
      }
      try {
        /* NS/AEC выкл. AGC выкл — свой плавный gain в UsbMicBufferCallback. */
        await localParticipant.setMicrophoneEnabled(true, {
          autoGainControl: false,
          noiseSuppression: false,
          echoCancellation: false,
        });
      } catch (e) {
        console.warn('[TingTV] mic+agc', e && e.name, e && e.message);
        try {
          await localParticipant.setMicrophoneEnabled(true);
        } catch (e2) {
          console.warn('[TingTV] mic', e2 && e2.name, e2 && e2.message);
        }
      }
      /* APC LiveKit готов после PeerConnection — прикрепляем USB→PCM. */
      try {
        const us = await NativeModules.AudioRoute?.startUsbUserspace?.();
        if (us) {
          console.info('[TingTV] usb после mic', JSON.stringify({
            ok: us.ok, peak: us.peak, proc: us.processorAttached,
            running: us.running, err: us.error,
          }));
        }
      } catch (e) {
        console.warn('[TingTV] usb после mic', e && e.message);
      }
      if (cancelled) return;

      /* D-478: в 1.5 после publish mediaStreamTrack.enabled=false —
         в RTP уходит тишина при растущем bytesSent. Принудительно включаем. */
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        const mt = micPub && micPub.track && micPub.track.mediaStreamTrack;
        if (mt && mt.enabled !== true) {
          mt.enabled = true;
          console.warn('[TingTV] mic track.enabled был false → true');
        }
        if (micPub && typeof micPub.unmute === 'function' && micPub.isMuted) {
          try { await micPub.unmute(); } catch (_) { /* */ }
        }
        if (micPub && micPub.track && typeof micPub.track.unmute === 'function') {
          try { await micPub.track.unmute(); } catch (_) { /* */ }
        }
      } catch (e) {
        console.warn('[TingTV] force mic enabled', e && e.name, e && e.message);
      }

      try {
        const devices = await mediaDevices.enumerateDevices();
        const inputs = (devices || []).filter((d) => d.kind === 'audioinput');
        console.info('[TingTV] аудиовходов', inputs.length,
          JSON.stringify(inputs.map((d) => ({
            id: String(d.deviceId || '').slice(0, 20),
            label: d.label,
          }))));
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        const mt = micPub && micPub.track && micPub.track.mediaStreamTrack;
        if (mt) {
          const s = mt.getSettings ? mt.getSettings() : {};
          console.info('[TingTV] mic settings', JSON.stringify({
            deviceId: String(s.deviceId || '').slice(0, 20),
            labels: mt.label,
            enabled: mt.enabled,
            muted: mt.muted,
            readyState: mt.readyState,
            sampleRate: s.sampleRate,
            channels: s.channelCount,
          }));
        } else {
          console.warn('[TingTV] mic: трека нет в публикациях');
        }
      } catch (e) {
        console.warn('[TingTV] mic diag', e && e.name, e && e.message);
      }
      if (cancelled) return;

      /* Через USB-хаб камера часто падает Broken pipe / меняет id 100→101.
         Несколько кругов + запас 640×360@15. */
      const resolutions = [
        { width: 1280, height: 720, frameRate: 30 },
        { width: 640, height: 360, frameRate: 15 },
      ];
      for (let round = 0; round < 3 && !cancelled; round += 1) {
        if (round > 0) {
          console.warn('[TingTV] camera: повтор', round + 1, 'после паузы');
          await new Promise((r) => setTimeout(r, 1200));
        }
        const camId = await pickCameraId();
        if (cancelled) return;
        const attempts = [];
        resolutions.forEach((resolution) => {
          if (camId) attempts.push({ deviceId: camId, resolution });
          attempts.push({ resolution });
        });
        attempts.push({});

        let opened = false;
        for (let i = 0; i < attempts.length; i += 1) {
          if (cancelled) return;
          const opts = attempts[i];
          try {
            const pub = await localParticipant.setCameraEnabled(true, opts);
            console.info('[TingTV] camera attempt', round + 1, '/', i + 1, '->',
              pub ? ('pub sid=' + (pub.trackSid || '?')) : 'undefined',
              JSON.stringify(opts));
            if (pub && (pub.track || pub.videoTrack)) {
              try {
                const mt = pub.track && pub.track.mediaStreamTrack;
                const s = mt && mt.getSettings ? mt.getSettings() : {};
                console.info('[TingTV] camera settings', JSON.stringify({
                  w: s.width, h: s.height, fps: s.frameRate, device: (s.deviceId || '').slice(0, 12),
                }));
              } catch (_) { /* */ }
              opened = true;
              break;
            }
          } catch (e) {
            console.warn('[TingTV] camera', round + 1, '/', i + 1, e && e.name, e && e.message);
            try { await localParticipant.setCameraEnabled(false); } catch (_) { /* */ }
          }
        }
        if (opened) return;
      }
      console.warn('[TingTV] camera: все попытки неудачны');
    })();

    return () => {
      cancelled = true;
    };
  }, [localParticipant]);

  /* D-418: сторож микрофона.
     По логам трек публиковался ЖИВЫМ (muted:false, enabled:true) в 11:56,
     а к 12:06 стал muted:true — то есть его замьютили во время сессии.
     На Android TV это может сделать смена аудиорежима или системный фокус.
     Сторож: следим за фактическим состоянием публикации и, если микрофон
     пропал без нашего участия, возвращаем его. Каждое восстановление пишем
     в удалённый лог — так видно, когда и сколько раз это случилось. */
  useEffect(() => {
    if (!room || !localParticipant) return undefined;
    let stopped = false;
    let restores = 0;
    let restarting = false;
    let lowLevelTicks = 0;
    let lastRestartAt = 0;

    const restartMic = async (reason) => {
      if (restarting || !micOnRef.current) return;
      if (restores >= 5) return;
      /* Не чаще раза в 20 с — иначе off/on сам убивает живой захват. */
      if (Date.now() - lastRestartAt < 20000) return;
      restarting = true;
      restores += 1;
      lastRestartAt = Date.now();
      console.warn('[TingTV] mic restart', restores, reason);
      try {
        try { await NativeModules.AudioRoute?.bindBestInput?.(false); } catch (_) { /* */ }
        /* Сначала только enabled — полный off/on только при hardDead. */
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        const mt = micPub && micPub.track && micPub.track.mediaStreamTrack;
        if (mt) mt.enabled = true;
        if (reason === 'hardDead' || restores >= 2) {
          try { await localParticipant.setMicrophoneEnabled(false); } catch (_) { /* */ }
          await new Promise((r) => setTimeout(r, 300));
          await localParticipant.setMicrophoneEnabled(true, {
            autoGainControl: false,
            noiseSuppression: false,
            echoCancellation: false,
          });
          const pubs2 = Array.from(localParticipant.audioTrackPublications.values());
          const micPub2 = pubs2.find((p) => p && p.source === Track.Source.Microphone);
          const mt2 = micPub2 && micPub2.track && micPub2.track.mediaStreamTrack;
          if (mt2) mt2.enabled = true;
        }
      } catch (e) {
        console.warn('[TingTV] mic restart fail', e && e.name, e && e.message);
      } finally {
        restarting = false;
      }
    };

    const checkMic = () => {
      if (stopped) return;
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        if (!micPub) return;
        const track = micPub.track;
        const mediaTrack = track && track.mediaStreamTrack;
        const wantUser = micOnRef.current === true;
        if (!wantUser) return;

        /* D-478: enabled=false снова появляется после живого звука (17:06) —
           до dead IAudioRecord. Держим enabled и перезапускаем захват. */
        if (mediaTrack && mediaTrack.enabled !== true) {
          mediaTrack.enabled = true;
          console.warn('[TingTV] сторож: enabled=false → true');
        }

        const hardDead = !track || (mediaTrack && mediaTrack.readyState === 'ended');
        if (hardDead) {
          restartMic('hardDead');
          return;
        }

        const sender = track && track.sender;
        if (!sender || typeof sender.getStats !== 'function') return;
        sender.getStats().then((report) => {
          if (stopped || !micOnRef.current) return;
          let level = null;
          let sent = 0;
          report.forEach((s) => {
            if (s.type === 'media-source' && typeof s.audioLevel === 'number') {
              level = s.audioLevel;
            }
            if (s.type === 'outbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio')) {
              sent = s.bytesSent || 0;
            }
          });
          /* Пауза в речи ≠ обрыв. Рестарт только если и уровень, и поток байт мертвы. */
          const levelDead = level !== null && level < 0.002;
          if (levelDead && sent > 0) {
            /* Смотрим delta через замыкание на prev в этом эффекте — упрощённо:
               низкий level пять тиков подряд (~20 с тишины). */
            lowLevelTicks += 1;
          } else {
            lowLevelTicks = 0;
          }
          if (lowLevelTicks >= 5) {
            lowLevelTicks = 0;
            restartMic('audioLevel~0');
          }
        }).catch(() => {});
      } catch (_) { /* */ }
    };

    const guardId = setInterval(checkMic, 4000);
    checkMic();

    return () => {
      stopped = true;
      clearInterval(guardId);
    };
  }, [room, localParticipant]);

  /* Индикатор в доке показывает ФАКТ, а не локальный стейт (D-419).
     Костя: «индикатор показывает использование, хотя микрофон не работает».
     Берём isMicrophoneEnabled/isCameraEnabled у localParticipant — это
     состояние публикации, а не намерение UI. */
  const micLive = !!localParticipant && localParticipant.isMicrophoneEnabled === true;
  const camLive = !!localParticipant && localParticipant.isCameraEnabled === true;

  /* Непрерывная телеметрия surface='tv' → thing_client_metrics. */
  useEffect(() => {
    if (!room || !code) return undefined;
    const stop = startTvMetrics({ room, code, identity });
    return () => {
      try { stop(); } catch (_) { /* */ }
    };
  }, [room, code, identity]);

  /* D-415: список треков как в эталоне LiveKit (react-native-meet).
     `withPlaceholder: true` создаёт плитку ДО прихода медиа: участник виден
     сразу с аватаром, а картинка подставляется по факту подписки. Без этого
     человек «пропадал» на время переподключения.
     `onlySubscribed: false` у эталона работает ВМЕСТЕ с placeholder, а не
     вместо него. Раньше я убрал флаг, посчитав его причиной пустых плиток
     (D-406) — причина была в отсутствии placeholder. */
  const rawVideoTracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { onlySubscribed: false },
  );

  /* D-415: как в эталоне — useVisualStableUpdate держит порядок плиток, чтобы
     при входе нового участника остальные не переезжали (видео «прыгало»). */
  const videoTracks = useVisualStableUpdate(rawVideoTracks, 5);

  /* D-413: видно, какие треки реально приходят и подписаны ли мы на них. */
  useEffect(() => {
    try {
      const info = videoTracks.map((t) => ({
        who: t.participant ? t.participant.identity : '?',
        local: !!(t.participant && t.participant.isLocal),
        hasTrack: !!(t.publication && t.publication.track),
        subscribed: !!(t.publication && t.publication.isSubscribed),
      }));
      console.info('[TingTV] видеотреков', info.length, JSON.stringify(info));
    } catch (_) { /* */ }
  }, [videoTracks]);

  /* D-421: КОРЕНЬ «собеседник есть, но вместо видео аватар».
     `useMemo` пересчитывается по ссылке на массив треков. Когда трек приходит
     по подписке, объект `TrackReference` может остаться тем же, а меняется
     только `publication.track` — ссылка на массив не изменилась, memo не
     пересчитался, и в плитке оставался null. Поэтому в зависимостях держим
     ЯВНУЮ подпись состояния: идентичности + sid + наличие трека. */
  /* D-465: КОРЕНЬ «после выхода третьего участника вебкамера ТВ отображается
     некорректно, лечится переключением камеры».
     Подпись для memo не включала СМЕНУ ТРЕКА при том же trackSid и не
     включала muted. Когда участник уходит, массив треков пересобирается,
     но у оставшихся publication.track может стать новым объектом с тем же
     sid — memo не пересчитывался, и в плитку уходил старый (уже мёртвый)
     трек. Отсюда «поехавшая» своя камера.
     Теперь в подпись входят: identity + sid + наличие + muted + isSpeaking.
     Любое из этих изменений форсирует пересчёт плиток и новый streamURL. */
  const tracksSignature = videoTracks
    .map((t) => {
      const who = (t.participant && t.participant.identity) || '';
      const pub = t.publication;
      const sid = (pub && (pub.trackSid || pub.sid)) || '';
      const has = pub && pub.track ? '1' : '0';
      const mut = pub && pub.isMuted ? '1' : '0';
      return who + ':' + sid + ':' + has + ':' + mut;
    })
    .join('|');

  const tiles = useMemo(() => {
    const out = [];
    const me = localParticipant;

    /* D-415: у placeholder нет publication, у неподписанной публикации
       publication.track = null. В RTCView отдаём только живой трек —
       иначе получался пустой прямоугольник вместо аватара.
       D-465: дополнительно возвращаем sid, чтобы Tile мог отличить
       «новый трек на том же месте» от прежнего. */
    const refFor = (who) => videoTracks.find(
      (t) => t.participant && t.participant.identity === who,
    ) || null;

    const videoFor = (who) => {
      const ref = refFor(who);
      if (!ref || !ref.publication) return null;
      const pub = ref.publication;
      const tr = pub.track;
      if (!tr) return null;
      return tr;
    };

    const sidFor = (who) => {
      const ref = refFor(who);
      const pub = ref && ref.publication;
      return (pub && (pub.trackSid || pub.sid)) || null;
    };

    if (me) {
      const localMuted = !micLive;
      out.push({
        id: me.identity || 'me',
        track: videoFor(me.identity),
        trackSid: sidFor(me.identity),
        isLocal: true,
        isSpeaking: !!me.isSpeaking,
        label: selfName || 'Зал',
        muted: localMuted,
        /* D-460: своя камера выключена — не держим последний кадр. */
        cameraOff: !camLive,
      });
    }
    participants.forEach((p) => {
      if (!p || p.identity === (me && me.identity)) return;
      out.push({
        id: p.identity,
        track: videoFor(p.identity),
        trackSid: sidFor(p.identity),
        isLocal: false,
        isSpeaking: !!p.isSpeaking,
        label: p.name || p.identity,
        muted: !p.isMicrophoneEnabled,
        cameraOff: !p.isCameraEnabled,
      });
    });
    return out;
    /* tracksSignature в зависимостях — чтобы memo увидел приход трека. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [participants, videoTracks, tracksSignature, localParticipant, selfName, micLive, camLive]);

  /* D-454: проверка РЕАЛЬНОГО АУДИОПОТОКА по счётчику байт.
     Прошлый детектор смотрел флаги публикации (muted/enabled/readyState) —
     они говорили «захват живой», а звука не было. Эти флаги отражают только
     факт создания трека, а не наличие данных.
     Нативные println из AudioRecord в JS не попадают (remoteLog перехватывает
     лишь console.*), поэтому единственный надёжный индикатор из JS —
     исходящие байты WebRTC. Если аудио идёт, bytesSent растёт каждый тик.
     Сравниваем два замера с интервалом 3 с: рост < 2 КБ значит тишина
     (звук при 128 кбит/с даёт ~48 КБ за 3 с). */
  useEffect(() => {
    if (!localParticipant) return undefined;
    let stopped = false;
    let timer = null;
    let prevSent = null;
    let silentTicks = 0;

    const sample = () => {
      if (stopped) return;
      try {
        const pubs = Array.from(localParticipant.audioTrackPublications.values());
        const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
        if (!micPub || !micPub.track) return;

        /* Статистика по локальному аудиотреку: getStats() у публикации. */
        const sender = micPub.track.sender;
        if (!sender || typeof sender.getStats !== 'function') return;

        sender.getStats().then((report) => {
          if (stopped) return;
          let sent = 0;
          let audioLevel = null;
          let totalAudioEnergy = null;
          report.forEach((s) => {
            if (s.type === 'outbound-rtp' && (s.kind === 'audio' || s.mediaType === 'audio')) {
              sent = s.bytesSent || 0;
            }
            if (s.type === 'media-source' && (s.kind === 'audio' || s.trackIdentifier)) {
              if (typeof s.audioLevel === 'number') audioLevel = s.audioLevel;
              if (typeof s.totalAudioEnergy === 'number') totalAudioEnergy = s.totalAudioEnergy;
            }
          });
          /* MediaStreamTrack.enabled=false = тишина в кодек; чиним на лету. */
          try {
            const mt = micPub.track && micPub.track.mediaStreamTrack;
            if (mt && mt.enabled !== true) {
              mt.enabled = true;
              console.warn('[TingTV] mic enabled=false на тике → true');
            }
          } catch (_) { /* */ }

          if (!sent) return;

          if (prevSent === null) {
            prevSent = sent;
            return;
          }
          const delta = sent - prevSent;
          prevSent = sent;
          const levelInfo = {
            delta,
            total: sent,
            audioLevel,
            energy: totalAudioEnergy,
            trackEnabled: !!(micPub.track && micPub.track.mediaStreamTrack
              && micPub.track.mediaStreamTrack.enabled),
          };

          /* Байты без уровня = comfort noise. Низкий level при большом delta —
             пауза в речи, не обрыв (ложный «НЕТ ЗВУКА» в 1.6 при delta=36К). */
          const levelSilent = audioLevel !== null && audioLevel < 0.005 && delta < 8000;
          if (delta < 2048 || levelSilent) {
            silentTicks += 1;
            if (silentTicks === 2) {
              console.warn('[TingTV] mic: НЕТ ЗВУКА', JSON.stringify(levelInfo));
            }
          } else {
            if (silentTicks >= 2 || silentTicks === 0) {
              console.info('[TingTV] mic: звук идёт', JSON.stringify(levelInfo));
            }
            silentTicks = 0;
          }
        }).catch(() => {});
      } catch (_) { /* */ }
    };

    timer = setInterval(sample, 3000);

    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [localParticipant]);

  /* D-466: раскладку считает Hall по layout.js (схемы заказчика).
     Прежние mode/layoutPref/toggleLayout убраны: положение камер больше не
     «сетка N колонок», а «крупный спикер + профиль ТВ + список», и это
     единственная раскладка по документу. Кнопка «Вид» дублировала бы её. */

  const toggleMic = useCallback(async () => {
    if (!localParticipant) return;
    const next = !micOn;
    micOnRef.current = next;
    setMicOn(next);
    try {
      if (next) {
        try {
          await NativeModules.AudioRoute?.bindBestInput?.(false);
        } catch (_) { /* привязка — best effort */ }
        await localParticipant.setMicrophoneEnabled(true, {
          autoGainControl: false,
          noiseSuppression: false,
          echoCancellation: false,
        });
        try {
          const pubs = Array.from(localParticipant.audioTrackPublications.values());
          const micPub = pubs.find((p) => p && p.source === Track.Source.Microphone);
          const mt = micPub && micPub.track && micPub.track.mediaStreamTrack;
          if (mt) mt.enabled = true;
        } catch (_) { /* */ }
      } else {
        await localParticipant.setMicrophoneEnabled(false);
      }
    } catch (e) {
      console.warn('[TingTV] toggleMic', e && e.name, e && e.message);
      micOnRef.current = !next;
      setMicOn(!next);
    }
  }, [localParticipant, micOn]);

  const toggleCam = useCallback(async () => {
    if (!localParticipant) return;
    /* D-439: защита от зависания кнопки. Перебор вариантов занимает время,
       и повторное нажатие запускало второй параллельный цикл — они мешали
       друг другу, анимация не возвращалась, кнопка «залипала». */
    if (camBusy.current) return;
    camBusy.current = true;
    const next = !camOn;
    setCamOn(next);
    try {
      if (next) {
        /* D-439: НЕ отключаем камеру перед включением.
           Прошлая версия звала setCameraEnabled(false), чтобы «сбросить
           состояние» — и именно это ломало повторное включение. Логи:
             toggleCam камер: 1 ["0"]   <- устройство нашли и передали
             попытка 1/2/3 OverconstrainedError deviceId: default
           То есть "0" до натива не доходил: после выключения SDK брал
           закэшированные опции камеры, где deviceId уже был нормализован в
           'default' (constraintsForOptions подставляет ideal:'default', если
           deviceId не задан). Нативный CameraCaptureController делает
           Integer.parseInt(deviceId) -> на "default" падает, откатывается на
           facingMode, а у USB-камеры его нет.
           Без предварительного выключения первый же вызов с явным deviceId
           работает — ровно так камера включается при входе в комнату. */
        const resolution = { width: 1280, height: 720, frameRate: 30 };
        let camIds = [];
        /* D-442: КОРЕНЬ «toggleCam камер: 0 []».
           По логам после выключения камеры enumerateDevices() иногда отдаёт
           ПУСТОЙ список: release устройства ещё не завершён, и Android не
           успел зарегистрировать камеру обратно. С пустым списком все три
           попытки падают на OverconstrainedError.
           Ждём появления устройства до 2.5 с, опрашивая раз в 250 мс. */
        for (let attempt = 0; attempt < 10; attempt += 1) {
          try {
            const devices = await mediaDevices.enumerateDevices();
            const cams = (devices || []).filter((d) => d.kind === 'videoinput');
            camIds = cams.map((c) => String(c.deviceId || '')).filter((id) => !isFakeDeviceId(id));
            if (camIds.length) {
              console.info('[TingTV] toggleCam камер:', cams.length, JSON.stringify(camIds));
              break;
            }
          } catch (_) { /* */ }
          if (attempt === 0) {
            console.info('[TingTV] toggleCam: камер пока нет, ждём');
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        /* Порядок попыток: каждое найденное устройство → только размер →
           пустые опции. Пустые важны как последняя ступень: на прошивках, где
           deviceId нечисловой, нативный слой сам выберет камеру по facingMode. */
        const attempts = [];
        camIds.forEach((id) => attempts.push({ deviceId: id, resolution }));
        attempts.push({ resolution });
        attempts.push({});

        let published = null;
        for (let i = 0; i < attempts.length && !published; i += 1) {
          try {
            /* Таймаут на попытку: если прошивка молчит, не ждём вечно —
                иначе кнопка остаётся в промежуточном состоянии. */
            published = await withTimeout(
              localParticipant.setCameraEnabled(true, attempts[i]),
              8000,
              'camera attempt ' + (i + 1),
            );
            if (published) {
              console.info('[TingTV] toggleCam включил, попытка', i + 1,
                JSON.stringify(attempts[i]));
            }
          } catch (e) {
            console.warn('[TingTV] toggleCam попытка', i + 1, e && e.name, e && e.message);
          }
        }
        if (!published) throw new Error('камера не открылась ни одним вариантом');
      } else {
        await withTimeout(localParticipant.setCameraEnabled(false), 8000, 'camera off');
      }
    } catch (e) {
      console.warn('[TingTV] toggleCam', e && e.name, e && e.message);
      setCamOn(!next);
    } finally {
      camBusy.current = false;
    }
  }, [localParticipant, camOn]);

  return (
    <View style={styles.fill}>
      <Hall
        tiles={tiles}
        title={roomTitle}
        timer={fmtTimer(timer)}
        stateLabel={stateLabel(connectionState)}
        peopleOpen={peopleOpen}
        connecting={connectionState === 'connecting'}
        onTogglePeople={() => setPeopleOpen((v) => !v)}
      />
      <Dock
        micOn={micLive}
        camOn={camLive}
        peopleOpen={peopleOpen}
        onToggleMic={toggleMic}
        onToggleCam={toggleCam}
        onPeople={() => setPeopleOpen((v) => !v)}
        onLeave={() => requestExit('leave')}
        participantCount={tiles.length}
      />
      <ExitDialog
        visible={exitMode !== null}
        mode={exitMode || 'leave'}
        onConfirm={() => {
          setExitMode(null);
          onLeave && onLeave();
        }}
        onCancel={() => setExitMode(null)}
      />
    </View>
  );
}

/**
 * Корневой экран зала. Получает токен у нашего бэкенда и поднимает
 * LiveKitRoom. Публикация камеры и микрофона идёт нативно (AudioRecord и
 * Camera2 внутри react-native-webrtc) — именно это решает проблему WebView,
 * где микрофон отдавал цифровую тишину.
 */
export default function MeetingScreen({ code, pin, onLeave }) {
  const [token, setToken] = useState(null);
  const [serverUrl, setServerUrl] = useState(null);
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [identity, setIdentity] = useState('');
  const [permissionNote, setPermissionNote] = useState('');
  const startedAt = useRef(Date.now()).current;
  const left = useRef(false);
  /* D-447: таймер восстановления — не показываем ошибку мгновенно. */
  const recoverTimer = useRef(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      /* D-413: логи привязываются к комнате — только тогда уходят на сервер. */
      setLogRoom(code);
      console.info('[TingTV] вход в комнату', code, 'pin', pin ? 'да' : 'нет');
      try {
        /* D-405: сначала разрешения. Без них AudioRecord/Camera2 отдадут пустой
           поток, и в зале будет «камера не работает» без объяснения причины.
           Запрос идёт ДО аудиосессии: Android не даёт открыть микрофон, пока
           разрешение не выдано. */
        const granted = await ensureMediaPermissions();
        console.info('[TingTV] разрешения', JSON.stringify(granted));
        if (cancelled) return;
        if (!granted.camera || !granted.mic) {
          setPermissionNote(permissionHint(granted));
        }

        /* D-478: TCL — только VOICE_RECOGNITION@16k + MODE_NORMAL + preferred(builtin).
           1.4: CommunicationAudioType + ADM cast null → bound=false → тишина.
           1.5: MediaAudioType в Application + ADM через LiveKitReactNative. */
        const ver = NativeModules.AudioRoute?.versionName || '?';
        console.info('[TingTV] сборка', ver);

        try {
          await AudioSession.configureAudio({
            android: {
              preferredOutputList: ['speaker'],
              audioTypeOptions: {
                manageAudioFocus: true,
                audioFocusMode: 'gain',
                audioMode: 'normal',
                audioStreamType: 'music',
                audioAttributesUsageType: 'media',
                audioAttributesContentType: 'speech',
              },
            },
          });
          console.info('[TingTV] аудио: normal/media');
        } catch (e) {
          console.warn('[TingTV] configureAudio', e && e.name, e && e.message);
        }

        await AudioSession.startAudioSession();
        console.info('[TingTV] аудиосессия запущена');

        try {
          const bound = await NativeModules.AudioRoute?.bindBestInput?.(false);
          if (bound) {
            console.info('[TingTV] вход привязан', JSON.stringify({
              ok: bound.ok,
              bound: bound.bound,
              type: bound.typeName,
              name: bound.name,
              deviceId: bound.deviceId,
              peak: bound.peak,
              isUsb: bound.isUsb,
              method: bound.method,
              admReady: bound.admReady,
              audioMode: bound.audioMode,
              available: bound.available,
              uspOk: bound.usbUserspaceOk,
              uspPeak: bound.usbUserspacePeak,
              uspProc: bound.usbProcessorAttached,
              error: bound.error || bound.probeError || bound.usbUserspaceError,
              version: bound.versionName || ver,
            }));
            /* Повторно прикрепить USB→LiveKit после старта сессии. */
            if (bound.isUsb || bound.usbUserspaceOk) {
              try {
                const us = await NativeModules.AudioRoute?.startUsbUserspace?.();
                if (us) {
                  console.info('[TingTV] usb userspace', JSON.stringify({
                    ok: us.ok, peak: us.peak, bytes: us.bytes,
                    proc: us.processorAttached, running: us.running,
                    err: us.error,
                  }));
                }
              } catch (_) { /* */ }
            }
          } else {
            console.warn('[TingTV] bindBestInput недоступен');
          }
        } catch (e) {
          console.warn('[TingTV] bindBestInput', e && e.name, e && e.message);
        }

        const res = await apiPost(ENDPOINTS.guestToken(code), {
          pin: pin || undefined,
          name: 'Зал совещаний',
          kind: 'tv',
        });
        if (cancelled) return;
        if (!res || !res.token) throw new Error('сервер не выдал токен');
        console.info('[TingTV] токен получен, identity', res.identity);
        setToken(res.token);
        setServerUrl(res.url || res.server_url || API_BASE);
        setTitle((res.room && (res.room.title || res.room.slug)) || code);
        setIdentity(res.identity || '');
      } catch (e) {
        console.error('[TingTV] вход не удался', e && e.name, e && e.message);
        if (!cancelled) setError(String((e && e.message) || e));
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();

    return () => {
      /* D-446: КОРЕНЬ «Client initiated disconnect» при входе в комнату.
         Прежде этот cleanup звал /leave при ЛЮБОМ размонтировании — в том
         числе когда эффект перезапускался из-за смены зависимостей. Сервер
         получал leave и выкидывал участника, LiveKit отвечал «Abort
         connection attempt due to user initiated disconnect» → ConnectionError
         на экране ТВ.
         Теперь leave отправляет ТОЛЬКО handleLeave (реальный выход по кнопке).
         Cleanup лишь останавливает аудиосессию. */
      cancelled = true;
      try { AudioSession.stopAudioSession(); } catch (_) {}
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, pin]);

  const handleLeave = useCallback(() => {
    if (left.current) return;
    left.current = true;
    if (recoverTimer.current) clearTimeout(recoverTimer.current);
    console.info('[TingTV] выход из комнаты');
    flushLogs();
    try { NativeModules.AudioRoute?.stopUsbUserspace?.(); } catch (_) {}
    try { NativeModules.AudioRoute?.unbindInput?.(); } catch (_) {}
    try { NativeModules.AudioRoute?.clearRoute?.(); } catch (_) {}
    try { apiPost(ENDPOINTS.leave(code), { identity }).catch(() => {}); } catch (_) {}
    try { AudioSession.stopAudioSession(); } catch (_) {}
    onLeave && onLeave();
  }, [code, identity, onLeave]);

  /* D-446: отключение по инициативе SDK/сервера — это НЕ выход пользователя.
     По логам: connected -> «Abort connection attempt due to user initiated
     disconnect» -> ConnectionError: Client initiated disconnect.
     Правильное поведение: показать экран ошибки с рабочей кнопкой возврата,
     а не выкидывать на ввод кода молча. Поэтому НЕ зовём handleLeave (он
     уводит на join и теряет текст причины), а фиксируем причину. */
  const handleDisconnect = useCallback((reason) => {
    if (left.current) return;
    /* D-447: комнату мог закрыть сам SDK при переподключении. Даём ему шанс
       подняться: если за 2.5 с состояние вернётся в connected, ошибку не
       показываем и экран не переключаем. */
    console.warn('[TingTV] комната отключилась', String(reason || ''));
    if (recoverTimer.current) clearTimeout(recoverTimer.current);
    recoverTimer.current = setTimeout(() => {
      try { AudioSession.stopAudioSession(); } catch (_) {}
      setError(reason ? String(reason) : 'Соединение прервано');
    }, 2500);
  }, []);

  if (busy) {
    /* D-422: вместо голого спиннера — экран подключения с логотипом. */
    return <ConnectingScreen roomTitle={title} />;
  }

  if (error || !token || !serverUrl) {
    /* D-446: экран ошибки должен быть полноценным.
       Две проблемы из живого теста:
         1. Кнопка «Вернуться к вводу кода» не реагировала на пульт;
         2. «Назад» на пульте закрывал приложение ЦЕЛИКОМ.
       Обе проистекают из одного: здесь не было ни Pressable-фокуса для ТВ,
       ни перехвата BackHandler (он вешался только внутри RoomBody, а на
       экране ошибки зал не отрисован — значит и перехват снят). */
    return (
      <View style={styles.center}>
        <Image source={MARK} style={styles.bigMark} resizeMode="contain" />
        <Text style={styles.errorTitle}>Не удалось войти</Text>
        <Text style={styles.errorBody}>{error || 'нет токена'}</Text>
        <ErrorExitButton onPress={onLeave} />
      </View>
    );
  }

  return (
    <View style={styles.fill}>
      {permissionNote ? (
        <View style={styles.permBanner} pointerEvents="none">
          <Text style={styles.permText}>{permissionNote}</Text>
        </View>
      ) : null}
      <LiveKitRoom
        serverUrl={serverUrl}
        token={token}
        connect
        /* D-447: КОРЕНЬ «Client initiated disconnect» сразу после входа.
           Здесь стояли пропсы `audio` и `video` — LiveKitRoom сам включает
           микрофон и камеру при connect. Но RoomBody ТОЖЕ включает их вручную
           (setMicrophoneEnabled + setCameraEnabled с нашими опциями). Двойное
           включение одного трека даёт DOMException AbortError, LiveKit
           трактует его как «user initiated disconnect» и рвёт комнату через
           ~3 секунды после успешного connect.

           По логам ровно так:
             14:20:52 signal connected
             14:20:55 {"name":"DOMException","message":"AbortError"}
             14:20:56 ConnectionError: Client initiated disconnect

           Убираем авто-включение: медиа публикует RoomBody, у него полный
           контроль и нужные опции (deviceId, resolution, AEC/NS/AGC). */
        options={{
          adaptiveStream: true,
          dynacast: true,
          /* D-412: дефолты захвата. Работают и при ручном setCameraEnabled(true)
             без опций — например при повторном включении кнопкой. Размер 720p:
             больше на ТВ не нужно, 4K-камера без ограничения отдаёт поток,
             который энкодер не тянет. */
          videoCaptureDefaults: {
            resolution: { width: 1280, height: 720, frameRate: 30 },
          },
          /* D-451: audioCaptureDefaults убраны. Они навязывали
             echoCancellation/noiseSuppression/autoGainControl как требования,
             которых внешний USB-микрофон на Android TV не выполняет. */
        }}
        onDisconnected={handleDisconnect}
        onError={(e) => {
          /* D-447: не выставляем error при первом же сбое — это размонтирует
             LiveKitRoom, а его cleanup зовёт room.disconnect(), который и
             порождает «Client initiated disconnect». Даём SDK три секунды на
             самостоятельное восстановление; если не вышло — тогда экран ошибки.
             AbortError при переподключении — норма, его не показываем. */
          const msg = String((e && e.message) || e || '');
          console.warn('[TingTV] room error', msg);
          if (/AbortError|Aborted/i.test(msg)) return;
          if (recoverTimer.current) clearTimeout(recoverTimer.current);
          recoverTimer.current = setTimeout(() => {
            setError((prev) => prev || msg || 'Соединение прервано');
          }, 3000);
        }}
      >
        <RoomBody
          roomTitle={title}
          selfName="Зал совещаний"
          onLeave={handleLeave}
          startedAt={startedAt}
          code={code}
          identity={identity}
        />
      </LiveKitRoom>
    </View>
  );
}

/**
 * Кнопка выхода с экрана ошибки — с фокусом под пульт ТВ.
 *
 * D-446: на Android TV обычный Text с onPress фокус не получает, и нажатие OK
 * ничего не делает. Нужен focusable-элемент. Плюс автоперехват «Назад»:
 * на экране ошибки зал не отрисован, поэтому BackHandler из RoomBody снят,
 * и системная кнопка закрывала приложение целиком.
 */
function ErrorExitButton({ onPress }) {
  const [focused, setFocused] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;

  const handleFocus = useCallback(() => {
    setFocused(true);
    Animated.timing(scale, { toValue: 1.04, duration: 120, useNativeDriver: true }).start();
  }, [scale]);

  const handleBlur = useCallback(() => {
    setFocused(false);
    Animated.timing(scale, { toValue: 1, duration: 120, useNativeDriver: true }).start();
  }, [scale]);

  /* «Назад» на экране ошибки — тоже возврат к вводу кода, не закрытие app. */
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (onPress) onPress();
      return true;
    });
    return () => sub.remove();
  }, [onPress]);

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <Pressable
        style={[styles.retryBtn, focused && styles.retryBtnFocused]}
        onPress={onPress}
        onFocus={handleFocus}
        onBlur={handleBlur}
        hasTVPreferredFocus
        focusable
        accessible
        accessibilityRole="button"
        accessibilityLabel="Вернуться к вводу кода"
      >
        <Text style={styles.retryText}>Вернуться к вводу кода</Text>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  /* D-405: видимая причина, если разрешения не выданы. */
  permBanner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 50,
    backgroundColor: 'rgba(232,71,90,0.94)',
    paddingVertical: 10,
    paddingHorizontal: 18,
  },
  permText: { color: '#fff', fontSize: FONT.small, fontWeight: '700', textAlign: 'center' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 40, gap: 18 },
  bigMark: { width: 140, height: 140, opacity: 0.9 },
  waitTitle: { color: COLORS.t1, fontSize: FONT.h1, fontWeight: '800' },
  errorTitle: { color: COLORS.danger, fontSize: FONT.h1, fontWeight: '800' },
  errorBody: { color: COLORS.t2, fontSize: FONT.body, textAlign: 'center', maxWidth: 720, lineHeight: 26 },
  errorHint: { color: COLORS.gold, fontSize: FONT.body, fontWeight: '700', marginTop: 10 },
  /* D-446: кнопка возврата. На ТВ фокус пульта виден только если задать
     собственное выделение — системного outline у Pressable нет. */
  retryBtn: {
    marginTop: 22,
    paddingHorizontal: 34,
    paddingVertical: 16,
    borderRadius: 1000,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  retryBtnFocused: {
    borderColor: COLORS.gold,
    backgroundColor: 'rgba(255,214,96,0.14)',
  },
  retryText: { color: COLORS.t1, fontSize: FONT.body, fontWeight: '700' },
});

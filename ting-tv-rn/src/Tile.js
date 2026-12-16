import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { RTCView } from '@livekit/react-native-webrtc';
import { COLORS, FONT, RADIUS, textShadow } from './theme';
import { MicOff } from './icons';

/* Палитра аватаров — как .ting-avatar.tone-N на десктопе
   (public/assets/css/ting.css:594). Одинаковый участник получает
   один и тот же тон по стабильному хешу от identity, чтобы цвет
   не прыгал между перерисовками. */
const AVATAR_TONES = [
  ['#6a8cff', '#3a4f9a'],
  ['#5ad4a8', '#2a7a5c'],
  ['#e8a35a', '#9a5a28'],
  ['#c07cff', '#5a3a8a'],
  ['#5ab8e8', '#2a5a7a'],
  ['#e86a8a', '#8a2a45'],
];

function toneFor(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) % 100000;
  }
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

function initials(label) {
  const words = String(label || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * Плитка участника.
 *
 * Требования зала: кадр 16:9 без обрезки (objectFit contain), подпись читается
 * на любой картинке, речь видна с трёх метров, выключенный микрофон заметен
 * сразу. Тени и блюр не используем — они пересчитываются на каждом кадре
 * видео и роняют FPS на телеке.
 */
export default function Tile({ stall, isSpeaking, label, muted, cameraOff, isLocal, size, zOrder, participantId, showVideo = true }) {

  /* D-432: КОРЕНЬ «на ТВ не видно ни себя, ни собеседника».
     RTCView ждёт streamURL = reactTag МЕДИАПОТОКА (MediaStream._reactTag),
     а код брал его у ТРЕКА: stall.mediaStreamTrack.toURL(). У MediaStreamTrack
     метода toURL() вообще нет — он есть только у MediaStream
     (@livekit/react-native-webrtc/src/MediaStream.ts:152).
     Значит streamURL всегда был null, RTCView не монтировался вовсе, и вместо
     видео показывался аватар — при том что трек публиковался и собеседники
     его видели (по логам: hasTrack:true, subscribed:true).
     Штатный @livekit/react-native VideoTrack делает ровно это же:
     streamURL: mediaStream?.toURL() — берём поток, а не трек. */
  /* D-449: КОРЕНЬ «камера включается, но картинка на ТВ не возвращается».
     Две причины, обе про то, что RTCView не пересоздаётся:
       1. useMemo зависел от объекта stall. При повторном включении камеры
          LiveKit отдаёт НОВЫЙ трек, но объект TrackReference может остаться
          прежним — ссылка не изменилась, memo не пересчитался, streamURL
          остался старым. Нативный WebRTCView.setStreamURL делает ранний
          return, если строка та же (Objects.equals), поэтому старый videotrack
          и оставался.
       2. Даже при новом streamURL SurfaceView не всегда перерисовывается,
          если reactTag не сменился: нативный слой держит прежний videoTrack.
     Лечим: считаем поток заново на каждом рендере (операция дешёвая — это
     чтение поля), и добавляем key у RTCView, чтобы React пересоздал
     нативную вьюху при смене потока. */
  const streamURL = (() => {
    if (!stall) return null;
    const ms = stall.mediaStream;
    if (!ms) {
      /* Старые сборки SDK отдают поток отдельным полем — не падаем на этом. */
      const legacy = stall.mediaStreamTrack && stall.mediaStreamTrack.mediaStream;
      if (legacy && legacy.toURL) {
        try { return legacy.toURL() || null; } catch (_) { return null; }
      }
      return null;
    }
    try {
      const url = ms.toURL ? ms.toURL() : null;
      return url || null;
    } catch (_) {
      return null;
    }
  })();

  /* D-417: КОРЕНЬ «камера работает, а на ТВ её не видно».
     Нативная реализация (WebRTCView.java): zOrder 0 — SurfaceView ПОД окном,
     1 — media overlay НАД окном, 2 — поверх всего. При zOrder={0} видео
     уходило под непрозрачную подложку плитки: поток шёл, собеседники видели,
     а на телевизоре был пустой прямоугольник.
     Теперь 1 (media overlay). Побочный эффект: SurfaceView рисуется поверх
     React Native UI, поэтому подпись нельзя держать НА видео — она уходит
     в отдельную полосу под ним (см. styles.tile). */
   const videoZ = typeof zOrder === 'number' ? zOrder + 2 : 3;

  /* D-460: КОРЕНЬ «на ТВ при выключении камеры кадр зависает».
     Нативный cleanSurfaceViewRenderer() вызывается ТОЛЬКО когда videoTrack
     становится null. При выключении камеры трек остаётся подписанным с
     muted:true — рендерер продолжает держать последний кадр, и на экране
     застывает картинка вместо аватара.
     Лечим на стороне JS: если камера выключена, RTCView не монтируем вовсе.
     Плюс key по streamURL гарантирует пересоздание нативной вьюхи. */
  const hasVideo = !!streamURL && showVideo && !cameraOff;

  const [toneA, toneB] = toneFor(participantId || label);

  return (
    <View
      style={[
        styles.tile,
        /* D-403: размер приходит от Hall (расчёт от реальных пикселей сцены).
           Без него плитка была flex:1 + aspectRatio и сетка вылезала за экран. */
        size ? { width: size.width, height: size.height } : styles.tileAuto,
        isSpeaking && styles.speaking,
      ]}
    >
      <View style={styles.videoWrap}>
        {hasVideo ? (
          <RTCView
            key={streamURL}
            streamURL={streamURL}
            style={styles.video}
            objectFit="cover"
            /* D-441: на ТВ НЕ зеркалим. Зеркало нужно для фронтальной камеры
               телефона/ноутбука, где человек привык видеть себя как в зеркале.
               На телевизоре внешняя USB-камера смотрит на зал, и отражение
               только путает: надписи и жесты читаются наоборот. */
            mirror={false}
            zOrder={videoZ}
          />
        ) : (
          <View style={[styles.empty, { backgroundColor: COLORS.panelHi }]}>
            <View style={[styles.avatar, { backgroundColor: toneA }]}>
              <View style={[styles.avatarTint, { backgroundColor: toneB }]} />
              <Text style={styles.avatarText}>{initials(label)}</Text>
            </View>
          </View>
        )}

        {/* D-424: рамка активного спикера. Отдельным слоем, а не border
            у плитки: рамка не должна менять размеры и дёргать вёрстку. */}
        {isSpeaking ? <View style={styles.speakingRing} pointerEvents="none" /> : null}

        {/* D-461: никнейм ПОВЕРХ видео, как в макете заказчика.
            Плашка 80% непрозрачности (rgba .8) в левом нижнем углу.
            Раньше подпись жила в отдельной полосе под кадром — она съедала
            высоту, из-за чего камеры получались мелкими.
            Теперь это возможно, потому что рендерер переведён с SurfaceView
            на TextureView (патч WebRTCView: textureView=true) — он рисуется
            под React Native UI, и оверлеи ложатся на видео. */}
        <View style={styles.overlayBar} pointerEvents="none">
          <View style={styles.namePill}>
            <Text style={styles.name} numberOfLines={1}>{label || 'Участник'}</Text>
          </View>
          {muted ? (
            <View style={styles.mutePill}>
              <MicOff size={15} color={COLORS.danger} />
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  tile: {
    minWidth: 120,
    backgroundColor: COLORS.panelSolid,
    borderRadius: RADIUS.lg,
    borderWidth: 2,
    borderColor: 'transparent',
    overflow: 'hidden',
    margin: 4,
  },
  tileAuto: { flex: 1, aspectRatio: 16 / 9 },
  videoWrap: { flex: 1, backgroundColor: '#000', overflow: 'hidden' },
  /* Индикатор речи — отдельный слой поверх видео, как ::after у Телемоста.
     Рамка не участвует в раскладке, поэтому не дёргает размеры. */
  speaking: { borderColor: COLORS.gold },
  speakingRing: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    borderRadius: RADIUS.md,
    borderWidth: 4,
    borderColor: COLORS.gold,
  },
  video: { flex: 1, backgroundColor: '#000' },

  /* D-460: аватар вместо застывшего кадра. Инициалы на градиенте по tone-N,
     как .ting-avatar на десктопе. Градиент имитируем двумя слоями: базовый
     цвет и полупрозрачный второй сверху по диагонали. */
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: {
    width: 96,
    height: 96,
    borderRadius: 48,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatarTint: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    opacity: 0.55,
  },
  avatarText: {
    color: 'rgba(255,255,255,0.92)',
    fontSize: FONT.h2,
    fontWeight: '800',
    letterSpacing: 1,
  },

  /* D-461: никнейм поверх видео. Плашка 80% непрозрачности в левом нижнем
     углу кадра, как в макете. */
  overlayBar: {
    position: 'absolute',
    left: 10,
    bottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    maxWidth: '82%',
  },
  namePill: {
    backgroundColor: 'rgba(6,8,12,0.80)',
    borderRadius: RADIUS.xs,
    paddingHorizontal: 10,
    paddingVertical: 6,
    maxWidth: '100%',
  },
  name: { color: COLORS.t1, fontSize: FONT.small, fontWeight: '700', ...textShadow },
  mutePill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(6,8,12,0.80)',
    borderRadius: RADIUS.xs,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
});

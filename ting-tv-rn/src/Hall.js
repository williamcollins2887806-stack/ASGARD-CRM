import React, { useCallback, useMemo, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, LinearGradient, Stop, Rect } from 'react-native-svg';
import Tile from './Tile';
import { COLORS, FONT, RADIUS, WEIGHT, textShadow } from './theme';
import { layoutFor, geometryFor, pickSpeaker } from './layout';
import { People } from './icons';

const MARK = require('./assets/asgard-logo.png');

/* Отступы сцены — единый источник истины и для стилей, и для расчёта плитки.
   D-462: STAGE_PAD_BOTTOM уменьшен с 112 до 88 вместе с доком, чтобы камеры
   стали крупнее (замечание заказчика: док съедал слишком много места). */
const STAGE_PAD_TOP = 64;
const STAGE_PAD_BOTTOM = 88;
const STAGE_PAD_SIDE = 12;
const TILE_GAP = 8;

/**
 * Верхняя панель зала: логотип, название комнаты, таймер, счётчик участников.
 *
 * Скрим сверху — не декор: под панелью может оказаться любая картинка, и без
 * затемнения текст перестаёт читаться. У Телемоста ровно тот же приём
 * (градиентные скримы rgba(0,0,0,.5) под подписями).
 */
function TopBar({ title, timer, count, stateLabel, onCountPress, countFocused, setCountFocused }) {
  return (
    <View style={styles.topWrap} pointerEvents="box-none">
      <Svg style={StyleSheet.absoluteFill} width="100%" height="100%" pointerEvents="none">
        <Defs>
          <LinearGradient id="topScrim" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor="#000000" stopOpacity="0.62" />
            <Stop offset="0.7" stopColor="#000000" stopOpacity="0.22" />
            <Stop offset="1" stopColor="#000000" stopOpacity="0" />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#topScrim)" />
      </Svg>

      <View style={styles.topLeft} pointerEvents="none">
        <Image source={MARK} style={styles.topMark} resizeMode="contain" />
        <View style={styles.topTextCol}>
          <Text style={styles.topTitle} numberOfLines={1}>{title || 'Тинг'}</Text>
          <View style={styles.topMetaRow}>
            <Text style={styles.topTimer}>{timer || '00:00'}</Text>
            {stateLabel ? (
              <>
                <View style={styles.dotSep} />
                <Text style={styles.topMeta}>{stateLabel}</Text>
              </>
            ) : null}
          </View>
        </View>
      </View>

      {/* D-463: счётчик участников в углу стал АКТИВНОЙ кнопкой (замечание
          заказчика: «она должна стать активной и при её нажатии должен
          вызываться список участников»). Раньше был View с
          pointerEvents="none" — по пульту не работал. */}
      <View style={styles.topRight}>
        <Pressable
          accessible
          accessibilityRole="button"
          accessibilityLabel={`Участники: ${count}. Открыть список`}
          focusable
          onPress={onCountPress}
          onFocus={() => setCountFocused && setCountFocused(true)}
          onBlur={() => setCountFocused && setCountFocused(false)}
          style={[styles.countPill, countFocused && styles.countPillFocused]}
        >
          <People size={20} color={COLORS.t1} />
          <Text style={styles.countText}>{count}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Правая панель участников: открывается по кнопке дока. */
export function PeopleDrawer({ tiles }) {
  return (
    <View style={styles.drawer}>
      <Text style={styles.drawerTitle}>Участники</Text>
      {tiles.map((t) => (
        <View key={t.id} style={styles.drawerRow}>
          <Image source={MARK} style={styles.drawerMark} resizeMode="contain" />
          <Text style={styles.drawerName} numberOfLines={1}>{t.label || 'Участник'}</Text>
          {t.muted ? <Text style={styles.drawerMuted}>выкл</Text> : null}
        </View>
      ))}
    </View>
  );
}

/* D-461: полоса подписи под видео УБРАНА. Никнейм теперь лежит поверх кадра
   (см. Tile.js, styles.overlayBar), поэтому TILE_BAR_H больше не нужен:
   плитка = ровно область видео 16:9. */

/**
 * Сцена зала. Раскладка по схемам заказчика (см. layout.js).
 *
 * D-403: раньше плитка была flex:1 + aspectRatio 16/9. В строке с flex:1
 * ширина бралась из flex, а высота — из аспекта, и сетка вылезала за экран:
 * на 50" (1080p) нижние ряды и док уходили за границу, «много не входит».
 * Теперь размер плитки считается от РЕАЛЬНЫХ размеров сцены (onLayout):
 * 16:9 вписывается и по ширине, и по высоте, остаётся запас под док.
 */
export default function Hall({ tiles, title, timer, stateLabel, peopleOpen, connecting, onTogglePeople }) {
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [countFocused, setCountFocused] = useState(false);

  const onLayout = useCallback((e) => {
    const { width, height } = e.nativeEvent.layout;
    setBox((prev) => (Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
      ? prev
      : { width, height }));
  }, []);

  /* D-462: раскладка по схемам заказчика вместо сетки «N колонок».
     pickSpeaker выбирает того, кто говорит, но НИКОГДА не отдаёт профиль ТВ:
     его позиция закреплена по требованию из документа. */
  const speakerId = useMemo(() => pickSpeaker(tiles), [tiles]);
  const layout = useMemo(() => layoutFor(tiles, speakerId), [tiles, speakerId]);

  /* Геометрия считается от реальных пикселей сцены: так плитки не вылезают
     за экран и не упираются в док. */
  const geo = useMemo(() => {
    if (!box.width || !box.height) return null;
    const innerW = box.width - STAGE_PAD_SIDE * 2;
    const innerH = box.height - STAGE_PAD_TOP - STAGE_PAD_BOTTOM;
    if (innerW <= 0 || innerH <= 0) return null;
    const railCount = layout.rail ? layout.rail.length : 0;
    return geometryFor(innerW, innerH, layout.mode, railCount, TILE_GAP);
  }, [box.width, box.height, layout]);

  if (connecting) {

    return (
      <View style={styles.center}>
        <Image source={MARK} style={styles.bigMark} resizeMode="contain" />
        <Text style={styles.waitTitle}>Подключаемся к залу</Text>
        <Text style={styles.waitSub}>{title || ''}</Text>
      </View>
    );
  }

  if (!tiles.length) {
    return (
      <View style={styles.center}>
        <Image source={MARK} style={styles.bigMark} resizeMode="contain" />
        <Text style={styles.waitTitle}>Ожидание участников</Text>
        <Text style={styles.waitSub}>{title || 'Комната открыта'}</Text>
      </View>
    );
  }

  /* Одна плитка в конкретном прямоугольнике сцены. */
  const renderTile = (t, rect, key) => {
    if (!t || !rect) return null;
    return (
      <View
        key={key}
        style={{
          position: 'absolute',
          left: rect.x,
          top: rect.y,
          width: rect.width,
          height: rect.height,
        }}
      >
        <Tile
          stall={t.track}
          isLocal={t.isLocal}
          isSpeaking={t.isSpeaking}
          label={t.label}
          muted={t.muted}
          participantId={t.id}
          size={{ width: rect.width, height: rect.height }}
        />
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <TopBar
        title={title}
        timer={timer}
        count={tiles.length}
        stateLabel={stateLabel}
        onCountPress={onTogglePeople}
        countFocused={countFocused}
        setCountFocused={setCountFocused}
      />
      <View
        style={[styles.stage, peopleOpen && styles.stageWithDrawer]}
        onLayout={onLayout}
      >
        {geo ? (
          <View style={{ width: '100%', height: '100%' }}>
            {renderTile(layout.hero, geo.hero, 'hero')}
            {/* В режимах solo роль «self» играет крупная плитка по центру. */}
            {renderTile(layout.self, geo.self, 'self')}
            {layout.rail && geo.rail
              ? layout.rail.map((t, i) => renderTile(t, geo.rail[i], 'rail' + i))
              : null}
          </View>
        ) : null}
      </View>
      {peopleOpen ? <PeopleDrawer tiles={tiles} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topWrap: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 26,
    paddingTop: 18,
    paddingBottom: 14,
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  topTextCol: { justifyContent: 'center' },
  topMark: { width: 46, height: 46, opacity: 0.95 },
  topTitle: {
    color: COLORS.t1,
    fontSize: FONT.h2,
    fontWeight: WEIGHT.medium,
    letterSpacing: 0.2,
    ...textShadow,
  },
  topMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 3 },
  topTimer: {
    color: COLORS.gold,
    fontSize: FONT.tiny,
    fontWeight: WEIGHT.semibold,
    fontVariant: ['tabular-nums'],
    letterSpacing: 0.6,
    ...textShadow,
  },
  dotSep: { width: 3, height: 3, borderRadius: 2, backgroundColor: COLORS.t3 },
  topMeta: { color: COLORS.t2, fontSize: FONT.tiny, ...textShadow },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  countPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(10,13,18,0.78)',
    borderWidth: 2,
    borderColor: 'transparent',
  },
  /* D-463: видимое кольцо фокуса — на ТВ без него не понять, где пульт. */
  countPillFocused: {
    borderColor: COLORS.gold,
    backgroundColor: 'rgba(200,168,78,0.16)',
  },
  countText: { color: COLORS.t1, fontSize: FONT.small, fontWeight: '700' },
  stage: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: STAGE_PAD_SIDE,
    paddingTop: STAGE_PAD_TOP,
    paddingBottom: STAGE_PAD_BOTTOM,
  },
  stageWithDrawer: { paddingRight: 320 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
  },
  bigMark: { width: 132, height: 132, opacity: 0.85, marginBottom: 26 },
  waitTitle: { color: COLORS.t1, fontSize: FONT.h1, fontWeight: '800', ...textShadow },
  waitSub: { color: COLORS.t2, fontSize: FONT.body, marginTop: 10, textAlign: 'center' },
  drawer: {
    position: 'absolute',
    top: 74,
    right: 16,
    bottom: 108,
    width: 308,
    borderRadius: RADIUS.lg,
    backgroundColor: COLORS.panel,
    borderWidth: 1,
    borderColor: COLORS.line,
    padding: 18,
  },
  drawerTitle: { color: COLORS.t1, fontSize: FONT.h3, fontWeight: '800', marginBottom: 14 },
  drawerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  drawerMark: { width: 30, height: 30, opacity: 0.8 },
  drawerName: { color: COLORS.t1, fontSize: FONT.small, flex: 1 },
  drawerMuted: { color: COLORS.danger, fontSize: FONT.tiny, fontWeight: '700' },
});

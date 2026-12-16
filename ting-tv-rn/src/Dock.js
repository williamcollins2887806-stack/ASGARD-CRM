import React, { useCallback, useRef, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { COLORS, FONT, WEIGHT, MOTION, RADIUS, SHADOW, textShadow } from './theme';
import { MicOn, MicOff, CamOn, CamOff, Hang, GridLayoutIcon } from './icons';

/**
 * Нижний док.
 *
 * На ТВ главное — предсказуемый фокус: пульт ходит влево/вправо, OK нажимает.
 * Композиция взята по образцу Телемоста: круглые кнопки в капсуле, красная
 * кнопка выхода отделена по цвету, а не линией.
 *
 * Две правки по замечаниям Кости:
 *   1) индикатор микрофона и камеры показывает ФАКТ из треков, а не намерение
 *      интерфейса — раньше «показывает использование, хотя микрофон не работает»;
 *   2) нажатие анимируется сжатием на 70 мс (как у них), а фокус виден с трёх
 *      метров золотым кольцом.
 */
function DockButton({ icon, label, onPress, danger, active, accessibilityLabel }) {
  const [focused, setFocused] = useState(false);
  const scale = useRef(new Animated.Value(1)).current;

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const pressIn = useCallback(() => {
    Animated.timing(scale, {
      toValue: 0.95,
      duration: MOTION.press,
      easing: Easing.bezier(0.2, 0, 0.2, 1),
      useNativeDriver: true,
    }).start();
  }, [scale]);

  const pressOut = useCallback(() => {
    Animated.timing(scale, {
      toValue: 1,
      duration: MOTION.chip,
      easing: Easing.bezier(0.2, 0, 0.2, 1),
      useNativeDriver: true,
    }).start();
  }, [scale]);

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <Pressable
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel || label}
        focusable
        onPress={onPress}
        onPressIn={pressIn}
        onPressOut={pressOut}
        onFocus={handleFocus}
        onBlur={handleBlur}
        style={[
          styles.btn,
          danger && styles.btnDanger,
          active === false && styles.btnOff,
          focused && (danger ? styles.btnDangerFocused : styles.btnFocused),
        ]}
      >
        <View style={styles.iconSlot}>{icon}</View>
        <Text
          style={[
            styles.btnLabel,
            danger && styles.btnLabelOnDanger,
            active === false && styles.btnLabelOff,
            focused && styles.btnLabelFocused,
          ]}
          numberOfLines={1}
        >
          {label}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

export default function Dock({
  micOn, camOn, onToggleMic, onToggleCam, onPeople, onLeave, peopleOpen,
  participantCount = 0,
}) {
  /* D-462: док уменьшен (замечание заказчика: «нижнюю панель сделать чуть
     меньше, поскольку из-за её размера вебкамеры участников слишком
     маленькие»). Размеры — в styles.btn / styles.inner. */

  /* D-464: кнопка «Участники» → переключатель раскладки с иконкой плиток,
     показывается только при >= 2 участниках (требование из документа).
     Прежняя отдельная кнопка «Спикер/Сетка» убрана: по документу положение
     камер меняет именно эта кнопка, вторая была бы дублем. */
  const showPeople = participantCount >= 2;

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      <View style={styles.inner}>
        <DockButton
          icon={micOn ? <MicOn /> : <MicOff />}
          label={micOn ? 'Микрофон' : 'Выкл'}
          active={micOn}
          onPress={onToggleMic}
          accessibilityLabel={micOn ? 'Выключить микрофон' : 'Включить микрофон'}
        />
        <DockButton
          icon={camOn ? <CamOn /> : <CamOff />}
          label={camOn ? 'Камера' : 'Выкл'}
          active={camOn}
          onPress={onToggleCam}
          accessibilityLabel={camOn ? 'Выключить камеру' : 'Включить камеру'}
        />
        {showPeople ? (
          <DockButton
            icon={<GridLayoutIcon />}
            label="Вид"
            active={!!peopleOpen}
            onPress={onPeople}
            accessibilityLabel="Изменить расположение камер"
          />
        ) : null}
        {/* Разделитель: у Телемоста выход выделен цветом, но на ТВ добавочная
            черта помогает глазу отделить опасное действие. */}
        <View style={styles.sep} />
        <DockButton
          icon={<Hang size={24} color="#fff" />}
          label="Выйти"
          danger
          onPress={onLeave}
          accessibilityLabel="Выйти из зала"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    paddingBottom: 14,
  },
  /* Капсула дока: тёмная подложка с тенью, как панель Телемоста. */
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(20,20,23,0.94)',
    borderWidth: 1,
    borderColor: COLORS.line,
    ...SHADOW.level3,
  },
  /* D-462: высота 64 → 52, minWidth 116 → 96, шрифт мельче. Док стал ниже,
     сцена получила ~24 dp высоты — плитки крупнее. */
  btn: {
    minWidth: 96,
    height: 52,
    paddingHorizontal: 13,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 2,
    borderColor: 'transparent',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
  },
  iconSlot: { alignItems: 'center', justifyContent: 'center' },
  btnOff: { backgroundColor: 'rgba(232,71,90,0.14)' },
  btnDanger: { backgroundColor: COLORS.danger, borderColor: COLORS.danger },
  /* Фокус: золотое кольцо плюс подсветка. Видно с трёх метров. */
  btnFocused: {
    borderColor: COLORS.gold,
    backgroundColor: 'rgba(200,168,78,0.22)',
  },
  btnDangerFocused: { borderColor: COLORS.goldLite, backgroundColor: '#f2596b' },
  sep: {
    width: 2,
    height: 34,
    borderRadius: 2,
    marginHorizontal: 4,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  btnLabel: { color: COLORS.t1, fontSize: FONT.small, fontWeight: WEIGHT.semibold, ...textShadow },
  btnLabelOnDanger: { color: '#fff' },
  btnLabelOff: { color: COLORS.danger },
  btnLabelFocused: { color: COLORS.goldLite },
});

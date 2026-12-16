import React, { useEffect, useRef } from 'react';
import { Animated, Easing, Image, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, RadialGradient, LinearGradient, Stop, Rect } from 'react-native-svg';
import { COLORS, FONT, WEIGHT, MOTION, RADIUS } from './theme';

const LOGO = require('./assets/asgard-logo.png');

/**
 * Экран подключения к залу.
 *
 * Показывается после ввода кода, пока идут guest-token и старт аудиосессии.
 * Раньше на этом месте был голый ActivityIndicator — момент ожидания выглядел
 * как зависание.
 *
 * Здесь те же токены, что в заставке, поэтому переход в зал бесшовный:
 * тот же фон со свечением, тот же логотип меньшего размера.
 */
export default function ConnectingScreen({ roomTitle }) {
  const dots = useRef([0, 0, 0].map(() => new Animated.Value(0.25))).current;
  const fade = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const easing = Easing.bezier(0.2, 0, 0.2, 1);
    Animated.timing(fade, { toValue: 1, duration: MOTION.panel, easing, useNativeDriver: true }).start();

    /* Три точки пульсируют по кругу — живой признак ожидания. */
    const loops = dots.map((v, i) => Animated.loop(
      Animated.sequence([
        Animated.delay(i * 160),
        Animated.timing(v, { toValue: 1, duration: 420, easing, useNativeDriver: true }),
        Animated.timing(v, { toValue: 0.25, duration: 420, easing, useNativeDriver: true }),
        Animated.delay((2 - i) * 160),
      ]),
    ));
    loops.forEach((l) => l.start());

    return () => loops.forEach((l) => l.stop());
  }, [dots, fade]);

  return (
    <View style={styles.root}>
      <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
        <Defs>
          <LinearGradient id="connBase" x1="0" y1="0" x2="0.4" y2="1">
            <Stop offset="0" stopColor={COLORS.bg2} stopOpacity="1" />
            <Stop offset="0.55" stopColor={COLORS.bg1} stopOpacity="1" />
            <Stop offset="1" stopColor={COLORS.bg0} stopOpacity="1" />
          </LinearGradient>
          <RadialGradient id="connGlow" cx="50%" cy="22%" rx="52%" ry="42%">
            <Stop offset="0" stopColor={COLORS.gold} stopOpacity="0.16" />
            <Stop offset="0.55" stopColor={COLORS.gold} stopOpacity="0.05" />
            <Stop offset="1" stopColor={COLORS.gold} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#connBase)" />
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#connGlow)" />
      </Svg>

      <Animated.View style={[styles.center, { opacity: fade }]}>
        <Image source={LOGO} style={styles.logo} resizeMode="contain" />

        <Text style={styles.title}>Подключаемся к залу</Text>
        {roomTitle ? (
          <Text style={styles.room} numberOfLines={2}>{roomTitle}</Text>
        ) : null}

        <View style={styles.dotsRow}>
          {dots.map((v, i) => (
            <Animated.View key={'d' + i} style={[styles.dot, { opacity: v }]} />
          ))}
        </View>
      </Animated.View>

      <Text style={styles.hint}>Пульт: стрелки — выбор, OK — подтвердить</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.bg0, alignItems: 'center', justifyContent: 'center' },
  center: { alignItems: 'center', paddingHorizontal: 48 },
  logo: { width: 96, height: 96, marginBottom: 24, opacity: 0.95 },
  title: {
    color: COLORS.t1,
    fontSize: FONT.h2,
    fontWeight: WEIGHT.medium,
    letterSpacing: 0.6,
    textAlign: 'center',
  },
  room: {
    color: COLORS.gold,
    fontSize: FONT.body,
    fontWeight: WEIGHT.medium,
    marginTop: 10,
    textAlign: 'center',
    maxWidth: 720,
  },
  dotsRow: { flexDirection: 'row', gap: 12, marginTop: 26 },
  dot: { width: 10, height: 10, borderRadius: RADIUS.pill, backgroundColor: COLORS.gold },
  hint: {
    position: 'absolute',
    bottom: 48,
    color: COLORS.t3,
    fontSize: FONT.tiny,
    fontWeight: WEIGHT.regular,
    letterSpacing: 0.4,
  },
});

import React, { useEffect, useRef } from 'react';
import { Animated, Easing, Image, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, RadialGradient, LinearGradient, Stop, Rect } from 'react-native-svg';
import { COLORS, FONT, WEIGHT, MOTION, RADIUS } from './theme';

const LOGO = require('./assets/asgard-logo.png');

/**
 * Заставка при запуске приложения.
 *
 * Задача — за две секунды дать ощущение продукта, а не пустого экрана: пока
 * грузятся разрешения и SDK, показываем фирменный знак Asgard Service.
 *
 * Композиция: глубокий фон с золотым свечением сверху (как в зале, чтобы
 * переход был бесшовным), по центру логотип, под ним название и тонкая линия
 * загрузки. Тени и блюр не используем — на ТВ они дороги.
 *
 * Анимация: логотип проявляется и подрастает, название догоняет с задержкой,
 * линия заполняется. Кривая общая для всего приложения.
 */
export default function SplashScreen({ subtitle }) {
  const logo = useRef(new Animated.Value(0)).current;
  const title = useRef(new Animated.Value(0)).current;
  const bar = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const easing = Easing.bezier(0.2, 0, 0.2, 1);
    Animated.sequence([
      Animated.timing(logo, {
        toValue: 1,
        duration: 520,
        easing,
        useNativeDriver: true,
      }),
      Animated.parallel([
        Animated.timing(title, {
          toValue: 1,
          duration: MOTION.panel,
          easing,
          useNativeDriver: true,
        }),
        Animated.timing(bar, {
          toValue: 1,
          duration: 1400,
          easing,
          useNativeDriver: true,
        }),
      ]),
    ]).start();
  }, [logo, title, bar]);

  const logoStyle = {
    opacity: logo,
    transform: [
      {
        scale: logo.interpolate({ inputRange: [0, 1], outputRange: [0.92, 1] }),
      },
    ],
  };

  const barStyle = {
    width: bar.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }),
  };

  return (
    <View style={styles.root}>
      <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
        <Defs>
          <LinearGradient id="splashBase" x1="0" y1="0" x2="0.4" y2="1">
            <Stop offset="0" stopColor={COLORS.bg2} stopOpacity="1" />
            <Stop offset="0.55" stopColor={COLORS.bg1} stopOpacity="1" />
            <Stop offset="1" stopColor={COLORS.bg0} stopOpacity="1" />
          </LinearGradient>
          <RadialGradient id="splashGlow" cx="50%" cy="18%" rx="55%" ry="45%">
            <Stop offset="0" stopColor={COLORS.gold} stopOpacity="0.20" />
            <Stop offset="0.5" stopColor={COLORS.gold} stopOpacity="0.06" />
            <Stop offset="1" stopColor={COLORS.gold} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#splashBase)" />
        <Rect x="0" y="0" width="100%" height="100%" fill="url(#splashGlow)" />
      </Svg>

      <View style={styles.center}>
        <Animated.View style={[styles.logoWrap, logoStyle]}>
          <Image source={LOGO} style={styles.logo} resizeMode="contain" />
        </Animated.View>

        <Animated.View style={{ opacity: title }}>
          <Text style={styles.brand}>ASGARD SERVICE</Text>
          <Text style={styles.tagline}>{subtitle || 'Тинг · переговорная'}</Text>
        </Animated.View>
      </View>

      <View style={styles.barTrack}>
        <Animated.View style={[styles.barFill, barStyle]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: COLORS.bg0, alignItems: 'center', justifyContent: 'center' },
  center: { alignItems: 'center' },
  logoWrap: {
    width: 168,
    height: 168,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 28,
  },
  logo: { width: 156, height: 156 },
  brand: {
    color: COLORS.t1,
    fontSize: FONT.h2,
    fontWeight: WEIGHT.medium,
    letterSpacing: 3.2,
    textAlign: 'center',
  },
  tagline: {
    color: COLORS.gold,
    fontSize: FONT.small,
    fontWeight: WEIGHT.medium,
    letterSpacing: 1.6,
    textAlign: 'center',
    marginTop: 10,
  },
  barTrack: {
    position: 'absolute',
    bottom: 72,
    width: '32%',
    height: 3,
    borderRadius: RADIUS.pill,
    backgroundColor: 'rgba(255,255,255,0.10)',
    overflow: 'hidden',
  },
  barFill: { height: 3, borderRadius: RADIUS.pill, backgroundColor: COLORS.gold },
});

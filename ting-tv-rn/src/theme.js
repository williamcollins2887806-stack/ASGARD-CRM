/**
 * Дизайн-система зала.
 *
 * Токены взяты не наугад: глубину, радиусы, тени и тайминги сверил с
 * дизайн-системой Яндекс Телемоста (Orb), а цвета акцента оставил фирменные
 * Asgard. Проверенные значения из их CSS:
 *   - шкала серых: #edeff0 (100) … #242429 (1000), #141417 (1100);
 *   - подложка под видео участника: #0f0917;
 *   - радиусы: 4/8/10/12/16/20/24/32/100;
 *   - тень панели: 0 6px 18px rgba(14,21,47,.13);
 *   - единая кривая анимации: cubic-bezier(.2,0,.2,1);
 *   - тайминги: 70 мс нажатие, 150 чип, 250 панель, 350 модалка.
 *
 * Шрифт YS Text НЕ используем: он проприетарный, лицензии в архиве нет.
 * Берём только метрики — заголовки Medium 500 вместо Bold 800.
 */
import { StyleSheet } from 'react-native';

/* ── Глубина: три уровня подложек, как в Orb ───────────────────────────── */
export const COLORS = {
  /* Фон зала — самый нижний слой (orb cool-gray-1100). */
  bg0: '#141417',
  /* Панели: док, верхняя панель (cool-gray-1000). */
  bg1: '#242429',
  /* Поднятые панели: меню «Ещё», модалки (cool-gray-950). */
  bg2: '#34343c',
  /* Линии-разделители (cool-gray-900). */
  line: 'rgba(255,255,255,0.10)',
  lineStrong: 'rgba(255,255,255,0.18)',

  /* Подложка под видео участника — почти чёрная, как у Телемоста. */
  videoBg: '#0f0917',

  panel: 'rgba(36,36,41,0.94)',
  panelSolid: '#242429',
  panelHi: '#34343c',

  /* Фирменное золото Asgard — единственный акцент. */
  gold: '#C8A84E',
  goldLite: '#E3C97A',
  goldDim: 'rgba(200,168,78,0.35)',
  goldGlow: 'rgba(200,168,78,0.16)',

  danger: '#E8475A',
  dangerDim: 'rgba(232,71,90,0.18)',
  live: '#4CC38A',

  /* Текст: три уровня читаемости. */
  t1: '#F4F6F8',
  t2: 'rgba(244,246,248,0.72)',
  t3: 'rgba(244,246,248,0.48)',
  ink: '#0A0C10',
};

/* ── Радиусы: набор из их комнаты, с назначением ──────────────────────── */
export const RADIUS = {
  xs: 8,
  sm: 12,    /* чипы, подписи */
  md: 16,    /* кнопки */
  lg: 20,    /* плитки, карточки */
  xl: 24,    /* панели */
  pill: 100, /* круглые кнопки и пилюли */
};

/* ── Шрифты под 1080p: ТВ смотрят с 2–3 метров ────────────────────────── */
export const FONT = {
  display: 44,
  h1: 32,
  h2: 24,
  h3: 20,
  body: 17,
  small: 15,
  tiny: 13,
};

/** Веса: заголовки Medium, а не Bold — так делает Телемост. */
export const WEIGHT = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
};

/* ── Тайминги и кривая: единая физика движения ────────────────────────── */
export const MOTION = {
  press: 70,
  chip: 150,
  panel: 250,
  modal: 350,
};

/** Единственная кривая на всё приложение. */
export const EASING = { x1: 0.2, y1: 0, x2: 0.2, y2: 1 };

/* ── Тени: три уровня, значения из их CSS ─────────────────────────────── */
export const SHADOW = {
  level1: { shadowColor: '#0e152f', shadowOpacity: 0.13, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 2 },
  level2: { shadowColor: '#0e152f', shadowOpacity: 0.13, shadowRadius: 18, shadowOffset: { width: 0, height: 6 }, elevation: 6 },
  level3: { shadowColor: '#000000', shadowOpacity: 0.4, shadowRadius: 20, shadowOffset: { width: 0, height: 10 }, elevation: 12 },
};

/** Панель со стеклянной подложкой — база для карточек и дока. */
export const surfaces = StyleSheet.create({
  panel: {
    backgroundColor: COLORS.panel,
    borderRadius: RADIUS.xl,
    borderWidth: 1,
    borderColor: COLORS.line,
    ...SHADOW.level2,
  },
  panelTight: {
    backgroundColor: COLORS.panel,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.line,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.goldDim,
    backgroundColor: COLORS.goldGlow,
  },
  chipText: { color: COLORS.gold, fontSize: FONT.tiny, fontWeight: WEIGHT.semibold, letterSpacing: 0.6 },
});

/**
 * Текст с мягкой тенью: на ТВ под ним может оказаться любая картинка,
 * и без тени подпись читается плохо.
 */
export const textShadow = {
  textShadowColor: 'rgba(0,0,0,0.85)',
  textShadowOffset: { width: 0, height: 1 },
  textShadowRadius: 6,
};

import React from 'react';
import Svg, { Path, Circle, Rect } from 'react-native-svg';
import { COLORS } from './theme';
import ICONS from './iconPaths';

/**
 * Иконки дока. Набор Orb (Яндекс Телемост): залитые силуэты, не штрих.
 *
 * Почему заливка: прежние рисовались stroke-width 1.8 и на 10-футовом экране
 * терялись — тонкая линия на пёстрой картинке видео не видна с трёх метров.
 * Залитый силуэт читается сразу. Это их геометрия, цвет остаётся наш.
 *
 * Пути сгенерированы в iconPaths.js из того же источника, что веб-версия
 * (tools/gen_tv_icons.py): набор иконок на телевизоре и в браузере не разойдётся.
 */

const S = ({ size = 26, color = COLORS.t1, name }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
    {(ICONS[name] || []).map((p, i) => (
      <Path
        key={name + i}
        d={p.d}
        fill={color}
        fillRule={p.fillRule || 'nonzero'}
      />
    ))}
  </Svg>
);

export function MicOn({ size, color = COLORS.t1 }) {
  return <S name="mic_on" size={size} color={color} />;
}

export function MicOff({ size, color = COLORS.danger }) {
  return <S name="mic_off" size={size} color={color} />;
}

export function CamOn({ size, color = COLORS.t1 }) {
  return <S name="camera_on" size={size} color={color} />;
}

export function CamOff({ size, color = COLORS.danger }) {
  return <S name="camera_off" size={size} color={color} />;
}

export function People({ size, color = COLORS.t1 }) {
  return <S name="people" size={size} color={color} />;
}

export function Hang({ size, color = '#fff' }) {
  return <S name="hangup" size={size} color={color} />;
}

export function Chat({ size, color = COLORS.t1 }) {
  return <S name="chat" size={size} color={color} />;
}

export function More({ size, color = COLORS.t1 }) {
  return <S name="more" size={size} color={color} />;
}

export function Settings({ size, color = COLORS.t1 }) {
  return <S name="settings" size={size} color={color} />;
}

export function Close({ size, color = COLORS.t1 }) {
  return <S name="close" size={size} color={color} />;
}

export function Broadcast({ size, color = COLORS.t1 }) {
  return <S name="broadcast" size={size} color={color} />;
}

/* Громкость и сетка — не из набора Orb: у них нет этих иконок в спрайте,
   а рисовать «похожее» наугад хуже, чем оставить прежнюю понятную геометрию. */
export function Speaker({ size, color = COLORS.t1 }) {
  return (
    <Svg width={size || 26} height={size || 26} viewBox="0 0 24 24" fill="none">
      <Path d="M4 9.5h3.5L12 5.5v13L7.5 14.5H4" fill={color} />
      <Path d="M15.5 9c1.6 1.7 1.6 4.3 0 6M18.4 6.4c2.9 3.1 2.9 8.1 0 11.2"
        stroke={color} strokeWidth="1.8" strokeLinecap="round" />
    </Svg>
  );
}

export function GridIcon({ size, color = COLORS.t1 }) {
  const s = size || 26;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
      <Rect x="3" y="3" width="7.5" height="7.5" rx="1.6" />
      <Rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6" />
      <Rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6" />
      <Rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6" />
    </Svg>
  );
}

/**
 * D-435: переключатель «спикер / сетка» — как на десктопе.
 * Две иконки-состояния: крупный кадр (спикер) и четыре плитки (сетка).
 * Заполненные, как остальной набор дока, без штриха.
 */
export function SpeakerLayoutIcon({ size, color = COLORS.t1 }) {
  const s = size || 26;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
      <Rect x="2" y="4" width="20" height="13" rx="2.2" />
      <Rect x="6" y="19" width="6" height="2" rx="1" opacity="0.75" />
      <Rect x="14" y="19" width="4" height="2" rx="1" opacity="0.45" />
    </Svg>
  );
}

export function GridLayoutIcon({ size, color = COLORS.t1 }) {
  const s = size || 26;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
      <Rect x="2" y="3.5" width="9" height="7.5" rx="1.8" />
      <Rect x="13" y="3.5" width="9" height="7.5" rx="1.8" />
      <Rect x="2" y="13" width="9" height="7.5" rx="1.8" />
      <Rect x="13" y="13" width="9" height="7.5" rx="1.8" />
    </Svg>
  );
}

export function Lock({ size, color = COLORS.t2 }) {
  const s = size || 24;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill="none">
      <Rect x="4.5" y="10" width="15" height="11" rx="3" stroke={color} strokeWidth="1.8" />
      <Path d="M8 10V7.5a4 4 0 0 1 8 0V10" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
    </Svg>
  );
}

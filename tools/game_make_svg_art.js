'use strict';
/**
 * Канонические SVG-ассеты «Вахта» в палитре art bible.
 * Это не «примитивы геймплея», а иллюстрации flat-cartoon до AI-замены.
 * Запуск: node tools/game_make_svg_art.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art');

const C = {
  navy: '#1A1A2E', steel: '#2E3A59', gold: '#C8A84B', wood: '#B07A3C',
  cream: '#EFE3C8', leather: '#6B4A2B', skin: '#F2C6A0', spark: '#FFD23F',
  hazard: '#E8622B', moss: '#4B6B3A', silver: '#9AA3AD', snow: '#EEF4FA',
  ice: '#BFD8EC', flame: '#C0392B', black: '#0D0D14', darkSteel: '#1E2740',
};

function write(rel, svg) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, svg.trim() + '\n', 'utf8');
  console.log('wrote', rel);
}

function svg(w, h, body) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" fill="none">
${body}
</svg>`;
}

// ── Entry layers ────────────────────────────────────────────────────────────
write('entry/sky.svg', svg(720, 1280, `
  <rect width="720" height="1280" fill="${C.navy}"/>
  <circle cx="560" cy="180" r="70" fill="${C.cream}" stroke="${C.black}" stroke-width="6"/>
  <circle cx="120" cy="260" r="8" fill="${C.snow}"/>
  <circle cx="200" cy="140" r="5" fill="${C.snow}"/>
  <circle cx="340" cy="220" r="6" fill="${C.snow}"/>
  <circle cx="480" cy="90" r="4" fill="${C.snow}"/>
  <circle cx="640" cy="300" r="7" fill="${C.snow}"/>
  <path d="M0 420 Q180 380 360 430 T720 400 L720 520 Q360 560 0 500 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
`));

write('entry/sea.svg', svg(720, 1280, `
  <rect y="700" width="720" height="580" fill="${C.darkSteel}"/>
  <path d="M0 760 Q90 740 180 765 T360 750 T540 770 T720 755 L720 1280 L0 1280 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <path d="M0 860 Q120 835 240 855 T480 845 T720 860" stroke="${C.ice}" stroke-width="4" fill="none"/>
  <path d="M0 940 Q150 920 300 945 T600 935 T720 950" stroke="${C.ice}" stroke-width="3" fill="none" opacity="0.7"/>
`));

write('entry/platform.svg', svg(720, 1280, `
  <path d="M80 780 L640 780 L600 920 L120 920 Z" fill="${C.silver}" stroke="${C.black}" stroke-width="7"/>
  <path d="M120 920 L600 920 L580 980 L140 980 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
  <rect x="200" y="700" width="40" height="80" rx="6" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <rect x="480" y="690" width="36" height="90" rx="6" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <rect x="300" y="640" width="120" height="50" rx="8" fill="${C.darkSteel}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="360" cy="665" r="10" fill="${C.hazard}" stroke="${C.black}" stroke-width="4"/>
`));

write('entry/longship.svg', svg(720, 1280, `
  <g transform="translate(40,820)">
    <path d="M40 80 Q160 20 320 40 Q480 20 600 90 L560 130 Q320 100 80 130 Z" fill="${C.wood}" stroke="${C.black}" stroke-width="7"/>
    <path d="M80 130 Q320 100 560 130 L540 160 Q320 140 100 160 Z" fill="${C.leather}" stroke="${C.black}" stroke-width="5"/>
    <path d="M300 40 L310 -40 L340 -20 L320 40 Z" fill="${C.cream}" stroke="${C.black}" stroke-width="5"/>
    <circle cx="70" cy="70" r="22" fill="${C.gold}" stroke="${C.black}" stroke-width="5"/>
    <path d="M55 70 Q70 50 85 70 Q70 85 55 70" fill="${C.hazard}" stroke="${C.black}" stroke-width="3"/>
  </g>
`));

write('entry/torch.svg', svg(720, 1280, `
  <g transform="translate(560,620)">
    <rect x="18" y="60" width="24" height="90" rx="6" fill="${C.wood}" stroke="${C.black}" stroke-width="5"/>
    <path d="M0 60 Q30 -10 60 60 Q30 90 0 60" fill="${C.hazard}" stroke="${C.black}" stroke-width="5"/>
    <path d="M12 40 Q30 0 48 40 Q30 55 12 40" fill="${C.spark}" stroke="${C.black}" stroke-width="4"/>
    <circle cx="30" cy="28" r="8" fill="${C.cream}"/>
  </g>
`));

// ── Map ─────────────────────────────────────────────────────────────────────
write('map/isometric.svg', svg(900, 1200, `
  <rect width="900" height="1200" fill="${C.ice}"/>
  <ellipse cx="450" cy="700" rx="380" ry="220" fill="${C.snow}" stroke="${C.black}" stroke-width="6"/>
  <path d="M120 620 L280 540 L360 600 L200 680 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <path d="M520 560 L700 500 L780 580 L600 640 Z" fill="${C.silver}" stroke="${C.black}" stroke-width="5"/>
  <rect x="400" y="480" width="80" height="140" rx="10" fill="${C.darkSteel}" stroke="${C.black}" stroke-width="5" transform="skewX(-12)"/>
  <path d="M250 750 L420 680 L480 740 L310 810 Z" fill="${C.moss}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="200" cy="500" r="28" fill="${C.gold}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="650" cy="430" r="24" fill="${C.hazard}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="480" cy="380" r="26" fill="${C.spark}" stroke="${C.black}" stroke-width="5"/>
  <path d="M100 900 Q450 820 800 900" stroke="${C.steel}" stroke-width="18" stroke-linecap="round" fill="none"/>
  <path d="M100 900 Q450 820 800 900" stroke="${C.black}" stroke-width="6" stroke-linecap="round" fill="none" opacity="0.35"/>
`));

// ── Weld scene ──────────────────────────────────────────────────────────────
write('jobs/weld-bg.svg', svg(720, 1280, `
  <rect width="720" height="1280" fill="${C.navy}"/>
  <rect y="900" width="720" height="380" fill="${C.darkSteel}"/>
  <rect x="40" y="200" width="80" height="700" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <rect x="600" y="220" width="70" height="680" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <path d="M0 280 Q360 240 720 300" stroke="${C.black}" stroke-width="4" opacity="0.3"/>
`));

write('jobs/weld-pipe.svg', svg(720, 400, `
  <defs>
    <clipPath id="p"><rect x="40" y="80" width="640" height="200" rx="40"/></clipPath>
  </defs>
  <rect x="40" y="80" width="640" height="200" rx="40" fill="${C.silver}" stroke="${C.black}" stroke-width="8"/>
  <g clip-path="url(#p)">
    <rect x="40" y="80" width="640" height="70" fill="${C.snow}" opacity="0.25"/>
    <rect x="40" y="210" width="640" height="70" fill="${C.steel}" opacity="0.35"/>
  </g>
  <path d="M60 180 Q180 160 300 185 T540 175 T680 190" stroke="${C.darkSteel}" stroke-width="10" stroke-linecap="round" fill="none" opacity="0.5"/>
  <line x1="360" y1="90" x2="360" y2="270" stroke="${C.gold}" stroke-width="4" stroke-dasharray="8 10" opacity="0.8"/>
`));

write('jobs/torch.svg', svg(160, 220, `
  <path d="M70 60 L90 60 L100 180 L60 180 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
  <rect x="55" y="170" width="50" height="30" rx="8" fill="${C.leather}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="80" cy="48" r="22" fill="${C.darkSteel}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="80" cy="40" r="10" fill="${C.spark}" stroke="${C.black}" stroke-width="4"/>
  <path d="M70 28 Q80 8 90 28" fill="${C.hazard}" stroke="${C.black}" stroke-width="3"/>
`));

write('jobs/sparks-atlas.svg', svg(180, 180, `
  ${[0,1,2].map((r) => [0,1,2].map((c) => {
    const x = c * 60 + 30;
    const y = r * 60 + 30;
    const rot = (r * 3 + c) * 40;
    return `<g transform="translate(${x},${y}) rotate(${rot})">
      <path d="M0 -16 L4 0 L0 16 L-4 0 Z" fill="${C.spark}" stroke="${C.black}" stroke-width="2"/>
      <circle cx="10" cy="-6" r="3" fill="${C.hazard}"/>
      <circle cx="-8" cy="8" r="2.5" fill="${C.cream}"/>
    </g>`;
  }).join('\n')).join('\n')}
`));

// ── Characters ──────────────────────────────────────────────────────────────
function viking(opts) {
  const { mood = 'idle', tool = false } = opts;
  const mouth = mood === 'proud' ? 'M68 78 Q80 92 92 78' : mood === 'stern' ? 'M68 84 L92 84' : mood === 'worried' ? 'M70 86 Q80 78 90 86' : 'M70 82 Q80 90 90 82';
  const browY = mood === 'stern' || mood === 'worried' ? 52 : 48;
  return `
  <ellipse cx="80" cy="150" rx="38" ry="46" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
  <rect x="55" y="110" width="50" height="40" fill="${C.leather}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="80" cy="70" r="42" fill="${C.skin}" stroke="${C.black}" stroke-width="6"/>
  <path d="M40 60 Q80 20 120 60 L115 75 Q80 45 45 75 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="80" cy="38" r="10" fill="${C.gold}" stroke="${C.black}" stroke-width="4"/>
  <ellipse cx="64" cy="68" rx="9" ry="11" fill="#fff" stroke="${C.black}" stroke-width="3"/>
  <ellipse cx="96" cy="68" rx="9" ry="11" fill="#fff" stroke="${C.black}" stroke-width="3"/>
  <circle cx="66" cy="70" r="3.5" fill="${C.black}"/>
  <circle cx="98" cy="70" r="3.5" fill="${C.black}"/>
  <path d="M52 ${browY} L74 ${browY - 2}" stroke="${C.black}" stroke-width="4" stroke-linecap="round"/>
  <path d="M86 ${browY - 2} L108 ${browY}" stroke="${C.black}" stroke-width="4" stroke-linecap="round"/>
  <circle cx="55" cy="80" r="7" fill="${C.flame}" opacity="0.35"/>
  <circle cx="105" cy="80" r="7" fill="${C.flame}" opacity="0.35"/>
  <path d="${mouth}" stroke="${C.black}" stroke-width="3" fill="none" stroke-linecap="round"/>
  <path d="M42 130 L25 170" stroke="${C.black}" stroke-width="10" stroke-linecap="round"/>
  <path d="M118 130 L${tool ? 145 : 135} ${tool ? 100 : 170}" stroke="${C.black}" stroke-width="10" stroke-linecap="round"/>
  ${tool ? `<g transform="translate(130,70) scale(0.45)"><path d="M70 60 L90 60 L100 180 L60 180 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/><circle cx="80" cy="40" r="10" fill="${C.spark}" stroke="${C.black}" stroke-width="4"/></g>` : ''}
  <path d="M55 190 L50 230" stroke="${C.black}" stroke-width="10" stroke-linecap="round"/>
  <path d="M105 190 L110 230" stroke="${C.black}" stroke-width="10" stroke-linecap="round"/>
`;
}

write('characters/volund-idle.svg', svg(160, 260, viking({ mood: 'idle' })));
write('characters/volund-weld.svg', svg(180, 260, viking({ mood: 'stern', tool: true })));

function mimir(mood) {
  const mouth = mood === 'proud' ? 'M70 95 Q85 110 100 95' : mood === 'stern' ? 'M70 100 L100 100' : mood === 'worried' ? 'M72 102 Q85 92 98 102' : 'M72 98 Q85 106 98 98';
  return svg(200, 240, `
  <ellipse cx="100" cy="200" rx="55" ry="30" fill="${C.leather}" stroke="${C.black}" stroke-width="6"/>
  <path d="M55 150 Q100 120 145 150 L140 210 Q100 230 60 210 Z" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
  <circle cx="100" cy="90" r="55" fill="${C.skin}" stroke="${C.black}" stroke-width="7"/>
  <path d="M50 70 Q100 15 150 70 L145 95 Q100 55 55 95 Z" fill="${C.cream}" stroke="${C.black}" stroke-width="5"/>
  <path d="M55 85 Q100 120 145 85" fill="${C.snow}" stroke="${C.black}" stroke-width="4"/>
  <ellipse cx="78" cy="88" rx="12" ry="14" fill="#fff" stroke="${C.black}" stroke-width="3"/>
  <ellipse cx="122" cy="88" rx="12" ry="14" fill="#fff" stroke="${C.black}" stroke-width="3"/>
  <circle cx="80" cy="90" r="4.5" fill="${C.black}"/>
  <circle cx="124" cy="90" r="4.5" fill="${C.black}"/>
  <path d="M62 70 L88 68" stroke="${C.black}" stroke-width="4" stroke-linecap="round"/>
  <path d="M112 68 L138 70" stroke="${C.black}" stroke-width="4" stroke-linecap="round"/>
  <circle cx="62" cy="105" r="9" fill="${C.flame}" opacity="0.35"/>
  <circle cx="138" cy="105" r="9" fill="${C.flame}" opacity="0.35"/>
  <path d="${mouth}" stroke="${C.black}" stroke-width="3.5" fill="none" stroke-linecap="round"/>
  <circle cx="100" cy="48" r="14" fill="${C.gold}" stroke="${C.black}" stroke-width="5"/>
  <path d="M100 38 L100 58 M90 48 L110 48" stroke="${C.black}" stroke-width="3"/>
`);
}

write('characters/mimir-neutral.svg', mimir('idle'));
write('characters/mimir-proud.svg', mimir('proud'));
write('characters/mimir-stern.svg', mimir('stern'));
write('characters/mimir-worried.svg', mimir('worried'));

// ── Teasers / UI ────────────────────────────────────────────────────────────
write('teasers/pumpjack.svg', svg(240, 200, `
  <rect x="40" y="140" width="160" height="30" rx="8" fill="${C.steel}" stroke="${C.black}" stroke-width="5"/>
  <rect x="100" y="70" width="28" height="80" fill="${C.silver}" stroke="${C.black}" stroke-width="5"/>
  <path d="M50 90 L180 50 L190 70 L70 110 Z" fill="${C.darkSteel}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="60" cy="100" r="16" fill="${C.gold}" stroke="${C.black}" stroke-width="4"/>
  <circle cx="170" cy="55" r="12" fill="${C.hazard}" stroke="${C.black}" stroke-width="4"/>
`));

write('teasers/wash-tank.svg', svg(240, 200, `
  <ellipse cx="120" cy="150" rx="90" ry="30" fill="${C.steel}" stroke="${C.black}" stroke-width="6"/>
  <rect x="30" y="70" width="180" height="80" fill="${C.silver}" stroke="${C.black}" stroke-width="6"/>
  <ellipse cx="120" cy="70" rx="90" ry="28" fill="${C.snow}" stroke="${C.black}" stroke-width="6"/>
  <path d="M70 100 Q120 130 170 100" stroke="${C.ice}" stroke-width="8" fill="none" stroke-linecap="round"/>
  <circle cx="120" cy="55" r="10" fill="${C.moss}" stroke="${C.black}" stroke-width="3"/>
`));

write('ui/chest.svg', svg(200, 180, `
  <rect x="30" y="70" width="140" height="90" rx="12" fill="${C.wood}" stroke="${C.black}" stroke-width="7"/>
  <path d="M30 90 Q100 30 170 90" fill="${C.leather}" stroke="${C.black}" stroke-width="7"/>
  <rect x="85" y="95" width="30" height="28" rx="6" fill="${C.gold}" stroke="${C.black}" stroke-width="5"/>
  <circle cx="100" cy="109" r="5" fill="${C.black}"/>
`));

write('ui/star.svg', svg(80, 80, `
  <path d="M40 6 L48 30 L74 30 L53 46 L61 70 L40 54 L19 70 L27 46 L6 30 L32 30 Z" fill="${C.gold}" stroke="${C.black}" stroke-width="4"/>
`));

write('ui/ghost-hand.svg', svg(64, 64, `
  <circle cx="32" cy="32" r="22" fill="${C.cream}" stroke="${C.black}" stroke-width="4" stroke-dasharray="6 5" opacity="0.9"/>
  <path d="M32 18 L32 38 M24 30 L32 38 L40 30" stroke="${C.gold}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
`));

write('manifest.json', JSON.stringify({
  version: 1,
  style: 'academy-flat-cartoon',
  source: 'canonical-svg',
  note: 'Replace via tools/game_gen_art.js --apply after vision pass ≥65',
  assets: [
    'entry/sky.svg', 'entry/sea.svg', 'entry/platform.svg', 'entry/longship.svg', 'entry/torch.svg',
    'map/isometric.svg',
    'jobs/weld-bg.svg', 'jobs/weld-pipe.svg', 'jobs/torch.svg', 'jobs/sparks-atlas.svg',
    'characters/volund-idle.svg', 'characters/volund-weld.svg',
    'characters/mimir-neutral.svg', 'characters/mimir-proud.svg', 'characters/mimir-stern.svg', 'characters/mimir-worried.svg',
    'teasers/pumpjack.svg', 'teasers/wash-tank.svg',
    'ui/chest.svg', 'ui/star.svg', 'ui/ghost-hand.svg',
  ],
}, null, 2));

console.log('SVG art pack ready → public/game/art');

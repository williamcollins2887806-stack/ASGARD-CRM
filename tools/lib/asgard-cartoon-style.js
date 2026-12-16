'use strict';
/**
 * Общий STYLE LOCK + ROSTER для академии и Вахты.
 * Единый источник — не копипастить в генераторы.
 */

const STYLE = `
STYLE LOCK — obey exactly:
- Style: modern flat 2D vector cartoon, premium mobile game / safety-training app look.
- Bold uniform black outlines, constant stroke weight, closed shapes, no sketch lines.
- FLAT solid fills only, exactly ONE darker tone per color for simple cel shading. NO gradients, NO airbrush, NO texture, NO noise, NO drop shadows.
- Cute stylized proportions: big heads, small bodies, short limbs.
- Faces: big expressive cartoon eyes (white sclera, single black pupil dot), thick eyebrows, expressive mouths, round rosy cheeks.
- Palette ONLY: navy #1A1A2E, steel blue #2E3A59, gold #C8A84B, wood brown #B07A3C, cream #EFE3C8, leather brown #6B4A2B, skin #F2C6A0, spark yellow #FFD23F, hazard orange #E8622B, moss green #4B6B3A, grey silver #9AA3AD, snow white #EEF4FA, ice blue #BFD8EC, flame red #C0392B.
HARD NEGATIVE: photorealistic, 3D, realistic texture, gradient, glow, airbrush, blur, realistic anatomy, comic shading, anime, pixel art, text, letters, numbers, captions, speech bubbles, logos, watermark, signature, frame, border.
`;

const ROSTER = {
  volund: {
    file: '01-volund.png',
    canon: 'ВЁЛУНД the welder, EXACTLY as in his attached reference sheet: ginger beard with TWO braids, YELLOW hard-hat WITH TWO HORNS, tan leather apron over navy tunic.',
  },
  styur: {
    file: '02-styur.png',
    canon: 'СТЮР the rigger, EXACTLY as in his attached reference sheet.',
  },
  brand: {
    file: '03-brand.png',
    canon: 'БРАНД the insulator, EXACTLY as in his attached reference sheet.',
  },
  olav: {
    file: '04-olav.png',
    canon: 'ОЛАВ the sage, EXACTLY as in his attached reference sheet.',
  },
};

module.exports = { STYLE, ROSTER };

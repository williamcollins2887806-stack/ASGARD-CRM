#!/usr/bin/env node
/**
 * Тест раскладки зала на ТВ (src/layout.js).
 *
 * Проверяет требования из документа заказчика (тинг 19.11.docx):
 *   1. профиль ТВ НИКОГДА не становится hero, даже когда говорит;
 *   2. говорящий участник встаёт на место hero, прежний уходит в список;
 *   3. схемы 1/2/3/4/5+ дают правильные зоны;
 *   4. геометрия не выходит за пределы сцены и не пересекается.
 *
 * Запуск: node tests/ting/test_tv_layout.js
 */
'use strict';

const path = require('path');

/* layout.js написан в ESM-стиле, но без импортов — читаем и вычисляем
   через динамический импорт, чтобы не зависеть от сборки. */
async function loadLayout() {
  const file = path.join(__dirname, '../../ting-tv-rn/src/layout.js');
  return import('file://' + file.replace(/\\/g, '/'));
}

const rows = [];
function mark(name, pass, detail) {
  rows.push({ name, pass, detail });
}

const tile = (id, isLocal = false, isSpeaking = false) => ({ id, isLocal, isSpeaking });

(async () => {
  const { layoutFor, pickSpeaker, geometryFor } = await loadLayout();

  /* --- 1. Профиль ТВ не становится спикером ---------------------------- */
  {
    const tiles = [tile('tv', true, true), tile('a'), tile('b')];
    const sp = pickSpeaker(tiles);
    mark('спикер не является профилем ТВ', sp === 'a' || sp === 'b', `получен ${sp}`);

    const lay = layoutFor(tiles, 'tv');
    mark('layoutFor не ставит ТВ в hero', lay.hero && lay.hero.id !== 'tv',
      `hero=${lay.hero && lay.hero.id}`);
    mark('профиль ТВ в зоне self', lay.self && lay.self.id === 'tv',
      `self=${lay.self && lay.self.id}`);
  }

  /* --- 2. Смена говорящего -------------------------------------------- */
  {
    const tiles = [tile('tv', true), tile('a', false, true), tile('b')];
    const sp1 = pickSpeaker(tiles);
    mark('говорящий выбран спикером', sp1 === 'a', `получен ${sp1}`);

    const tiles2 = [tile('tv', true), tile('a'), tile('b', false, true)];
    const sp2 = pickSpeaker(tiles2);
    mark('при смене говорящего спикер меняется', sp2 === 'b', `получен ${sp2}`);

    const lay2 = layoutFor(tiles2, sp2);
    const inRail = (lay2.rail || []).map((t) => t.id);
    mark('прежний спикер ушёл в список', inRail.includes('a'), `rail=${inRail}`);
  }

  /* --- 3. Схемы по числу участников ----------------------------------- */
  {
    const solo = layoutFor([tile('tv', true)], null);
    mark('1 участник: hero нет, self есть', solo.hero === null && solo.self.id === 'tv',
      `mode=${solo.mode}`);

    const duo = layoutFor([tile('tv', true), tile('a')], 'a');
    mark('2 участника: hero=a, self=tv, rail пуст',
      duo.hero.id === 'a' && duo.self.id === 'tv' && duo.rail.length === 0,
      `mode=${duo.mode}`);

    const trio = layoutFor([tile('tv', true), tile('a'), tile('b')], 'a');
    mark('3 участника: hero + rail из 1', trio.hero.id === 'a' && trio.rail.length === 1,
      `mode=${trio.mode} rail=${trio.rail.length}`);

    const quad = layoutFor([tile('tv', true), tile('a'), tile('b'), tile('c')], 'a');
    mark('4 участника: hero + rail из 2', quad.hero.id === 'a' && quad.rail.length === 2,
      `mode=${quad.mode} rail=${quad.rail.length}`);

    const five = [tile('tv', true), tile('a'), tile('b'), tile('c'), tile('d')];
    const grid = layoutFor(five, 'a');
    mark('5 участников: mode=grid, rail включает self',
      grid.mode === 'grid' && grid.rail.some((t) => t.id === 'tv'),
      `mode=${grid.mode} rail=${grid.rail.map((t) => t.id)}`);

    /* --- 4. Ни один участник не теряется ----------------------------- */
    const allIds = new Set();
    if (grid.hero) allIds.add(grid.hero.id);
    grid.rail.forEach((t) => allIds.add(t.id));
    mark('все 5 участников распределены', allIds.size === 5, `ids=${[...allIds]}`);
  }

  /* --- 5. Геометрия не выходит за сцену ------------------------------- */
  {
    const W = 1280;
    const H = 640;
    for (const mode of ['solo', 'duo', 'trio', 'quad', 'grid']) {
      const g = geometryFor(W, H, mode, mode === 'grid' ? 4 : 2, 8);
      if (!g) {
        mark(`геометрия ${mode}`, false, 'null');
        continue;
      }
      const rects = [];
      if (g.hero) rects.push(g.hero);
      if (g.self) rects.push(g.self);
      if (g.rail) rects.push(...g.rail);

      const overflow = rects.some((r) => r.x < -1 || r.y < -1
        || r.x + r.width > W + 1 || r.y + r.height > H + 1);
      mark(`геометрия ${mode}: в пределах сцены`, !overflow,
        `rects=${rects.length}`);

      /* Пересечения: hero и rail не должны накладываться. */
      const overlaps = [];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i];
          const b = rects[j];
          const hit = a.x < b.x + b.width && b.x < a.x + a.width
            && a.y < b.y + b.height && b.y < a.y + a.height;
          if (hit) overlaps.push(`${i}/${j}`);
        }
      }
      mark(`геометрия ${mode}: без пересечений`, overlaps.length === 0,
        overlaps.length ? `пересечения: ${overlaps.join(',')}` : 'ок');
    }
  }

  /* --- 6. Пустой список не падает ------------------------------------- */
  {
    const empty = layoutFor([], null);
    mark('пустой зал не падает', empty.mode === 'empty' && empty.self === null,
      `mode=${empty.mode}`);
  }

  /* --- вывод ---------------------------------------------------------- */
  let fail = 0;
  console.log('');
  for (const r of rows) {
    const tag = r.pass ? 'PASS' : 'FAIL';
    if (!r.pass) fail += 1;
    console.log(`${tag}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
  }
  console.log('');
  console.log(`итого: ${rows.length - fail}/${rows.length}`);

  if (fail) {
    console.log(`ПРОВАЛ: ${fail}`);
    process.exit(1);
  }
  console.log('PASS: раскладка соответствует документу');
})();

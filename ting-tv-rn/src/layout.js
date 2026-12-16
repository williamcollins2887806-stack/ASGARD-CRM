/**
 * Раскладка зала на ТВ — по макету заказчика (тинг 19.11.docx).
 *
 * Требования из документа:
 *   - «закреплённый спикер» (позиция 1) — тот, кто сейчас говорит. Когда
 *     говорит другой участник, он встаёт на место позиции 1, а прежний
 *     уходит в список;
 *   - профиль ТВ (позиция 2) — ВСЕГДА на своём месте, даже когда говорит
 *     сам: его камера не переезжает никогда;
 *   - остальные — в списке справа.
 *
 * Схемы по числу участников:
 *   1        — только профиль ТВ, крупно по центру;
 *   2        — спикер крупно слева + профиль ТВ справа;
 *   3        — спикер крупно сверху + профиль ТВ и третий в ряд снизу;
 *   4        — спикер верх-лево (2/3), профиль ТВ верх-право, двое снизу справа;
 *   5 и более — спикер 2/3 + вертикальный список остальных справа.
 *
 * Модуль чистый: только вычисления, без React и стилей. Так его можно
 * покрыть юнит-тестом без рендера.
 */

/** Доля ширины, которую занимает спикер в режимах 2–4. */
export const HERO_WIDTH_RATIO = 2 / 3;

/** Сколько плиток влезает в правый список без прокрутки (5+ участников). */
export const RAIL_MAX = 6;

/**
 * Выбирает, кто сейчас спикер.
 *
 * Правило из документа: спикер — тот, кто говорит. Если говорит сам ТВ
 * (profile TV), он НЕ становится hero: его позиция закреплена. Тогда hero
 * берётся из других участников, а если никто не говорит — первый удалённый.
 *
 * @param {Array<{id:string,isLocal?:boolean,isSpeaking?:boolean}>} tiles
 * @returns {string|null} id спикера или null
 */
export function pickSpeaker(tiles) {
  if (!tiles || !tiles.length) return null;
  const remotes = tiles.filter((t) => !t.isLocal);
  if (!remotes.length) return null;

  /* Говорящий среди удалённых — приоритет. */
  const speaking = remotes.find((t) => t.isSpeaking);
  if (speaking) return speaking.id;

  /* Никто не говорит: оставляем прежнего по порядку (первый удалённый). */
  return remotes[0].id;
}

/**
 * Раскладка зала.
 *
 * Возвращает зоны, которые рисует Hall:
 *   hero  — крупная плитка спикера (может отсутствовать при 1 участнике);
 *   self  — плитка профиля ТВ (всегда есть);
 *   rail  — массив плиток для списка справа/снизу.
 *
 * @param {Array} tiles — все плитки, профиль ТВ помечен isLocal
 * @param {string|null} speakerId — кто сейчас спикер
 * @returns {{hero:object|null, self:object|null, rail:Array, mode:string}}
 */
export function layoutFor(tiles, speakerId) {
  const list = Array.isArray(tiles) ? tiles : [];
  const self = list.find((t) => t.isLocal) || null;
  const others = list.filter((t) => !t.isLocal);

  /* Спикер не может быть профилем ТВ — его позиция закреплена (требование). */
  let speaker = null;
  if (speakerId) {
    speaker = others.find((t) => t.id === speakerId) || null;
  }
  if (!speaker && others.length) {
    speaker = others.find((t) => t.isSpeaking) || others[0];
  }

  const rest = others.filter((t) => !speaker || t.id !== speaker.id);

  if (!list.length) {
    return { hero: null, self: null, rail: [], mode: 'empty' };
  }

  /* 1 участник — только профиль ТВ, крупно по центру. */
  if (!others.length) {
    return { hero: null, self, rail: [], mode: 'solo' };
  }

  /* 2 участника — спикер слева крупно, профиль ТВ справа. */
  if (others.length === 1) {
    return { hero: speaker, self, rail: [], mode: 'duo' };
  }

  /* 3 участника — спикер сверху крупно, профиль ТВ и третий снизу.
     Это реализуется как hero + rail из двух плиток (self + rest). */
  if (others.length === 2) {
    return { hero: speaker, self, rail: rest, mode: 'trio' };
  }

  /* 4 участника — hero 2/3, справа колонка: профиль ТВ + двое. */
  if (others.length === 3) {
    return { hero: speaker, self, rail: rest, mode: 'quad' };
  }

  /* 5 и более — hero + вертикальный список. Лишние уходят в прокрутку. */
  return {
    hero: speaker,
    self,
    rail: [self, ...rest].filter(Boolean).slice(0, RAIL_MAX),
    railOverflow: Math.max(0, rest.length + (self ? 1 : 0) - RAIL_MAX),
    mode: 'grid',
  };
}

/**
 * Геометрия сцены для конкретного режима.
 *
 * Все размеры в пикселях сцены (уже без отступов). Возвращает прямоугольники,
 * которые Hall раскладывает через absolute — так сетка не зависит от flex
 * и не вылезает за экран.
 *
 * @param {number} width — ширина сцены
 * @param {number} height — высота сцены
 * @param {string} mode — из layoutFor
 * @param {number} railCount — сколько плиток в списке
 * @param {number} gap — отступ между плитками
 */
export function geometryFor(width, height, mode, railCount, gap = 8) {
  if (width <= 0 || height <= 0) return null;

  /* 16:9, вписанный в прямоугольник. */
  const fit16x9 = (w, h) => {
    const byWidth = { width: w, height: (w * 9) / 16 };
    if (byWidth.height <= h) return byWidth;
    return { width: (h * 16) / 9, height: h };
  };

  if (mode === 'solo') {
    /* Один по центру, максимум 70% высоты сцены. */
    const maxH = height * 0.7;
    const box = fit16x9(width * 0.72, maxH);
    return {
      self: { x: (width - box.width) / 2, y: (height - box.height) / 2, ...box },
    };
  }

  if (mode === 'duo') {
    /* Спикер 2/3 ширины слева, профиль ТВ справа. */
    const heroW = (width - gap) * HERO_WIDTH_RATIO;
    const railW = width - gap - heroW;
    const hero = fit16x9(heroW, height);
    const self = fit16x9(railW, height * 0.6);
    return {
      hero: { x: 0, y: (height - hero.height) / 2, ...hero },
      self: { x: heroW + gap, y: (height - self.height) / 2, ...self },
    };
  }

  if (mode === 'trio') {
    /* Спикер сверху крупно, снизу ряд: профиль ТВ + третий. */
    const heroH = (height - gap) * 0.6;
    const railH = height - gap - heroH;
    const hero = fit16x9(width, heroH);
    const cellW = (width - gap) / 2;
    const cell = fit16x9(cellW, railH);
    return {
      hero: { x: (width - hero.width) / 2, y: 0, ...hero },
      rail: [
        { x: (width - (cell.width * 2 + gap)) / 2, y: heroH + gap, ...cell },
        { x: (width - (cell.width * 2 + gap)) / 2 + cell.width + gap, y: heroH + gap, ...cell },
      ],
    };
  }

  /* quad / grid: hero слева 2/3, справа вертикальный список. */
  const heroW = (width - gap) * HERO_WIDTH_RATIO;
  const railW = width - gap - heroW;
  const hero = fit16x9(heroW, height);
  const n = Math.max(1, railCount);
  const railCellH = (height - gap * (n - 1)) / n;
  const railCell = fit16x9(railW, railCellH);

  const railItems = [];
  for (let i = 0; i < railCount; i += 1) {
    railItems.push({
      x: heroW + gap,
      y: i * (railCellH + gap) + (railCellH - railCell.height) / 2,
      ...railCell,
    });
  }

  return {
    hero: { x: 0, y: (height - hero.height) / 2, ...hero },
    rail: railItems,
  };
}

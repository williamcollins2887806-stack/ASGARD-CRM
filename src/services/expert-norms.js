'use strict';
/**
 * expert-norms.js — экспертная норма для позиции, которой нет в справочнике.
 *
 * ── Задача (требование РП 14.11.2026) ─────────────────────────────────────
 * «Если нет нормативов, должен включаться режим экспертных нормативов.
 *  Предлагаю такие позиции отдавать ещё одному агенту с веб-поиском,
 *  который сможет заполнить нормативы. Их если что РП поправит руками».
 *
 * ── Что здесь происходит ─────────────────────────────────────────────────
 * Для позиции без нормы:
 *   1. Ищем в вебе норму выработки по конкретному виду работ
 *      (например «пескоструйная очистка м2 в час норма»).
 *   2. Просим модель превратить найденное в ЧИСЛО с единицей и обоснованием.
 *   3. Сохраняем как ЧЕРНОВИК `work_norm_rates` с basis='expert_web':
 *      - is_active = false (не подменяет проверенные нормы);
 *      - confidence низкая, пока РП не подтвердит;
 *      - в notes — цитата и ссылка источника.
 *
 * ── Почему черновик, а не сразу рабочая норма ────────────────────────────
 * Веб-находка бывает мусорной: маркетинговый текст подрядчика, норма для
 * другого оборудования, простое «от 500 руб/м²». Пускать такое прямо в
 * смету — значит поставить в ТКП цену из рекламы. РП видит предложение,
 * цифру, источник и решает.
 *
 * ── Почему не eval ────────────────────────────────────────────────────────
 * Ответ модели не исполняется как код. Разбираем строго: число + единица
 * из белого списка. Всё остальное — отказ.
 */

const BASIS = 'expert_web';

/** Единицы, которые понимает норма. Всё вне списка — отказ. */
const UNITS = {
  'м2/смену': { calc_kind: 'per_unit_shift', unit: 'м²/смену' },
  'м²/смену': { calc_kind: 'per_unit_shift', unit: 'м²/смену' },
  'м2/час': { calc_kind: 'per_unit_hour', unit: 'м²/ч' },
  'м²/ч': { calc_kind: 'per_unit_hour', unit: 'м²/ч' },
  'м3/смену': { calc_kind: 'per_unit_shift', unit: 'м³/смену' },
  'м³/смену': { calc_kind: 'per_unit_shift', unit: 'м³/смену' },
  // ── Тонны (дефект 15.11.2026) ─────────────────────────────────────────
  // Металлоконструкции в ведомостях идут в тоннах. Единицы в белом списке
  // не было, поэтому 4 позиции #2168 («Демонтаж металлоконструкций 103 т»,
  // «Погрузка … 103 т») получали отказ «единица вне списка», хотя норма в
  // т/смену по ГЭСН существует. Работа есть, часов нет.
  'т/смену': { calc_kind: 'per_unit_shift', unit: 'т/смену' },
  'тонн/смену': { calc_kind: 'per_unit_shift', unit: 'т/смену' },
  'тн/смену': { calc_kind: 'per_unit_shift', unit: 'т/смену' },
  'шт/смену': { calc_kind: 'per_unit_shift', unit: 'шт/смену' },
  'труб/смену': { calc_kind: 'per_unit_shift', unit: 'труб/смену' },
  'трубок/смену': { calc_kind: 'per_unit_shift', unit: 'труб/смену' },
  'пм/смену': { calc_kind: 'per_unit_shift', unit: 'п.м/смену' },
  'п.м/смену': { calc_kind: 'per_unit_shift', unit: 'п.м/смену' },
  'мин/труб': { calc_kind: 'min_per_unit', unit: 'мин/труб' },
  'чел·ч/100 труб': { calc_kind: 'mh_per_unit', unit: 'чел·ч/100 труб' },
  'чел-ч/м2': { calc_kind: 'mh_per_unit', unit: 'чел·ч/м²' },
  'чел·ч/м2': { calc_kind: 'mh_per_unit', unit: 'чел·ч/м²' },
  'чел·ч/м²': { calc_kind: 'mh_per_unit', unit: 'чел·ч/м²' },
  'чел·ч/апп': { calc_kind: 'mh_per_unit', unit: 'чел·ч/апп' },
  'сут/апп': { calc_kind: 'days_per_unit', unit: 'сут/апп.' }
};

/**
 * Разобрать ответ модели в строгую норму.
 *
 * @param {object} ai — ответ модели { value, unit, crew, note }
 * @returns {{ok:boolean, rate:object|null, error:string|null}}
 */
function parseProposal(ai) {
  const o = ai || {};
  const value = Number(String(o.value == null ? '' : o.value).replace(',', '.'));
  if (!(Number.isFinite(value) && value > 0)) {
    return { ok: false, rate: null, error: 'модель не дала числового значения' };
  }
  const unitKey = String(o.unit || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const def = UNITS[unitKey];
  if (!def) {
    return { ok: false, rate: null, error: 'единица вне списка: ' + JSON.stringify(o.unit) };
  }
  // Здравый смысл: выработка 0.01 м²/смену или 1 000 000 м²/смену — мусор.
  const bounds = {
    'м²/смену': [0.5, 5000],
    'м²/ч': [0.1, 1000],
    'м³/смену': [0.1, 500],
    'труб/смену': [1, 5000],
    'п.м/смену': [1, 5000],
    'мин/труб': [0.5, 120],
    'чел·ч/100 труб': [0.5, 500],
    'чел·ч/м²': [0.001, 50],
    'чел·ч/апп': [0.5, 2000],
    'сут/апп.': [0.1, 120],
    // Металл в тоннах: демонтаж/погрузка краном 0,5–50 т/смену,
    // ручная резка — до 5. Больше 200 т/смену физически не бывает.
    'т/смену': [0.05, 200],
    'шт/смену': [0.1, 5000]
  };
  const b = bounds[def.unit];
  if (b && (value < b[0] || value > b[1])) {
    return { ok: false, rate: null, error: 'значение вне разумных границ для ' + def.unit + ': ' + value };
  }
  const crew = o.crew && typeof o.crew === 'object' ? {
    master: Math.max(1, Math.round(Number(o.crew.master) || 1)),
    exec: Math.max(1, Math.round(Number(o.crew.exec) || 3)),
    observer_rule: 'none'
  } : { master: 1, exec: 3, observer_rule: 'none' };

  return {
    ok: true,
    rate: {
      calc_kind: def.calc_kind,
      unit: def.unit,
      value_loose: value,
      value_medium: value,
      value_hard: value,
      crew_json: crew,
      basis: BASIS,
      note: String(o.note || '').slice(0, 500) || null
    },
    error: null
  };
}

/**
 * Подобрать экспертную норму для позиции через веб-поиск.
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.aiProvider
 * @param {object} p.position — { name, category_code, method_code, unit, tech_equip }
 * @param {boolean} [p.allowWeb=true]
 * @returns {Promise<{ok:boolean, rate:object|null, evidence:object|null, error:string|null}>}
 */
async function proposeExpertNorm(p) {
  const o = p || {};
  const pos = o.position || {};
  const name = String(pos.name || '').trim();
  if (!name) return { ok: false, rate: null, evidence: null, error: 'у позиции нет названия' };

  const td = require('./tool-dispatcher');
  // Запрос: вид работ + «норма выработки». Единицы подставляем по факту
  // ведомости, иначе для демонтажа в м³ поиск ищет «м2 в час» и находит
  // покраску (дефект 15.11.2026: демонтаж ж/б оставался без нормы).
  const unitHint = (() => {
    const u = String(pos.unit || '').toLowerCase();
    if (/м3|м³|куб/.test(u)) return 'м3 в смену ЕНиР ГЭСН';
    if (/т\b|тонн/.test(u)) return 'тонн в смену ЕНиР ГЭСН';
    if (/м2|м²|кв/.test(u)) return 'м2 в смену ЕНиР ГЭСН';
    if (/шт|апп|компл/.test(u)) return 'штук в смену ЕНиР ГЭСН';
    return 'норма выработки в смену ЕНиР ГЭСН';
  })();
  const query = name.slice(0, 110) + ' ' + unitHint;
  let web = null;
  if (o.allowWeb !== false) {
    try {
      web = await td.webSearch({ query });
    } catch (e) {
      web = { answer: '', citations: [], note: 'ошибка поиска: ' + e.message };
    }
  }
  if (web && web.stub) {
    return { ok: false, rate: null, evidence: null, error: 'веб-поиск недоступен (stub)' };
  }

  // Модель превращает найденное в число. Промпт узкий: только норма.
  const system = [
    // ── Роль расширена (решение РП 15.11.2026) ──────────────────────────
    // Раньше промпт начинался с «ты нормировщик гидро- и механической
    // очистки», и на демонтаж/откачку/расчистку территории модель отвечала
    // «модель не дала числового значения»: работа не её профиля — значит
    // нормы нет. В итоге 12 позиций #2168 и все 13 услуг #2167 оставались
    // без часов и давали ноль в смете, хотя работы в документе есть.
    //
    // Правило РП: «Даже если не наше — всё равно в ДВ вставить и экспертную
    // норму поставить. Мимир не должен решать за нас, что наше, а что нет».
    //
    // Поэтому роль — нормировщик СМР широкого профиля. Задача та же: назвать
    // норму выработки по справочникам (ЕНиР, ГЭСН, отраслевые), а не решать,
    // нужна ли работа.
    'Ты нормировщик строительных и ремонтных работ: очистка оборудования,',
    'демонтаж, земляные работы, такелаж, расчистка территории, перевозка.',
    'Задача: по описанию работы и результатам поиска назвать НОРМУ ВЫРАБОТКИ.',
    'Отвечай ТОЛЬКО JSON: {"value": число, "unit": "единица", "crew": {"master":1,"exec":3}, "category_code": "код или null", "method_code": "код или null", "note": "обоснование и источник"}',
    'Разрешённые единицы: ' + Object.keys(UNITS).join(', '),
    'Разрешённые category_code: avo, boilers, chem_circuits, insulation, mount, pipelines, plates, repair_weld, towers_hvac, tubes, vent_sewer, vessels.',
    'Если вид работ НЕ относится ни к одной категории — верни category_code: null. Не подгоняй под ближайшую.',
    // Ключевое: норму просят ВСЕГДА, даже если категории нет. null — только
    // когда поиск реально ничего не дал, а не «это не наша тема».
    'Норму назови ВСЕГДА, если в источниках есть хоть какая-то выработка:',
    'демонтаж — м3/смену или т/смену, расчистка — м2/смену, перевозка — т/смену.',
    // Единица нормы обязана совпадать с единицей ведомости. Иначе норма
    // «0,41 м3/смену» ложится на объём «103 т» и даёт 2 010 чел·ч вместо ~200
    // (дефект 15.11.2026, тендер 2168).
    'ЕДИНИЦА НОРМЫ ОБЯЗАНА СОВПАДАТЬ С ЕДИНИЦЕЙ ВЕДОМОСТИ:',
    'если в ведомости тонны — дай т/смену, если м3 — м3/смену, если м2 — м2/смену.',
    'Пересчитывать объёмные единицы в весовые нельзя — верни null и укажи причину.',
    // ── Демонтаж металлоконструкций (дефект 16.11.2026, тендер 2168) ─────
    // На «Демонтаж металлоконструкций, 103 т» модель отвечала «не дала
    // числового значения», хотя норма есть: ГЭСН сборник 9 (металлические
    // конструкции), ГЭСН 46 (реконструкция), ЕНиР Е-22 (резка металла).
    // Подсказываем справочники прямо — модель не догадывается, что искать.
    'Для демонтажа МЕТАЛЛА смотри ГЭСН сб.9, ГЭСН 46, ЕНиР Е-22: разборка',
    'металлоконструкций даёт примерно 0.5–5 т за смену на звено (зависит от',
    'сечения, высоты и способа резки). Дай значение в т/смену, не возвращай null.',
    'category_code: null допустим — тогда норма идёт как экспертная без категории.',
    'Только если поиск совсем пуст — верни {"value": null}.',
    'Не бери норму из рекламы подрядчика и не пересчитывай из цены.'
  ].join('\n');

  const user = [
    'Работа: ' + name,
    'Категория: ' + String(pos.category_code || '—') + ', метод: ' + String(pos.method_code || '—'),
    'Единица объёма в ведомости: ' + String(pos.unit || '—'),
    'Технология: ' + String(pos.tech_equip || '—'),
    '',
    'Что нашёл поиск:',
    String((web && web.answer) || '(пусто)').slice(0, 2500),
    '',
    'Ссылки: ' + ((web && web.citations) || []).map((c) => c.url || c).slice(0, 4).join('; ')
  ].join('\n');

  let ai = null;
  try {
    const res = await o.aiProvider.complete({
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 500,
      temperature: 0,
      expectJson: true,
      reasoning: { enabled: false }
    });
    const txt = String((res && res.text) || '');
    const m = txt.match(/\{[\s\S]*\}/);
    ai = m ? JSON.parse(m[0]) : null;
  } catch (e) {
    return { ok: false, rate: null, evidence: null, error: 'модель: ' + e.message };
  }
  if (!ai) return { ok: false, rate: null, evidence: null, error: 'модель вернула не JSON' };

  const parsed = parseProposal(ai);
  if (!parsed.ok) return { ok: false, rate: null, evidence: null, error: parsed.error };

  return {
    ok: true,
    rate: parsed.rate,
    // Категория от модели — нужна для позиций без категории. Если модель
    // сказала null, вызывающий код решает: не подгонять под ближайшую.
    category_code: ai && typeof ai.category_code === 'string' ? ai.category_code : null,
    method_code: ai && typeof ai.method_code === 'string' ? ai.method_code : null,
    evidence: {
      query,
      answer: String((web && web.answer) || '').slice(0, 1200),
      citations: ((web && web.citations) || []).slice(0, 5),
      model: (ai && ai.note) || null
    },
    error: null
  };
}

/**
 * Сохранить предложение как ЧЕРНОВИК нормы (is_active = false).
 *
 * @param {object} db
 * @param {object} p — { category_code, method_code, position_name, rate, evidence }
 * @returns {Promise<{ok:boolean, id:number|null, error:string|null}>}
 */
async function saveDraftRate(db, p) {
  const o = p || {};
  const rate = o.rate || {};
  let cat = String(o.category_code || '').trim();

  // ── Категория не определена (дефект 16.11.2026, тендер 2167) ─────────────
  // Расчистка территории (кустарник, камыш, пни) — не наш профиль по
  // категориям справочника: там очистка оборудования, а не земляные работы.
  // Модель определяла верную категорию по смыслу, но в схему она не
  // попадала, и норма не сохранялась вовсе («нет категории»).
  //
  // Раньше это означало тупик: эксперт находит норму с цитатой ГЭСН,
  // а применить её нельзя. Теперь такие работы идут в категорию `expert` —
  // она для норм, которым нет места в основном справочнике. Расчёт по ним
  // всё равно требует подтверждения РП.
  if (!cat) cat = 'expert';

  const code = 'expert_' + cat + '_' + String(o.method_code || 'any') + '_'
    + Date.now().toString(36).slice(-6);
  const notes = [
    rate.note || '',
    'предложено веб-поиском ' + new Date().toISOString().slice(0, 10),
    o.evidence && o.evidence.query ? 'запрос: ' + o.evidence.query : null,
    o.evidence && o.evidence.citations && o.evidence.citations.length
      ? 'источники: ' + o.evidence.citations.map((c) => (c && (c.url || c.title)) || c).slice(0, 3).join('; ')
      : null,
    'ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ РП — норма не проверена'
  ].filter(Boolean).join(' | ').slice(0, 1500);

  try {
    // ── Идемпотентность (дефект 15.11.2026) ─────────────────────────────
    // Каждый прогон вставлял НОВУЮ строку, даже если норма для этой работы
    // уже найдена: справочник распухал (9 → 10 → 12 записей), а веб-поиск
    // на том же названии давал другое число (0,7 → 0,8 → 0,5), поэтому
    // Σ чел·ч скакала 4145 → 5879 → 7229 → 8743. РП не мог опереться на
    // цифру, которая меняется от прогона к прогону.
    //
    // Теперь: есть черновик с тем же названием и единицей — обновляем его,
    // а не плодим копии. Первое найденное значение становится опорным.
    const existing = await db.query(
      `SELECT id FROM work_norm_rates
        WHERE basis = 'expert_web' AND name = $1 AND unit = $2
        LIMIT 1`,
      [String(o.position_name || '').slice(0, 200), rate.unit || 'м²/смену']
    ).catch(() => ({ rows: [] }));
    if (existing.rows.length) {
      // ── Заморозка: найденное один раз НЕ перезаписываем (16.11.2026) ───
      // Раньше здесь стоял UPDATE: каждый прогон искал норму заново и
      // перезаписывал значение. На 2127 одна и та же работа получала
      // 11 897 → 17 476 → 25 744 → 34 623 чел·ч в четырёх прогонах подряд:
      // срок скакал 111 → 155 → 208 дней, а вместе с ним ФОТ и цена в ТКП.
      // РП не мог опереться на цифру, которая меняется от запуска к запуску.
      //
      // Правило: первое найденное значение — опорное. Оно живёт, пока РП
      // сам не поправит норму в справочнике (`is_active = true` или ручная
      // правка). Повторный поиск по тому же названию возвращает СУЩЕСТВУЮЩУЮ
      // норму, а не новое случайное число.
      return { ok: true, id: existing.rows[0].id, error: null, updated: false, frozen: true };
    }

    const ins = await db.query(
      `INSERT INTO work_norm_rates
         (category_code, method_code, code, name, unit, calc_kind,
          rate_loose, rate_medium, rate_hard, rate_default,
          crew_json, basis, notes, is_active, confidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$10,$11,$12,false,$13)
       RETURNING id`,
      [
        cat,
        String(o.method_code || '') || null,
        code,
        String(o.position_name || rate.unit || 'экспертная норма').slice(0, 200),
        rate.unit || 'м²/смену',
        rate.calc_kind || 'per_unit_shift',
        rate.value_loose, rate.value_medium, rate.value_hard,
        JSON.stringify(rate.crew_json || { master: 1, exec: 3, observer_rule: 'none' }),
        rate.basis || BASIS,
        notes,
        0.3
      ]
    );
    return { ok: true, id: ins.rows[0] && ins.rows[0].id, error: null };
  } catch (e) {
    return { ok: false, id: null, error: e.message };
  }
}

module.exports = { proposeExpertNorm, parseProposal, saveDraftRate, UNITS, BASIS };

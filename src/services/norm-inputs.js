'use strict';

/**
 * Перевод объёма позиции ДВ в входы нормы.
 * ═══════════════════════════════════════════════════════════════════════════
 * КОРЕНЬ (06.11.2026). Раньше маршрут `tkp_quick` подбирал входы нормы
 * списком «если категория такая — подставь такие-то значения», и часть
 * значений была ВЫДУМАНА:
 *
 *     cycles: 2, dn_mm: 159, manways: 2, cells: 1,
 *     diameter_mm: 25, length_m: 6, boilers: 1, apparatus: 1
 *
 * Последствия — не косметика:
 *   • трудоёмкость считалась по чужому диаметру (25 мм) и чужой длине (6 м);
 *   • у тендера 2131 (28 трубных позиций с реальной длиной 2.9–4.6 м)
 *     норма вообще не сработала: в ДВ диаметр лежит в `dn_mm`, а норма
 *     трубок читает `diameter_mm` — ключи не совпали, и 31 позиция
 *     осталась без расчёта;
 *   • «cycles: 2» на химии означало два цикла промывки там, где в ТЗ
 *     мог быть один — то есть заведомо завышенная трудоёмкость.
 *
 * Теперь источник правды — сама норма: `work_norm_categories.input_schema_json`
 * объявляет поля (key/label/unit/optional) для каждого метода. Мы только
 * раскладываем по ним объём из ДВ и параметры пересчёта. Чего в ДВ нет —
 * не подставляем: норма честно ответит «Укажите Ø, мм», и РП дополнит.
 *
 * Так это работает на ЛЮБОМ тендере и для любого метода, включая новые,
 * которые появятся в каталоге позже.
 */

/** Число из ДВ: только положительное, иначе null (не 0 и не выдумка). */
function posNum(x) {
  const n = Number(x);
  return n > 0 ? n : null;
}

/**
 * Число для сравнений: 0 при мусоре/пустом (18.11.2026).
 *
 * Здесь стоял вызов `num(...)`, которого в модуле нет — функция из другого
 * файла. Ошибка проявлялась только на категориях с `cycles`/`cycle_count`:
 * расчёт чисел циклов падал с ReferenceError, и норма не считалась.
 */
function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
}

/** Что за единица измерения пришла из ВОР. */
function classifyUnit(unit) {
  // Нормализация: убираем пробелы и точки, которые ставят в ВОР по-разному
  // («п.м.», «п. м.», «м.п.», «п.м»). Без этого «п.м.» не распознавалось
  // как погонный метр и уходило пустым (тендер 2127, каналы 450 п.м.).
  const raw = String(unit || '').trim();
  const u = raw.toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(/\/$/, '');

  const isM3 = u.includes('м³') || u.includes('м3') || u.includes('куб');
  const isM2 = u.includes('м²') || u.includes('м2') || u.includes('кв');
  // Тонны: объём задан массой, пересчитывается в м³ через плотность.
  // Без этого признака позиция «1353 т» уходила пустой (тендер 2127, шлак).
  const isTon = /^(т|тн|тонн|тонна|тонны)$/.test(u);
  const isLitre = /^(л|литр|литров|литры)$/.test(u);
  const isTube = u.includes('труб');
  const isJoint = u.includes('стык') || u.includes('шов');
  const isPlate = u.includes('пластин');
  const isSection = u.includes('секц');
  const isPiece = /шт|компл|аппарат/.test(u);
  // Погонный метр: «пм», «погм», «мп», просто «м», а также «метр/метров».
  // ВАЖНО: проверяем ПОСЛЕ м²/м³ — иначе объём уедет в длину.
  const isRunM = !isM3 && !isM2 && (
    /^(пм|погм|ппм|мп|м|метр|метров|метра)$/.test(u)
  );
  return { raw, isM3, isM2, isTon, isLitre, isTube, isJoint, isPlate, isSection, isPiece, isRunM };
}

/**
 * Построить входы нормы для позиции ДВ.
 *
 * @param {object} pos — позиция ДВ (volume, unit, category_code, method_code,
 *   conversion_params)
 * @param {object} [catalog] — loadCatalog(): { categories: [...] }
 * @returns {object} inputs для tryNormPreviewForEstimate
 */
function inputsForPosition(pos, catalog) {
  const p = pos || {};
  const v = Number(p.volume) || 0;
  const cat = String(p.category_code || '');
  const method = String(p.method_code || '');
  const unit = classifyUnit(p.unit);

  // ── Явные входы нормы, введённые человеком в карточке (23.11.2026) ─────
  // Раньше единственным источником были объём и `conversion_params`, поэтому
  // 13 услуг из 42 были недостижимы: норма просила Ду трубы, число стыков,
  // объём контура или циклы, а в ведомости таких колонок нет и спросить
  // было негде. Теперь карточка может передать их напрямую в `norm_inputs`.
  //
  // Приоритет — за человеком: если он вписал Ду 159, это главнее любого
  // пересчёта из объёма. Пустые/мусорные значения отбрасываем.
  const explicit = (p.norm_inputs && typeof p.norm_inputs === 'object') ? p.norm_inputs : {};

  // ── Что человек вводит в колонке «Сколько» для этой категории ──────────
  // `volume_unit` в `methods_json` объявляет, какую величину ждёт расчёт:
  // у ёмкостей это м3, у градирни м2, у трубного пучка трубки. Нужна, чтобы
  // не подставлять объём объекта туда, где норма ждёт объём СИСТЕМЫ:
  // #2174 — сосуд 120 м³ подставил `volume_m3` и в норму отопления, и она
  // посчитала 120 м³ «объёма системы» из ниоткуда.
  const declaredVolumeUnit = (() => {
    const schema = catalog && Array.isArray(catalog.categories)
      ? catalog.categories.find((c) => c && c.code === cat) : null;
    let methods = (schema && schema.methods_json) || [];
    if (typeof methods === 'string') {
      try { methods = JSON.parse(methods) || []; } catch (_) { methods = []; }
    }
    const hit = Array.isArray(methods) ? methods.find((m) => m && m.code === method) : null;
    return String((hit && hit.volume_unit) || '').trim().toLowerCase();
  })();

  // Объёма нет — отдаём пусто. Иначе в норму уходил «surface_m2: 0»
  // и она считала ноль работ вместо честного «укажите объём».
  if (!(v > 0)) return {};

  // Параметры пересчёта из ДВ. Только реальные: «средних по отрасли» нет.
  const cp = p.conversion_params || {};
  // Геометрия может лежать и в conversion_params, и в корне позиции:
  // парсер ведомости пишет length_m/dn_mm/tubes наверх, а рассчитанные
  // значения — в conversion_params. Раньше читались ТОЛЬКО conversion_params,
  // и норма ГДО просила «Укажите длину трубки» у 314 позиций, хотя длина
  // в ведомости была (Е714: 2000 мм).
  const realDn = posNum(cp.dn_mm) || posNum(p.dn_mm);
  // ── Длина трубки: если её нет, но известны объём п.м и число трубок ─────
  // Дефект 14.11.2026 (тендер 2138): 56 позиций уходили в «Укажите длину
  // трубки, м», хотя длина ВЫЧИСЛЯЕТСЯ из документа: объём в погонных метрах
  // уже равен N × L, значит L = объём / N. Это не догадка — это ровно тот
  // пересчёт, который заказчик сделал сам, когда писал «5474.91 п.м».
  // Пример: 707.5 п.м / 283 трубки = 2.5 м.
  const explicitTubesForLen = posNum(p.tubes) || posNum(cp.tubes);
  const realLenBase = posNum(cp.length_m) || posNum(p.length_m);
  const derivedLen = (() => {
    if (realLenBase) return realLenBase;
    if (!(explicitTubesForLen > 0) || !(v > 0)) return null;
    if (!/[пп]\.?\s*м|пог/i.test(String(p.unit || ''))) return null;
    const l = v / explicitTubesForLen;
    // Отсекаем физически невозможное: трубка от 0.1 до 30 м.
    return l >= 0.1 && l <= 30 ? Math.round(l * 1000) / 1000 : null;
  })();
  const realLen = realLenBase || derivedLen;
  const realThick = posNum(cp.thickness_mm);
  const realAreaPlate = posNum(cp.area_per_plate_m2);
  const realDensity = posNum(cp.density_t_m3);

  /**
   * Значение для поля схемы. null → поля нет в ДВ, ключ не ставим.
   *
   * Разделение важное:
   *   • объёмные поля получают объём ТОЛЬКО при совпадающей единице
   *     (м³ → volume_m3, м² → surface_m2, трубки → tubes);
   *   • параметры пересчёта (Ø, длина, толщина, плотность) — из ДВ;
   *   • поля сценария (cycles, manways, cells, boilers, apparatus, points,
   *     objects, lifts) в ВОР не приходят. Их не выдумываем — пусть норма
   *     попросит, а РП решит.
   */
  function valueFor(key) {
    const k = String(key);

    // ── Явный ввод человека — высший приоритет (23.11.2026) ──────────────
    // Карточка передаёт поля, которых нет в ведомости (Ду, стыки, циклы,
    // объём контура, число пластин). Если РП их вписал, пересчёт из объёма
    // их не перебивает: человек смотрел на объект, а формула — нет.
    if (Object.prototype.hasOwnProperty.call(explicit, k)) {
      const ex = explicit[k];
      if (typeof ex === 'boolean') return ex;
      if (ex !== '' && ex != null) {
        const n = Number(String(ex).replace(',', '.'));
        if (Number.isFinite(n) && n > 0) return n;
        if (typeof ex === 'string' && ex.trim()) return ex.trim();
      }
    }

    // ── Параметры пересчёта ────────────────────────────────────────────────
    if (k === 'diameter_mm' || k === 'dn_mm') return realDn;
    if (k === 'length_m') {
      // Два разных смысла: длина одной трубки и длина трубы/сети/реза.
      //
      // Дефект 14.11.2026 (тендер 2138): модель записывала единицу «п.м»
      // вместо «п.м трубок», поэтому `isTube` был false, а `isRunM` true —
      // и в длину уходил ОБЪЁМ (5475 м вместо 6.09 м). Норма ГДО считает
      // по длине трубки, поэтому сроки раздувались на порядок.
      //
      // Правило: если в ДВ есть ЯВНАЯ длина трубки и известно число трубок,
      // это длина ОДНОЙ трубки — она главнее единицы измерения.
      if (realLenBase && explicitTubesForLen > 0) return realLen;
      if (unit.isTube) return realLen;
      // ── У трубного пучка объём в погонных метрах — это ДЛИНА ВСЕХ ТРУБОК,
      // а не длина одной трубки (23.11.2026).
      //
      // Здесь стояло `return v`, и 500 п.м уходили в норму как «длина
      // трубки = 500 м». Проверка единиц (`checkUnitMatchesNorm`) в этот
      // момент делила те же 500 п.м на ту же «длину» и получала
      // «500 п.м / 500 м на трубку = 1 трубок»: правдоподобные 9 чел·ч
      // вместо честного «укажите длину одной трубки». Ошибка была тихой,
      // поэтому важна: число на экране выглядело нормальным.
      //
      // Отдаём null — норма попросит длину трубки, и РП впишет её в поле
      // (оно есть в карточке для категории tubes). Если длина уже выведена
      // из «п.м ÷ число трубок» (`derivedLen`), она выше и верна.
      //
      // ── Но не выбрасываем выведенную длину (23.11.2026) ────────────────
      // Верификатор: 707.5 п.м + `tubes=283` давали «Укажите длину трубки»,
      // хотя длина 2.5 м выводится арифметикой из тех же данных (это ровно
      // тот пересчёт, который заказчик сделал сам). Условие `return null`
      // стояло ДО `derivedLen` и обнуляло её.
      const tubeBundle = cat === 'tubes' || (cat === 'avo' && method === 'tubes');
      if (tubeBundle && unit.isRunM) {
        // Для трубного пучка `realLen` — это длина ОДНОЙ трубки. Она либо
        // задана явно, либо выведена из объёма и числа трубок. Если ни того,
        // ни другого нет — честно просим ввести (иначе норма посчитает
        // «500 п.м» длиной одной трубки и занизит часы в разы).
        return realLen > 0 ? realLen : null;
      }
      return unit.isRunM ? v : realLen;
    }
    if (k === 'thickness_mm') return realThick;
    if (k === 'area_per_plate_m2') return realAreaPlate;
    if (k === 'density_t_m3') return realDensity;

    // ── Объёмные ───────────────────────────────────────────────────────────
    // Тонны и литры приводим к м³, если в ДВ есть плотность. Без плотности
    // поле остаётся пустым: норма попросит параметр, а не посчитает наугад.
    // Это НЕ выдумка — плотность пришла из ДВ (conversion_params).
    if (k === 'volume_m3' || k === 'circuit_m3') {
      // ── Объявленная единица шага главнее догадки по объёму (23.11.2026) ──
      // У категорий, где объём вводится как «объём системы/контура», а не
      // как объём чистимого объекта, объём из ведомости подставлять нельзя.
      //
      // #2174: сосуд 120 м³ (vessels.clean) подставил `volume_m3` и в норму
      // системы отопления — 120 м³ «объёма системы» из ниоткуда. Правило
      // простое: `volume_unit` категории говорит, что человек вводит в
      // колонке «Сколько» — только эту единицу и переводим в м3.
      //
      // ── Но блокировать надо ТОЛЬКО прямое чтение объёма (23.11.2026) ────
      // Первая версия этой заглушки выходила из функции целиком, и у
      // категорий с `volume_unit: "циклы"` (boilers.chem, chem_circuits.cip,
      // plates.chem_cip) объём контура не считался НИКОГДА: «Сколько» там
      // означает число циклов, а не м³, поэтому `matches` всегда false.
      // Три работавших метода начали отвечать «Укажите объём контура, м³» —
      // регресс, найденный верификатором 25.11.2026.
      //
      // Правило: смотрим на ФАКТИЧЕСКУЮ единицу ввода, а не на объявленную.
      // Если человек вписал «10 м³» — это объём, и он главнее объявленного
      // «циклы»: значит объём контура он знает. Если вписал «2 цикла» —
      // объёма тут нет, брать нельзя.
      const volumeUnitInput = !!(unit.isM3 || unit.isTon || unit.isLitre);
      const blockDirectVolume = !volumeUnitInput;
      if (!blockDirectVolume) {
        if (unit.isM3) return v;
        if (unit.isTon && realDensity) return Math.round((v / realDensity) * 100) / 100;
        if (unit.isLitre) return Math.round((v / 1000) * 100) / 100;
      }
      // ── Объём контура из геометрии аппарата (16.11.2026, заявка 1016) ──
      // Заказчик даёт «Поверхность теплообмена 774 м2, диаметр 1181.7 мм,
      // длина 7305 мм», а норма CIP просит объём контура в м³. Оставить
      // поле пустым — значит отказаться считать при полных данных.
      //
      // Объём полости цилиндра считается точно: π × (D/2)² × L. Входные
      // числа — из документа (conversion_params), не выдуманные.
      if (k === 'circuit_m3') {
        const dnMm = realDn || posNum(p.conversion_params && p.conversion_params.dn_mm)
          || posNum(p.dn_mm);
        const lenM = realLen || posNum(p.conversion_params && p.conversion_params.length_m)
          || posNum(p.length_m);
        if (dnMm > 0 && lenM > 0) {
          const dM = dnMm / 1000;
          const vol = Math.round((Math.PI * dM * dM / 4 * lenM) * 1000) / 1000;
          if (vol > 0) return vol;
        }
      }
      return null;
    }
    if (k === 'surface_m2') return unit.isM2 ? v : null;

    // ── Счётные из ВОР ─────────────────────────────────────────────────────
    // ── Число трубок ≠ погонные метры (дефект 14.11.2026, тендер 2138) ────
    // Единица «п.м трубок» содержит слово «труб», поэтому `isTube` = true и
    // в `tubes` уезжал ОБЪЁМ (5474.91), а не число трубок. Норма
    // `tubes_min_per_tube` умножает на это минуты на трубку — и вместо
    // 899 трубок получала 5474 «трубок», раздув срок в 6 раз.
    //
    // Правило: число трубок берётся из ЯВНОГО поля позиции (`p.tubes`).
    // Объём в погонных метрах — это длина, а не количество.
    if (k === 'tubes') {
      const explicit = posNum(p.tubes) || posNum(cp.tubes);
      if (explicit) return Math.round(explicit);
      // Единица «трубки/шт» без погонных метров — объём И ЕСТЬ число трубок.
      let countUnit = unit.isTube && !unit.isRunM && !/(п\.?м|пог\.?м)/i.test(unit.raw);
      // ── АВО «Трубки секции»: «шт» здесь значит трубки (25.11.2026) ──────
      // У категории `tubes` правило «шт = трубки» уже было (дефект 21.11),
      // а у `avo/tubes` — нет. Норма просит «Укажите трубки (или секции ×
      // трубок/секц.)», и человек писал 500 шт, а расчёт этого не видел:
      // услуга «Трубки секции» была недостижима (нашёл верификатор).
      if (cat === 'avo' && method === 'tubes' && unit.isPiece && !unit.isRunM) {
        countUnit = true;
      }
      return countUnit ? v : null;
    }
    if (k === 'joints') return unit.isJoint ? v : null;
    if (k === 'plates') return unit.isPlate ? v : null;
    if (k === 'sections') return unit.isSection ? v : null;
    if (k === 'qty') {
      // Только штуки. Тонны в qty отдавать НЕЛЬЗЯ: норма `dismount_to_shift`
      // считается в шт/смену (0.65), и 103 «штуки» вместо 103 т дали бы
      // чудовищную ошибку. Демонтаж по массе идёт через mass_t и норму
      // с единицей т/смену, а не через qty.
      return unit.isPiece ? v : null;
    }
    // Масса: только если объём реально в тоннах. Иначе — не выдумываем.
    if (k === 'mass_t') return unit.isTon ? v : null;

    // ── Сценарий: в ВОР не приходит ────────────────────────────────────────
    //
    // Исключение — `cycles` для химической промывки (заявка 1016): в ТЗ
    // числа циклов нет, а без него норма CIP не считает вовсе. Один цикл —
    // базовая практика (заполнить, прогнать, промыть, нейтрализовать).
    // Ставим 1 и помечаем позицию: РП увидит «по умолчанию» и поправит.
    if (k === 'cycles' || k === 'cycle_count') {
      const declared = posNum(p.cycles)
        || posNum(p.conversion_params && p.conversion_params.cycles);
      if (declared > 0) return Math.round(declared);
      // ── «Сколько» = циклы (23.11.2026) ─────────────────────────────────
      // `chem_circuits.cip` и `boilers.chem` объявляют `volume_unit: "циклы"`:
      // в колонке «Сколько» человек пишет число циклов, а не м³. Раньше это
      // значение не читалось, и норма получала дефолтный 1 цикл — для двух
      // циклов промывки часы занижались вдвое.
      if (declaredVolumeUnit === 'циклы' && /^(цикл|циклов|цикла)$/.test(
        String(p.unit || unit.raw || '').trim().toLowerCase())) {
        return Math.round(v);
      }
      // Есть объём контура или площадь — минимальный цикл имеет смысл.
      const hasVolume = realDn > 0 && realLen > 0
        || num(cp.surface_m2) > 0 || num(p.volume) > 0;
      if (hasVolume) { p.cycles_defaulted = 1; return 1; }
      return null;
    }
    return null;
  }

  // Схема категории — источник правды.
  const schema = catalog && Array.isArray(catalog.categories)
    ? catalog.categories.find((c) => c && c.code === cat)
    : null;
  const methods = (schema && schema.input_schema_json && schema.input_schema_json.methods) || {};
  const methodSchema = methods[method] || null;

  const out = {};

  if (methodSchema && Array.isArray(methodSchema.fields)) {
    for (const f of methodSchema.fields) {
      if (!f || !f.key) continue;
      const val = valueFor(f.key);
      if (val != null && val !== '') out[f.key] = val;
    }
    // Параметры пересчёта кладём ВСЕГДА, даже если схема их не перечислила:
    // они нужны движку пересчёта единиц (м²→м³ по толщине, т→м³ по
    // плотности), а не самому расчёту нормы. Выдумки здесь нет — только
    // то, что пришло из ДВ.
    if (realThick && out.thickness_mm == null) out.thickness_mm = realThick;
    if (realDensity && out.density_t_m3 == null) out.density_t_m3 = realDensity;
    if (realAreaPlate && out.area_per_plate_m2 == null) out.area_per_plate_m2 = realAreaPlate;

    // Если объём не попал в ожидаемое поле нормы (например «т», «дюймы»),
    // отдаём измеренную единицу и значение — движок пересчёта (unit-convert)
    // сам приведёт их к тому, что ждёт норма, либо честно попросит параметр
    // (плотность, толщину). Без этого позиция в тоннах уходила пустой.
    const { expectedInputField } = require('./work-norms');
    const expected = expectedInputField(cat, method, null, null);
    if (expected && out[expected] == null && v > 0) {
      out._measured_unit = unit.raw || String(p.unit || '').trim();
      out._measured_value = v;
    }
    // ── Число циклов для CIP (дефект 16.11.2026, заявка 1016) ───────────
    // Схема нормы `cip` объявляет `cycles` обязательным. В ТЗ числа циклов
    // нет — только «водооборотный цикл» про охлаждающую воду, и позиция
    // упиралась в «Укажите число циклов» при известном объёме контура.
    //
    // Один цикл — базовая практика CIP (заполнить, прогнать, промыть,
    // нейтрализовать). Ставим 1 и помечаем: РП увидит пометку и поправит,
    // если заказчик требует больше. Без этого работа не считается вовсе.
    //
    // ВАЖНО: этот блок стоит ДО раннего return ниже — иначе для методов со
    // схемой (а `cip` со схемой) он недостижим.
    if (String(expected || '') === 'cycles' || String(expected || '') === 'cycle_count') {
      const declared = posNum(p.cycles)
        || posNum(p.conversion_params && p.conversion_params.cycles);
      if (declared > 0) out.cycles = Math.round(declared);
      else if (num(out.circuit_m3) > 0 || num(out.surface_m2) > 0) {
        out.cycles = 1;
        p.cycles_defaulted = 1;
      }
    }
    // ── «шт» в категории трубных пучков = трубки (21.11.2026) ───────────
    // В ведомостях #2172 и #2170 объём задан «3388 шт» / «4000 шт», а норма
    // ждёт `tubes`. Схема метода перечисляет `tubes`, но `valueFor('tubes')`
    // не узнаёт «шт» — и позиция получала «Укажите число трубок» при живом
    // числе в ДВ. Для категории `tubes` другого смысла у «шт» нет.
    if (cat === 'tubes' && out.tubes == null && unit.isPiece && v > 0) {
      out.tubes = v;
    }
    // Единица объёма и название — нужны выбору нормы (см. пояснение ниже,
    // у второго return). Без них на 2167 все пять видов расчистки получали
    // ОДНУ норму: скоринг не знал ни единицы, ни названия работы.
    if (unit.raw && !out.unit) out.unit = unit.raw;
    if (p.name && !out._pos_name) out._pos_name = String(p.name).slice(0, 300);
    return out;
  }

  // Схемы нет (новый метод, которого ещё нет в каталоге) — отдаём объём
  // под ходовые имена. Это не выдумка: все ключи означают РОВНО тот объём,
  // что в ДВ, а норма читает только свой. Лишний ключ безвреден.
  if (unit.isM3) { out.volume_m3 = v; out.circuit_m3 = v; }
  if (unit.isM2) out.surface_m2 = v;
  // Число трубок — только из явного поля, не из объёма в погонных метрах
  // (см. пояснение в valueFor: «п.м трубок» ломало норму кратностью).
  const explicitTubes = posNum(p.tubes) || posNum(p.conversion_params && p.conversion_params.tubes);
  if (explicitTubes) out.tubes = Math.round(explicitTubes);
  else if (unit.isTube && !unit.isRunM && !/(п\.?м|пог\.?м)/i.test(unit.raw)) out.tubes = v;
  // ── «шт» для трубных пучков = трубки (21.11.2026) ─────────────────────
  // В ведомостях #2172 и #2170 объём задан как «3388 шт» / «4000 шт», а не
  // «трубок». Норма ждёт `tubes`, и без него отвечала «Укажите число
  // трубок» — при том что число в ДВ есть. Категория tubes не бывает про
  // что-то другое, поэтому «шт» здесь — это трубки.
  else if (p.category_code === 'tubes' && unit.isPiece) out.tubes = v;
  else if (p.category_code === 'tubes' && !unit.isRunM && /^шт|штук|штук[аи]?$/i.test(unit.raw || '')) {
    out.tubes = v;
  }
  if (unit.isJoint) out.joints = v;
  if (unit.isPlate) out.plates = v;
  if (unit.isSection) out.sections = v;
  if (unit.isPiece) out.qty = v;
  if (realDn) out.diameter_mm = realDn;
  if (realLen) out.length_m = realLen;
  if (realThick) out.thickness_mm = realThick;
  if (unit.isRunM) out.length_m = out.length_m || v;

  // ── Единица объёма — для выбора нормы (дефект 16.11.2026, тендер 2167) ──
  // previewCalc выбирает норму по совпадению единицы с объёмом («м²/смену»
  // под объём в м²). Без этого поля он брал первую норму категории: на 2167
  // расчистка 27 400 м² считалась по норме «13,3 м³/смену» — перепутаны
  // площадь и объём, и вся работа выходила в 24 722 чел·ч вместо ~330.
  //
  // `_measured_unit` остаётся как есть (его ждут другие проверки), `unit`
  // добавляем для подбора нормы.
  if (unit.raw) out.unit = unit.raw;

  // ── Число циклов для CIP (дефект 16.11.2026, заявка 1016) ─────────────
  // «Химическая промывка конденсатора Е1602» (774 м², объём контура 8 м³)
  // упиралась в «Укажите число циклов». В ТЗ числа циклов нет — там только
  // «водооборотный цикл» про охлаждающую воду.
  //
  // Один цикл промывки — базовая практика CIP: контур заполняется, раствор
  // циркулирует, промывается, нейтрализуется. Без числа работа не считается
  // вовсе, хотя объём контура известен из геометрии.
  //
  // Ставим 1 и помечаем в позиции: РП увидит «циклов: 1 (по умолчанию)» и
  // поправит, если заказчик требует два-три. Это не догадка о цифре — это
  // минимальное значение, при котором норма вообще имеет смысл.
  const cyclesDeclared = posNum(p.cycles)
    || posNum(p.conversion_params && p.conversion_params.cycles);
  if (cyclesDeclared) out.cycles = Math.round(cyclesDeclared);
  else if (out.circuit_m3 > 0) {
    out.cycles = 1;
    p.cycles_defaulted = 1;
  }
  // Единица объёма и название работы — для выбора нормы (дефект 16.11.2026).
  // Категория `expert` не имеет методов, поэтому идёт ЭТОЙ веткой (без схемы).
  // Без этих полей previewCalc не мог сопоставить ни единицу, ни название, и
  // на 2167 все пять видов расчистки получали одну норму 181 м²/смену.
  if (unit.raw && !out.unit) out.unit = unit.raw;
  if (p.name && !out._pos_name) out._pos_name = String(p.name).slice(0, 300);
  return out;
}

module.exports = { inputsForPosition, classifyUnit };

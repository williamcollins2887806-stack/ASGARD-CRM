'use strict';
/**
 * mtr-refine.js — слияние уточнённой ведомости с уже существующей.
 *
 * ── Зачем отдельный модуль ────────────────────────────────────────────────
 * Когда РП дополняет объёмы словами или файлом, модель возвращает полную
 * ведомость заново. Просто заменить `positions` нельзя: РП мог уже
 * подтвердить строки, вписать объём руками или поправить название.
 * Поэтому слияние, а не перезапись.
 *
 * ── Правило слияния ───────────────────────────────────────────────────────
 *   совпало по ключу  → старая строка главная, но ПУСТЫЕ поля заполняются
 *                       из новой (объём, единица, диаметр, длина, трубки);
 *   не совпало        → строка добавляется (модель нашла новую работу);
 *   пропало из новой  → не удаляем: РП мог добавить её сознательно.
 *
 * Ключ — нормализованное имя. Оно единственное стабильно: id модель
 * перенумеровывает от вызова к вызову.
 */

/** Нормализация имени для сопоставления: регистр, кавычки, пробелы. */
function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[«»"'`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[|,;:.]+\s*$/g, '')
    .trim();
}

/**
 * Ключ «аппарат + метод» для сопоставления, когда имена не совпали дословно.
 *
 * ── Зачем (дефект 14.11.2026, тендер 2162) ───────────────────────────────
 * Модель, уточняя объёмы, ПЕРЕИМЕНОВЫВАЕТ позиции: «Комбинированная
 * химическая очистка маслоохладителя МБ-63-90 (ст. №3)» → «Промывка
 * контура маслоохладителя МБ-63-90 (поз. 1)». Точное сравнение имён не
 * находит пару, и дозаполнение ДОБАВЛЯЕТ пять новых строк вместо того,
 * чтобы вписать объём в существующие. Ведомость удваивается, а объёмы
 * остаются пустыми.
 *
 * Ключ берёт то, что модель не меняет: ТИП аппарата и его обозначение
 * (МБ-63-90, МП-165-150-1, ПСГ №1, ЗИА BORZIG). Метод (очистка/промывка)
 * в ключ не входит: это одно и то же действие, названное по-разному.
 *
 * @param {object} p — позиция
 * @returns {string|null}
 */
function apparatusKey(p) {
  const pos = p || {};
  const name = String(pos.name || '').toLowerCase();
  if (!name) return null;

  // Обозначение аппарата: «МБ-63-90», «МП-165-150-1», «ДА-301», «510НЕ32».
  const marks = name.match(/[а-яёa-z]{1,4}[-\s]?\d{1,4}(?:[-\s]\d{1,4})*/gi) || [];
  // Позиция: «ст. №3», «поз. 1», «№2».
  const num = (name.match(/(?:ст\.|поз\.|№)\s*(\d+)/i) || [])[1] || null;
  // Тип аппарата — существительное ИЛИ известная аббревиатура. Аббревиатуры
  // тоже тип: «ПСГ №1» и «подогреватель ПСГ №1» — один аппарат.
  //
  // Порядок важен: если в названии есть И полное слово, И аббревиатура
  // («подогреватель ПСГ»), берём ПОЛНОЕ слово — оно однозначнее. Иначе
  // «подогреватель ПСГ» и «ПСГ» получат разные ключи (тендер 2162).
  const full = name.match(/(подогревател\w*|маслоохладител\w*|теплообменник\w*|конденсатор\w*|холодильник\w*|испарител\w*|абсорбер\w*|котёл|котел\w*|резервуар\w*|сепаратор\w*|колонн\w*|деаэратор\w*|экономайзер\w*|утилизатор\w*|бак\b|бункер\w*|ёмкост\w*|емкост\w*)/i);
  if (full) return ['type:' + full[1], marksKey(name)].join('|');

  // Аббревиатура → каноническое имя аппарата. «ПСГ» и «подогреватель» —
  // одно и то же, иначе дозаполнение не находит пару.
  const ABBR = {
    псг: 'подогревател', пгх: 'холодильник', гмо: 'трубн', авд: 'установка',
    зиа: 'испарител', аво: 'аво', рвс: 'резервуар', бпмф: 'емкост', бпво: 'емкост'
  };
  const abbr = (name.match(/(?:^|[^а-яё])(псг|пгх|гмо|авд|зиа|аво|рвс|бпмф|бпво)(?=[^а-яё]|$)/i) || [])[1];
  if (abbr) return ['type:' + (ABBR[abbr.toLowerCase()] || abbr.toLowerCase()), marksKey(name)].join('|');

  if (marksKey(name) === '-') return null;
  return ['mark', marksKey(name)].join('|');
}

/** Обозначение аппарата в нормализованном виде: «МБ-63-90», «510НЕ32». */
function marksKey(name) {
  const marks = String(name || '').match(/[а-яёa-z]{1,4}[-\s]?\d{1,4}(?:[-\s]\d{1,4})*/gi) || [];
  const mark = marks.filter((m) => /\d/.test(m) && !/^(ст|поз)[-\s]?\d/i.test(m))
    .map((m) => m.toLowerCase().replace(/\s+/g, '-'))
    .sort()
    .join('+');
  return mark || '-';
}

/** Номер аппарата отдельно: «ст. №3» → 3. Нужен, когда аппаратов несколько. */
function apparatusNum(p) {
  const name = String((p && p.name) || '').toLowerCase();
  const m = name.match(/(?:ст\.|поз\.|№)\s*(\d+)/i);
  return m ? m[1] : null;
}

/** Поле пустое? 0 и false — валидные значения, их нельзя считать пустотой. */
function isEmpty(v) {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
}

/**
 * Какие поля разрешено добирать из новой строки.
 * Всё, что РП мог осознанно выбрать, добирается только когда пусто.
 */
const FILLABLE = [
  'volume', 'unit', 'measured_unit', 'measured_value',
  'tubes', 'clean_count', 'dn_mm', 'length_m',
  'objects', 'objects_count', 'period', 'period_start', 'period_end',
  'tech_equip', 'method_code', 'method_name', 'category_code', 'category_name',
  'conversion_params', 'volume_proof', 'fouling'
];

/**
 * Сливает свежую ведомость в существующую.
 *
 * @param {Array} prev — текущие позиции сессии
 * @param {Array} fresh — позиции от модели после уточнения
 * @returns {{positions:Array, added:number, filled:number, touched:string[]}}
 */
function mergeRefinedPositions(prev, fresh) {
  const old = Array.isArray(prev) ? prev : [];
  const next = Array.isArray(fresh) ? fresh : [];

  if (!old.length) {
    return {
      positions: next,
      added: next.length,
      filled: 0,
      touched: next.map((p) => p && p.name).filter(Boolean)
    };
  }
  if (!next.length) {
    // Модель не нашла ничего нового — оставляем как есть, ничего не теряем.
    return { positions: old, added: 0, filled: 0, touched: [] };
  }

  const byKey = new Map();
  const byApparatus = new Map();
  const byApparatusNum = new Map();
  old.forEach((p, i) => {
    const k = normName(p && p.name);
    if (!k) return;
    if (!byKey.has(k)) byKey.set(k, i);
    // Второй ключ: аппарат без метода. Нужен, когда модель переименовала
    // «химическую очистку» в «промывку контура» — иначе дозаполнение
    // добавляет дубли вместо заполнения объёма (тендер 2162).
    const ak = apparatusKey(p);
    if (!ak) return;
    const an = apparatusNum(p);
    const nk = ak + '|' + (an || '-');
    if (!byApparatusNum.has(nk)) byApparatusNum.set(nk, i);
    // Однотипные аппараты: запоминаем ВСЕ индексы, чтобы понять, один он или
    // несколько. Если один — пара находится без номера.
    const list = byApparatus.get(ak) || [];
    list.push(i);
    byApparatus.set(ak, list);
  });

  const positions = old.map((p) => Object.assign({}, p));
  const touched = [];
  let added = 0;
  let filled = 0;

  next.forEach((f) => {
    if (!f || !f.name) return;
    const k = normName(f.name);
    let idx = byKey.get(k);
    if (idx === undefined) {
      const ak = apparatusKey(f);
      if (ak) {
        // Сначала точная пара по аппарату И номеру.
        const an = apparatusNum(f);
        if (an && byApparatusNum.has(ak + '|' + an)) {
          idx = byApparatusNum.get(ak + '|' + an);
        } else {
          // Номера нет или не совпал. Сливаем, если аппарат в единственном
          // экземпляре — либо если номер есть только у ОДНОЙ стороны
          // («ПСГ №1» и «ПСГ»: у второй номер просто не указан).
          const list = byApparatus.get(ak) || [];
          const numbered = list.filter((i) => apparatusNum(positions[i]));
          if (list.length === 1) idx = list[0];
          else if (list.length > 1 && !an && numbered.length === 1) idx = numbered[0];
        }
      }
    }

    if (idx === undefined) {
      // Новая работа: добавляем, сохраняя id от модели (или генерим).
      positions.push(Object.assign({}, f, {
        _refined: true,
        _refined_at: new Date().toISOString()
      }));
      byKey.set(k, positions.length - 1);
      const akNew = apparatusKey(f);
      if (akNew) byApparatus.set(akNew, positions.length - 1);
      added += 1;
      touched.push(f.name);
      return;
    }

    const cur = positions[idx];
    let rowChanged = false;
    FILLABLE.forEach((field) => {
      if (isEmpty(cur[field]) && !isEmpty(f[field])) {
        cur[field] = f[field];
        rowChanged = true;
        filled += 1;
      }
    });
    if (rowChanged) {
      // Помечаем, что строка дополнена автоматически — РП видит источник.
      cur._refined = true;
      cur._refined_at = new Date().toISOString();
      touched.push(cur.name);
    }
    positions[idx] = cur;
  });

  return { positions, added, filled, touched };
}

module.exports = { mergeRefinedPositions, normName, FILLABLE };

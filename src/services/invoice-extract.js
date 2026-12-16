'use strict';

/**
 * V398 (Часть II): извлечение реквизитов счёта из текста (OCR/письмо) + валидаторы.
 * ═══════════════════════════════════════════════════════════════════════════
 * Класс дефекта, который это закрывает (FAIL F3 плана): прежний промпт просил
 * только карточку клиента — номера/даты/сумм/НДС/ИНН/КПП/БИК/р-с не извлекалось.
 * Здесь — детерминированные регулярки по русскому счёту + контрольные проверки:
 *   • ИНН   — 10 или 12 цифр + контрольная сумма;
 *   • КПП   — 9 цифр (формат XXXXYYZZZ);
 *   • БИК   — 9 цифр;
 *   • р/с, к/с — 20 цифр;
 *   • инвариант gross = net + vat (если распознаны).
 * Суммы НЕ угадываются: нет явного числа — поле пустое.
 */

/** Контрольная сумма ИНН (10 или 12 цифр). */
function validInn(inn) {
  const s = String(inn || '').replace(/\D/g, '');
  if (s.length !== 10 && s.length !== 12) return false;
  const d = s.split('').map(Number);
  if (s.length === 10) {
    const w = [2, 4, 10, 3, 5, 9, 4, 6, 8];
    const c = w.reduce((a, ww, i) => a + d[i] * ww, 0) % 11 % 10;
    return c === d[9];
  }
  const w1 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const w2 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c1 = w1.reduce((a, ww, i) => a + d[i] * ww, 0) % 11 % 10;
  const c2 = w2.reduce((a, ww, i) => a + d[i] * ww, 0) % 11 % 10;
  return c1 === d[10] && c2 === d[11];
}

const validKpp = (v) => /^\d{9}$/.test(String(v || '').replace(/\D/g, ''));
const validBik = (v) => /^\d{9}$/.test(String(v || '').replace(/\D/g, ''));
const validAccount = (v) => /^\d{20}$/.test(String(v || '').replace(/\D/g, ''));

/**
 * Очистить название контрагента, НЕ разрывая парные кавычки.
 * Дефект (найден тестом 19.10.2026): наивное `.replace(/[»"',;]+$/, '')` превращало
 * «ООО «РОМАШКА»» в «ООО «РОМАШКА» (без закрывающей) — парная кавычка рвалась.
 * Снимаем только хвостовую пунктуацию и НЕПАРНУЮ закрывающую кавычку.
 */
function tidyCounterpartyName(s) {
  let nm = String(s || '').trim();
  nm = nm.replace(/[,;.]+$/, '').trim();
  // Если открывающих «не меньше», чем закрывающих — пара цела, ничего не режем.
  const open = (nm.match(/«/g) || []).length;
  const close = (nm.match(/»/g) || []).length;
  if (close > open) nm = nm.replace(/»+$/, '').trim();
  // Одинарные " — снимаем только непарную (нечётное число).
  if ((nm.match(/"/g) || []).length % 2 === 1) nm = nm.replace(/"+$/, '').trim();
  return nm;
}

/** Нормализовать сумму «123 456,78» / «123456.78» → число. */
function parseSum(v) {
  const s = String(v || '').replace(/\s/g, '').replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * V406 (FAIL верификатора 17.10.2026): извлечь ПОЗИЦИИ счёта детерминированно,
 * без AI. Классический формат российского счёта (одна строка = позиция):
 *   «1. Дрель аккумуляторная Makita DDF482 2 шт x 8 000,00 = 16 000,00»
 *   «Бур SDS-plus 8x160   10   шт   300,00   3 000,00»
 *   «Кабель ВВГ 3х2,5   м   120,50   12 050,00»
 * Возвращаем [{name, quantity, unit, unit_price, sum}]. Суммы не выдумываем:
 * нет цены — строка не берётся (номенклатура без цены бесполезна для поиска).
 * @param {string} text
 * @returns {Array<{name:string, quantity:number|null, unit:string|null, unit_price:number, sum:number|null}>}
 */
function extractInvoiceLines(text) {
  const t = String(text || '');
  const out = [];
  const seen = new Set();
  const prevLines = [];
  let idx = 0;
  const UNIT = '(?:шт|компл|кг|м|мм|см|м2|м3|л|уп|пач|рул|набор|ед|пог\\.?\\s*м|т|г|пар)';
  // Число с группировкой тысяч пробелом/неразрывом и копейками.
  const NUM = '\\d{1,3}(?:[ \\u00a0]\\d{3})*(?:[.,]\\d{1,2})?';
  for (const rawLine of t.split(/\r?\n/)) {
    const line = rawLine.trim();
    // V544-fix4: pdf-parse кладёт наименование и числа на РАЗНЫЕ строки
    // («Systeme Electric ЩРН-П-24 24 модуля» \n «1 шт.2 734,00222 734,00»).
    // Копим ПОСЛЕДНИЕ текстовые строки и берём самую длинную — артикул и
    // обрывки названия идут отдельными строками, полное название информативнее.
    if (line) {
      if (/[а-яёa-z]{3,}/i.test(line)
        && !/^(итого|всего|ндс|сумма|в том числе|к оплате|на сумму|№|no\b)/i.test(line)
        && !/^\d+\s*шт/i.test(line)) {
        prevLines.push(line);
        if (prevLines.length > 4) prevLines.shift();
      }
    }
    if (line.length < 6 || line.length > 400) continue;
    // Служебные строки итогов/шапки не позиции.
    if (/^(итого|всего|ндс|сумма|в том числе|к оплате|всего к оплате|на сумму)/i.test(line)) continue;

    // ── Паттерн C (V408, живой тест 18.10.2026): таблица с разделителями «|».
    // Формат Wildberries/Ozon: «| 1 | Жидкий ключ ВАЛЕРА, 650 мл | 6 | шт | 590.00 | 22% | 3 540.00 |».
    // Колонки: [№] Наименование Кол-во Ед. Цена [Ставка НДС] Сумма.
    if (line.includes('|')) {
      const cells = line.split('|').map((x) => x.trim()).filter((x, i, arr) => !(x === '' && (i === 0 || i === arr.length - 1)));
      // Ждём минимум: наименование + кол-во + цена (+ сумма) — отбрасываем шапку таблицы.
      if (cells.length >= 4 && !/наименован|кол-?во|ед\.?\s*изм|цена|всего|ставка/i.test(line)) {
        // V411: строки БАНКОВСКИХ реквизитов не являются позициями товара —
        // на живом скане «| ИНН 2310155505 | КПП 234801001 | Сч. № | 40702… |»
        // давало фальшивую 5-ю позицию с нулевой суммой.
        if (/БИК|Сч\.\s*№|корр|расч[её]тн|банк|филиал|КПП|ИНН\s*\d/i.test(line)) continue;
        if (/^\|?\s*[^|]*Поставщик|Грузоотправитель|Покупатель|Грузополучатель/i.test(line)) continue;
        const nums = cells.map((x) => x.replace(/[ \u00a0]/g, ''));
        const nameCell = cells.find((x) => /[а-яёa-z]{3,}/i.test(x) && !/^(шт|компл|кг|м|мм|см|л|уп|пач|рул|набор|ед|т|г|пар)$/i.test(x));
        // Номер строки в начале таблицы («1», «2») — НЕ количество: отбрасываем его.
        const hasLeadingNo = /^\d+[.)]?$/.test(cells[0] || '');
        const scanFrom = hasLeadingNo ? 1 : 0;
        // Единица измерения — надёжный ориентир: количество стоит СРАЗУ перед ней.
        const UNIT_RE = /^(шт|компл|кг|м|мм|см|м2|м3|л|уп|пач|рул|набор|ед|т|г|пар)$/i;
        const unitIdx = cells.findIndex((x) => UNIT_RE.test(x));
        let qtyIdx = -1;
        if (unitIdx > 0 && /^\d+(?:[.,]\d+)?$/.test(nums[unitIdx - 1]) && !/%/.test(cells[unitIdx - 1])) {
          qtyIdx = unitIdx - 1;
        } else {
          // Фолбэк (нет единицы измерения): первое число после наименования,
          // но НЕ код товара. V411 (живой скан 18.10.2026): в счетах есть колонка
          // «Код» («04284») — она принималась за количество, и вся арифметика
          // позиций разваливалась. Код распознаём по ведущему нулю / длине / ведущей
          // позиции сразу после номера строки.
          for (let i = scanFrom; i < cells.length; i++) {
            if (nameCell && cells[i] === nameCell) continue;
            const v = nums[i];
            if (!/^\d+(?:[.,]\d+)?$/.test(v) || /%/.test(cells[i])) continue;
            if (/^0\d/.test(v)) continue;              // 04284 — код, не количество
            if (/^\d{5,}$/.test(v)) continue;          // длинный артикул
            if (i === scanFrom && hasLeadingNo && cells.length > 5 && /^\d{3,}$/.test(v)) continue; // код сразу после №
            qtyIdx = i; break;
          }
        }
        // Цена и сумма — числа с копейками или разделителем тысяч; проценты НДС не берём.
        const moneyIdx = [];
        cells.forEach((cell, i) => {
          if (/%/.test(cell)) return;                       // «22%» — ставка, не сумма
          if (i === qtyIdx) return;
          const v = nums[i];
          if (!/^\d{1,3}(?:[ \u00a0]?\d{3})*(?:[.,]\d{1,2})?$/.test(v)) return;
          if (!/[.,]|\d{3}/.test(v)) return;                // цена без копеек и без тысяч — пропускаем
          moneyIdx.push(i);
        });
        const priceIdx = moneyIdx.length >= 2 ? moneyIdx[moneyIdx.length - 2] : moneyIdx[0];
        const sumIdx = moneyIdx.length >= 2 ? moneyIdx[moneyIdx.length - 1] : null;
        const qty = qtyIdx >= 0 ? parseSum(nums[qtyIdx]) : null;
        const price = priceIdx != null ? parseSum(nums[priceIdx]) : null;
        const sum = sumIdx != null ? parseSum(nums[sumIdx]) : null;
        const name = (nameCell || '').trim().replace(/[.,;:]+$/, '');
        // Позиция без цены/суммы — не товар (артефакт таблицы).
        // 09.12.2026: дедуп по одному имени выкидывал реальные дубли строк
        // (#565: два одинаковых худи XL по 5000 → сумма позиций −5000).
        // Ключ = имя+цена+сумма+порядковый индекс позиции.
        const pipeKey = `${name.toLowerCase()}|${price}|${sum}|${idx}`;
        if (name.length >= 3 && price > 0 && sum != null && sum > 0 && !seen.has(pipeKey)) {
          const unitCell = cells.find((x) => /^(шт|компл|кг|м|мм|см|м2|м3|л|уп|пач|рул|набор|ед|т|г|пар)$/i.test(x));
          seen.add(pipeKey);
          out.push({ name: name.slice(0, 300), quantity: qty, unit: unitCell || null, unit_price: price, sum });
          idx += 1;
          continue;
        }
      }
    }

    // ── Паттерн D (V544-fix4, 03.12.2026): pdf-parse БЕЗ пробелов между столбцами.
    //
    // Реальный счёт ЛЕ МОНЛИД: pdf-parse отдаёт строку
    //   «2 шт.38,002276,00»  =  2 | шт. | 38,00 | 22 | 76,00
    // Между столбцами нет ни одного пробела — все предыдущие паттерны (A/B/C)
    // требуют разделители и такую строку не видят. Именно из-за этого разбор
    // шёл эвристикой, склеивал «2 734,00» с «24» и давал 222 734 ₽ вместо 2 734 ₽.
    //
    // Разбор по «хвосту»: <qty> <unit> <price> <НДС%> <sum>, где цена и сумма
    // могут содержать пробел-разделитель тысяч.
    {
      const tail = line.match(
        /(\d+(?:[.,]\d+)?)\s*(шт\.?|компл\.?|кг|мм|см|м2|м3|м|л|уп\.?|пач\.?|рул\.?|набор|ед\.?|т|г|пар)\s*\.?\s*([\d]{1,3}(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(\d{1,2})\s*%?\s*([\d]{1,3}(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*$/i
      );
      if (tail) {
        const cutAt = line.indexOf(tail[0]);
        // Наименование: либо перед числами в этой же строке, либо (частый случай
        // pdf-parse) в ПРЕДЫДУЩЕЙ строке — «Systeme Electric ЩРН-П-24 24 модуля».
        const inlineName = cutAt > 0 ? line.slice(0, cutAt).trim() : '';
        // Из накопленных строк берём самую длинную: в счёте название разбито
        // на несколько строк («Автоматический выключатель Dekraft» + модель).
        const bestPrev = prevLines
          .filter((s) => s.length >= 3)
          .sort((a, b) => b.length - a.length)[0] || '';
        const combined = inlineName
          ? (bestPrev && !inlineName.includes(bestPrev) ? `${bestPrev} ${inlineName}` : inlineName)
          : bestPrev;
        const name = String(combined || '')
          .replace(/^\d+\s*/, '')                       // номер строки/артикул в начале
          .replace(/[.,;:]+$/, '');
        const qty = parseSum(tail[1]);
        const unit = tail[2].replace(/\.$/, '');
        const price = parseSum(tail[3]);
        const rate = Number(tail[4]);
        const sum = parseSum(tail[5]);
        // Проверка арифметикой: qty × price должно давать sum (±2 %). Иначе это
        // не табличная строка, а случайный текст — не берём.
        const calc = qty != null && price > 0 ? qty * price : null;
        const arithOk = calc != null && sum != null && sum > 0
          && Math.abs(calc - sum) / Math.max(sum, 1) <= 0.02;
        // Ставка НДС должна быть правдоподобной (0..30).
        const rateOk = Number.isFinite(rate) && rate >= 0 && rate <= 30;
        // Ключ включает цену и сумму: в счёте реально бывает несколько строк
        // «Автоматический выключатель Dekraft» с разными моделями/ценами —
        // дедуп по одному имени выкидывал их как «повтор».
        // V544-fix5 (04.12.2026): скан Устиновой #492 даёт ОДНУ позицию дважды,
        // потому что pdf-parse размечает строку таблицы по-разному:
        //   «|Аренда части нежилого здания, площадью 129,9кв.м., |услуга. 75»
        //   «[Аренда части нежилого здания, площадью 129,9кв.м., расположенной 1|услуга. 75»
        // Мусорные символы `| [ ]` попадают В ИМЯ, ключи расходятся, и строка
        // вставляется дважды → сумма позиций удваивается (150 000 против 75 000)
        // и заявку блокирует гейт «позиции ≠ сумма».
        // Ключ дедупа считаем по ОЧИЩЕННОМУ имени: только буквы и цифры.
        const nameKey = name.toLowerCase().replace(/[^a-zа-яё0-9]/gi, '');
        const key = `${nameKey}|${price}|${sum}`;
        if (name.length >= 3 && price > 0 && arithOk && rateOk && !seen.has(key)) {
          seen.add(key);
          out.push({ name: name.slice(0, 300), quantity: qty, unit, unit_price: price, sum });
          // Название израсходовано — следующая позиция берёт свои строки,
          // иначе «Din рейка 200» приклеивалась ко всем последующим.
          prevLines.length = 0;
          continue;
        }
      }
    }

    // ── Паттерн E (V544-fix4, 03.12.2026): услуги с «Без НДС», суммы с минусом.
    //
    // Реальный счёт АО «ТРИВИО» (#511/#512):
    //   «1услуги-4 720,50Без НДС-4 720,50»
    //   «1сут8 591,000%8 591,00»
    //   «1услуги250,00Без НДС250,00»
    // Столбцы снова склеены (pdf-parse без пробелов), но ставка НДС здесь —
    // ТЕКСТ «Без НДС» или «0%», а суммы бывают ОТРИЦАТЕЛЬНЫМИ (возвраты
    // билетов). Старые паттерны минус не понимали вовсе.
    {
      const tailE = line.match(
        /(\d+(?:[.,]\d+)?)\s*(услуги|услуга|сут\.?|шт\.?|компл\.?|кг|м2|м3|м|л|ед\.?)\s*(-?\s*[\d]{1,3}(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*(?:Без\s*НДС|\d{1,2}\s*%)\s*(-?\s*[\d]{1,3}(?:[ \u00a0]\d{3})*(?:[.,]\d{1,2})?)\s*$/i
      );
      if (tailE) {
        const cutAt = line.indexOf(tailE[0]);
        const inlineName = cutAt > 0 ? line.slice(0, cutAt).trim() : '';
        const bestPrev = prevLines
          .filter((s) => s.length >= 3)
          .sort((a, b) => b.length - a.length)[0] || '';
        const combined = inlineName || bestPrev;
        const name = String(combined || '').replace(/^\d+\s*/, '').replace(/[.,;:]+$/, '');
        const qty = parseSum(tailE[1]);
        const unit = String(tailE[2]).toLowerCase().replace(/\.$/, '');
        // Минус — знак ВОЗВРАТА, а не разделитель: «-4 720,50» → -4720.50.
        const price = parseSum(tailE[3]);
        const sum = parseSum(tailE[4]);
        const key = `${name.toLowerCase()}|${price}|${sum}`;
        // Сумма может быть нулевой/отрицательной (возврат) — принимаем, если
        // арифметика сходится по модулю.
        const calc = qty != null ? qty * price : null;
        const arithOk = calc != null && sum != null
          && Math.abs(Math.abs(calc) - Math.abs(sum)) / Math.max(Math.abs(sum), 1) <= 0.02;
        // В счетах с возвратами реально бывают строки с ОДИНАКОВЫМИ ценой и
        // суммой, но разными услугами («сервисный сбор 250» трижды). Дедуп
        // по имени+цене+сумме выкидывал такие строки — поэтому ключ включает
        // порядковый номер уже собранных позиций, а от повторов защищает
        // проверка «та же строка текста» (lineKey).
        const lineKey = `${idx}|${key}`;
        if (name.length >= 3 && unit && arithOk && !seen.has(lineKey)) {
          seen.add(lineKey);
          out.push({
            name: name.slice(0, 300), quantity: qty, unit,
            unit_price: price, sum
          });
          idx += 1;
          prevLines.length = 0;
          continue;
        }
      }
    }

    // Паттерн A: «… <qty> <unit> x <price> = <sum>»
    let m = line.match(new RegExp('^(?:\\d+[.)]\\s*)?(.+?)\\s+(\\d+(?:[.,]\\d+)?)\\s*' + UNIT + '?\\s*[xх×*]\\s*(' + NUM + ')\\s*(?:=|—|-)?\\s*(' + NUM + ')?\\s*$', 'i'));
    if (!m) {
      // ── V544-fix4 (03.12.2026): таблица «Кол-во | Ед. | Цена | НДС % | Сумма».
      //
      // Реальный счёт ЛЕ МОНЛИД (#517): «2 шт.  38,00  22  76,00».
      // Старый паттерн B ожидал «unit qty price sum» и НЕ допускал ставку НДС
      // между ценой и суммой — строка не разбиралась вовсе, и дальше в дело
      // шёл эвристический разбор, который склеил цену «2 734,00» с количеством
      // «24» из другого столбца → 222 734 ₽ вместо 2 734 ₽. Из-за этого сумма
      // позиций (227 300) не сходилась с счётом (6 235) и отправка блокировалась.
      //
      // Здесь кол-во идёт ПЕРЕД единицей (у ЛЕ МОНЛИД так), ставка НДС
      // опциональна и не участвует в цене.
      m = line.match(new RegExp(
        '^(?:\\d+[.)]\\s*)?(.+?)\\s+(\\d+(?:[.,]\\d+)?)\\s*(' + UNIT + ')\\.?\\s+(' + NUM + ')\\s+(?:\\d{1,2}\\s*%?\\s+)?(' + NUM + ')\\s*$', 'i'
      ));
      if (m) {
        const name = m[1].trim().replace(/[.,;:]+$/, '');
        const qty = parseSum(m[2]);
        const price = parseSum(m[4]);
        const sum = parseSum(m[5]);
        {
          const k = `${name.toLowerCase()}|${price}|${sum}|${idx}`;
          if (name.length >= 3 && price > 0 && sum > 0 && !seen.has(k)) {
            seen.add(k);
            out.push({ name: name.slice(0, 300), quantity: qty, unit: m[3], unit_price: price, sum });
            idx += 1;
          }
        }
        continue;
      }
      // Паттерн B: «… <unit> <qty> <price> <sum>» (табличная форма без «x»)
      m = line.match(new RegExp('^(?:\\d+[.)]\\s*)?(.+?)\\s+' + UNIT + '\\s+(\\d+(?:[.,]\\d+)?)\\s+(' + NUM + ')\\s+(' + NUM + ')\\s*$', 'i'));
      if (m) {
        const name = m[1].trim().replace(/[.,;:]+$/, '');
        const qty = parseSum(m[2]);
        const price = parseSum(m[3]);
        const sum = parseSum(m[4]);
        const k = `${name.toLowerCase()}|${price}|${sum}|${idx}`;
        if (name.length >= 3 && price > 0 && !seen.has(k)) {
          seen.add(k);
          out.push({ name: name.slice(0, 300), quantity: qty, unit: null, unit_price: price, sum });
          idx += 1;
        }
      }
      continue;
    }
    const name = m[1].trim().replace(/[.,;:]+$/, '');
    const qty = parseSum(m[2]);
    const price = parseSum(m[3]);
    const sum = m[4] ? parseSum(m[4]) : null;
    // Отбрасываем мусор: имя-число, служебные слова, цена 0.
    if (name.length < 3 || /^\d+$/.test(name) || /^(итого|всего|ндс)/i.test(name)) continue;
    if (!(price > 0)) continue;
    // 09.12.2026: одинаковые наименования с одной ценой — разные строки счёта
    // (#565 два худи XL), дедуп только по имени ломал сумму позиций.
    const kA = `${name.toLowerCase()}|${price}|${sum}|${idx}`;
    if (seen.has(kA)) continue;
    seen.add(kA);
    idx += 1;
    const unitM = line.match(new RegExp('\\d+(?:[.,]\\d+)?\\s*(' + UNIT + ')\\b', 'i'));
    out.push({ name: name.slice(0, 300), quantity: qty, unit: unitM ? unitM[1] : null, unit_price: price, sum });
  }
  return out;
}

/**
 * V544-fix4b (03.12.2026): отфильтровать «позиции» из БИТОГО текстового слоя.
 *
 * На PDF с псевдографикой (счёт БАП Хромдет, #471 — «оDмление копии паcl]орта»)
 * разбор выдаёт одну строку без цены и без количества, зато с суммой. Она не
 * даёт сверить позиции с итогом и блокирует отправку.
 *
 * Правило: позиция без цены/количества допустима, ТОЛЬКО если она одна и её
 * сумма равна сумме счёта (сводная строка «Лицензионное вознаграждение» или
 * «Предоплата за услуги питания» — это законное содержание счёта).
 *
 * @param {Array} lines
 * @param {number} amount сумма счёта
 * @returns {Array} очищенный список
 */
function dropBrokenLines(lines, amount) {
  const arr = Array.isArray(lines) ? lines : [];
  if (!arr.length) return arr;
  const looksBroken = (name) => {
    const s = String(name || '');
    if (!s) return true;
    if (/[\[\]{}<>|\\]/.test(s)) return true;                                  // обломки таблицы
    if (/[\u0400-\u04FF][a-zA-Z]|[a-zA-Z][\u0400-\u04FF]/.test(s)) return true; // «оDмление», «cl]орта»
    return false;
  };
  return arr.filter((l) => {
    const p = Number(l && l.unit_price);
    const q = Number(l && l.quantity);
    const s = Number(l && l.sum);
    const noPrice = !Number.isFinite(p) || p === 0;
    const noQty = !Number.isFinite(q) || q === 0;
    const hasSum = Number.isFinite(s) && s !== 0;
    if (!(noPrice && noQty && hasSum)) return true;      // нормальная позиция
    const amt = Number(amount) || 0;
    const isSingleTotal = arr.length === 1 && amt > 0 && Math.abs(s - amt) < 0.02;
    return isSingleTotal && !looksBroken(l && l.name);
  });
}

const MONTHS_RU = {
  января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6,
  июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12
};

/**
 * Дата счёта из короткой подсказки (тема письма, первая строка).
 * Инцидент Ситилинк 05–06.11.2026: PDF с битым текстовым слоем → OCR/repair
 * вытащил номер и сумму, но не дату; в теме было «Счет … от 05.11.2026».
 * Без даты строка улетала в конец реестра (sort invoice_date NULLS LAST).
 *
 * @param {string} hint
 * @returns {string|null} YYYY-MM-DD
 */
function extractInvoiceDateFromHint(hint) {
  const s = String(hint || '').trim();
  if (!s) return null;
  // «от 05.11.2026», «от 5/11/26», «от 05-11-2026»
  const dmNum = s.match(/от\s*(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})\b/i);
  if (dmNum) {
    const dd = dmNum[1].padStart(2, '0');
    const mm = dmNum[2].padStart(2, '0');
    const yy = dmNum[3].length === 2 ? `20${dmNum[3]}` : dmNum[3];
    const mi = Number(mm), di = Number(dd);
    if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) return `${yy}-${mm}-${dd}`;
  }
  // «от 5 ноября 2026», «от 13 октября 2026 г.»
  const dmText = s.match(/от\s*(\d{1,2})\s+([а-яё]+)\s+(\d{4})/i);
  if (dmText) {
    const mm = MONTHS_RU[String(dmText[2] || '').toLowerCase()];
    const di = Number(dmText[1]);
    if (mm && di >= 1 && di <= 31) {
      return `${dmText[3]}-${String(mm).padStart(2, '0')}-${String(di).padStart(2, '0')}`;
    }
  }
  return null;
}

/**
 * Извлечь реквизиты из текста счёта.
 * @param {string} text
 * @returns {{inn:string|null,kpp:string|null,bik:string|null,rs:string|null,ks:string|null,
 *   bank_name:string|null,invoice_number:string|null,invoice_date:string|null,
 *   amount_gross:number|null,amount_net:number|null,vat_amount:number|null,has_vat:boolean|null,
 *   counterparty_name:string|null,confidence:number}}
 */
function extractInvoice(text, opts) {
  const t = String(text || '');
  // D-319 (верификатор 21.10.2026): ИНН НАШЕЙ организации не может быть ИНН
  // поставщика. На 204 из 981 реальных PDF `extractInvoice` возвращал наш ИНН —
  // потому что в счёте-НПД и в наших письмах блок «Покупатель ООО АСГАРД-СЕРВИС
  // ИНН 7736244785» напечатан ВЫШЕ продавца. Из-за этого ломался дедуп
  // (сравнение шло по неверному ИНН) и рождались дубли строк реестра.
  // ВАЖНО: не обнуляем ИНН в null — это реактивировало бы D-293 (matchContract
  // при пустом ИНН привязывал ЧУЖОЙ договор). Просто пропускаем наш ИНН и
  // берём следующий валидный, а если других нет — оставляем null + флаг.
  const ownInn = String((opts && opts.ownInn) || '').replace(/\D/g, '');
  const out = {
    inn: null, kpp: null, bik: null, rs: null, ks: null, bank_name: null,
    invoice_number: null, invoice_date: null,
    amount_gross: null, amount_net: null, vat_amount: null, has_vat: null,
    counterparty_name: null, confidence: 0,
    // V499: контакты контрагента из самого счёта (заполняются ниже).
    counterparty_email: null, counterparty_phone: null, counterparty_contact_person: null,
    contact_emails: [], contact_phones: [],
    contract_basis: null,   // «Основание: Договор № … от …» из счёта
    payment_due_at: null,   // «Оплата до 20.10.2026»
    work_hint: null,        // объект/работа, если явно указан в счёте
    inn_is_own: false       // true → в документе был только наш ИНН
  };
  let score = 0;
  const found = () => { score++; };
  const isOwn = (v) => !!ownInn && String(v || '').replace(/\D/g, '') === ownInn;

  // ИНН / КПП (приоритет — поставщик).
  // V411: на живом скане ПЕРВЫМ в тексте идёт ИНН из банковской таблицы
  // («| ИНН 2310155505 | КПП 234801001 |», банк) — он и попадал в поле.
  // На самом деле ИНН поставщика тот же в этом счёте, но так бывает не всегда:
  // сначала ищем ИНН в строке «Поставщик:», затем реквизиты ПОСЛЕ блока банка.
  const suppLine = t.match(/Поставщик[^\n]{0,300}/i);
  let inn = null;
  let sawOwn = false;
  if (suppLine) {
    const m = suppLine[0].match(/ИНН[\s:№]*(\d{10,12})/i);
    if (m && validInn(m[1])) {
      if (isOwn(m[1])) sawOwn = true; else inn = m[1];
    }
  }
  if (!inn) {
    for (const m of t.matchAll(/ИНН[\s:№]*(\d{10,12})/gi)) {
      if (!validInn(m[1])) continue;
      if (isOwn(m[1])) { sawOwn = true; continue; }   // наш — пропускаем, ищем дальше
      inn = m[1];
      break;
    }
  }
  if (inn) { out.inn = inn; found(); }
  else if (sawOwn) out.inn_is_own = true;
  // Если чужой ИНН не нашли, но наш есть где-то в тексте (в т.ч. в слитной
  // форме «ИНН / КПП: 7736244785 / 770101001») — помечаем документ как «свой».
  if (!out.inn && !out.inn_is_own && ownInn && t.replace(/\D/g, '').includes(ownInn)) {
    out.inn_is_own = true;
  }
  // КПП — из строки поставщика, иначе первый валидный.
  const kppFromSupp = suppLine && suppLine[0].match(/КПП[\s:№]*(\d{9})/i);
  const kppM = (kppFromSupp && kppFromSupp) || t.match(/КПП[\s:№]*(\d{9})/i);
  if (kppM && validKpp(kppM[1])) { out.kpp = kppM[1]; found(); }

  // Банк / БИК / счета.
  // D-322 (заказчик 21.10.2026): «надо делать повторный проход, там есть
  // реквизиты?». Проверка показала: реквизиты В СКАНЕ ЕСТЬ, но OCR отдаёт их
  // markdown-таблицей платежного поручения:
  //   «| АО "ТБанк" г. Москва | БИК | 044525974 | | | Сч. № | 30101810145250000974 |
  //    | ИНН 3017052355 | КПП 302501001 | Сч. № | 40702810610000992876 |»
  // Прежние регулярки требовали «БИК: 044525974» и «р/с 40702…» слитно, поэтому
  // давали null — и поставщик не заводился (не из чего взять реквизиты).
  const flat = t.replace(/\|/g, ' ').replace(/\*+/g, ' ').replace(/[ \t]+/g, ' ');

  const bikM = flat.match(/БИК[\s:№]*(\d{9})/i) || t.match(/БИК\s*\|?\s*(\d{9})/i);
  if (bikM && validBik(bikM[1])) { out.bik = bikM[1]; found(); }

  // В таблице платёжки р/с и к/с идут после «Сч. №» — различаем по позиции:
  // к/с (корсчёт) начинается с 301.., р/с — с 407..; плюс явные подписи.
  const labelledRs = flat.match(/(?:р\/?с|расч[её]тн\S*\s+сч[её]т)[\s:]*(\d{20})/i);
  const labelledKs = flat.match(/(?:к\/?с|корр\S*\s+сч[её]т)[\s:]*(\d{20})/i);
  if (labelledRs && validAccount(labelledRs[1])) { out.rs = labelledRs[1]; found(); }
  if (labelledKs && validAccount(labelledKs[1])) { out.ks = labelledKs[1]; found(); }

  // Без подписей: все 20-значные счета в тексте, раскладываем по префиксу.
  if (!out.rs || !out.ks) {
    const accounts = [...flat.matchAll(/\b(\d{20})\b/g)].map((m) => m[1]).filter(validAccount);
    if (!out.ks) {
      const ks = accounts.find((a) => /^301/.test(a));
      if (ks) { out.ks = ks; found(); }
    }
    if (!out.rs) {
      const rs = accounts.find((a) => /^40[0-9]/.test(a) && a !== out.ks);
      if (rs) { out.rs = rs; found(); }
    }
  }

  // Банк: «АО "ТБанк" г. Москва», «АО «АЛЬФА-БАНК»», «ПАО БАНК ...» — из таблицы
  // или строки «Банк получателя».
  if (!out.bank_name) {
    const bankM = flat.match(/(?:^|\s)((?:ПАО|АО|ООО|ОАО|ЗАО|КБ)\s*[«"'“]?[^|\n]{2,60}?(?:банк|Банк)[^|\n]{0,40})/m)
      || flat.match(/Банк\s+получателя[:\s]*([^|\n]{3,80})/i);
    if (bankM) { out.bank_name = String(bankM[1]).replace(/\s+/g, ' ').trim().slice(0, 120); found(); }
  }

  // Номер и дата счёта. Реальные форматы: «Счёт на оплату № 1185 от 14.07.26»,
  // «Счёт № 45 от 13.10.2026», «Счёт-договор № 20261006-05». Берём первую строку
  // со словом «счёт», затем номер ПОСЛЕ «№» (или после «счёт», если «№» нет).
  // V411 (живой скан 18.10.2026): раньше брали ПЕРВУЮ строку со словом «счёт» — а на
  // реальном скане это «Внимание! Оплата данного счета означает согласие…», из-за чего
  // номер и дата НЕ находились вовсе. Теперь ищем ИМЕННО строку реквизитов счёта:
  // «Счет на оплату № 58 от 13 октября 2026 г.», «Счёт № 45 от 13.10.2026».
  // ДЕФЕКТ (20.11.2026, договор-заявка Регистра № 2645881): номером счёта
  // стала БАНКОВСКАЯ строка «Лицевой счет № 30726Ю67810, БИК: 012202102».
  // Причина: общий шаблон `[^\n]*сч[её]т[^\n]*` цепляет «Лицевой счёт», а он
  // в документе идёт раньше настоящего номера.
  //
  // Банковские строки — реквизиты, а не номер документа. Ищем строку с «счёт»,
  // но БЕЗ банковских слов. Если такой нет — номер не извлекаем вовсе:
  // пустое поле честнее «30726Ю67810, БИК: 012202102».
  const BANK_LINE_RE = /лицев\S*\s+сч[её]т|казначейск\S*\s+сч[её]т|банковск\S*\s+сч[её]т|БИК|корр\S*\s+сч[её]т|расч[её]тн\S*\s+сч[её]т/i;
  const lineM = (() => {
    const candidates = [
      /[^\n]*сч[её]т\s+на\s+оплату[^\n]*/i,
      /[^\n]*сч[её]т\s+покупателю[^\n]*/i,
      /[^\n]*(?:сч[её]т|invoice)\s*(?:на\s+оплату)?\s*[№N][^\n]*/i,
      /[^\n]*сч[её]т[^\n]*/i,
    ];
    for (const re of candidates) {
      const m = t.match(re);
      // Пропускаем банковские строки: они не номер документа.
      if (m && !BANK_LINE_RE.test(m[0])) return m;
    }
    return null;
  })();
  if (lineM) {
    const line = lineM[0];
    let raw = null;
    // D-337: в текстовом слое PDF знак «№» часто записан как «No», «N» или «#»
    // («Счет на оплату No 276 от 22 октября 2026 г.»). Раньше искали только «№»,
    // поэтому номер счёта не извлекался вовсе (number: null при явном «276»).
    const hashM = line.match(/(?:№|N[oо]?\.?\s*|#)\s*([^\n]*)$/i);
    if (hashM) raw = hashM[1];
    else {
      const wordM = line.match(/сч[её]т(?:-договор)?\s+([^\n]*)$/i);
      if (wordM) raw = wordM[1];
    }
    if (raw != null) {
      let dateStr = null;
      // Дата может быть цифровой (14.07.26) ИЛИ текстовой (13 октября 2026 г.).
      // V411: текстовая дата может заканчиваться «г.» — раньше требовалось ровно
      // «число месяц год», и такая дата не распознавалась.
      const dmNum = raw.match(/от\s*(\d{2}[.\-/]\d{2}[.\-/]\d{2,4})/i);
      const dmText = raw.match(/от\s*(\d{1,2})\s+([а-яё]+)\s+(\d{4})/i);
      if (dmNum) {
        dateStr = dmNum[1];
        const p = dateStr.split(/[.\-/]/);
        if (p.length === 3) {
          const yy = p[2].length === 2 ? '20' + p[2] : p[2];
          out.invoice_date = `${yy}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}`;
        }
        raw = raw.slice(0, raw.indexOf(dmNum[0]));
      } else if (dmText) {
        const mm = MONTHS_RU[dmText[2].toLowerCase()];
        if (mm) {
          out.invoice_date = `${dmText[3]}-${String(mm).padStart(2, '0')}-${String(dmText[1]).padStart(2, '0')}`;
        }
        raw = raw.slice(0, raw.indexOf(dmText[0]));
      }
      // Номер — до служебных слов; сами слова и длинные цифры (р/с) отсекаем.
      let num = raw.replace(/№/g, '')
        .replace(/\b(на\s+оплату|имеет\s+силу\s+\S*|действител\S*(\s+до)?|означает\S*|и\s+не\s+является\S*|в\s+один\s+клик\S*)\b.*$/i, '')
        .replace(/\s+/g, ' ').trim();
      // ДЕФЕКТ (19.11.2026, наши письма-сопроводительные к счетам): в тексте
      // номер стоит в скобках — «выставившая счёт № УТ-2684).» — и в номер
      // попадали закрывающая скобка и точка: `УТ-2684).`. Такой «номер» не
      // совпадал ни с одной карточкой, файл отбрасывался как «относится к
      // другому счёту», и счёт оставался БЕЗ скана.
      //
      // Срезаем обрамляющие скобки/кавычки/точки. Внутренние скобки и дефисы
      // не трогаем: «169 000-076360/2035» — законный номер.
      num = num
        .replace(/^[\s([{"'«„]+/, '')
        .replace(/[\s)\]}."'»“”.,;:]+$/, '')
        .trim();
      // Отбрасываем не-номера: служебные фразы и длинные цифровые (р/с, счёт-карта).
      const looksService = /^(имеет|действител|означает|в\s+один|на\s+оплату)/i.test(num);
      if (num && !looksService && !/^\d{15,}$/.test(num) && num.length <= 32) {
        out.invoice_number = num;
      }
      if (out.invoice_number || out.invoice_date) found();
    }
  }

  // ДЕФЕКТ (20.11.2026, договор-заявка Регистра): номер не извлекался, хотя в
  // документе он есть — «ДОГОВОР-ЗАЯВКА на освидетельствование предприятия
  // и/или материала (изделия) № 2645881».
  //
  // Две ловушки, обе реальные:
  //   1. между словом «ЗАЯВКА» и «№» стоит 62 символа («на освидетельствование
  //      предприятия и/или материала (изделия)»). Лимит 40 не доставал.
  //   2. `\b№` НЕ работает: `\b` в JS не считает кириллицу словом, границы нет.
  //      Тот же класс дефекта, что был с `\bУПД\b`.
  //
  // Ищем «№ <номер>» в окне 120 символов после слова-типа документа.
  if (!out.invoice_number) {
    const headNo = t.match(/(?:договор[-\s]*заявка|заявка|договор)[^\n]{0,120}?№\s*([\wА-Яа-яЁё][\wА-Яа-яЁё./-]{1,30})/i);
    if (headNo) {
      const v = headNo[1].replace(/[.,;:)]+$/, '').trim();
      if (v && v.length <= 30 && !/^\d{15,}$/.test(v)) {
        out.invoice_number = v;
        found();
      }
    }
  }
  // Дата в формате «« 02 » 11 20 26 г.» — день в ёлочках, затем месяц и год
  // ЧЕТЫРЬМЯ цифрами подряд: «11 20 26» = месяц 11, год 2026.
  // Раньше шаблон брал только первые две цифры года и давал 2020.
  if (!out.invoice_date) {
    const dm = t.match(/«\s*(\d{1,2})\s*»\s*(\d{1,2})\s*(\d{2})\s*(\d{2})\s*г?\.?/);
    if (dm) {
      const dd = dm[1].padStart(2, '0');
      const mm = dm[2].padStart(2, '0');
      const yy = '20' + dm[4];   // «26» → 2026
      if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
        out.invoice_date = `${yy}-${mm}-${dd}`;
        found();
      }
    }
  }

  // Суммы: «Итого», «Всего к оплате», «НДС». Порядок ВАЖЕН: сначала gross,
  // затем НДС, затем нетто (иначе «Итого без НДС» перехватывает gross).
  // gross: «Всего к оплате», «Итого к оплате», «Сумма с НДС», «Всего с НДС»,
  // «К оплате», «Итого с НДС». Сумма — с разделителями тысяч и копейками.
  // Сумма: «1 234 567,89» (с группировкой пробелом) ИЛИ «1234,89»/«1200» (без).
  // ВАЖНО: группа с пробелами требует хотя бы один пробел, иначе «1200,00»
  // обрежется до «120».
  const SUM_RE = '([\\d]{1,3}(?:[ \\u00a0]\\d{3})+(?:[.,]\\d{2})?|[\\d]+(?:[.,]\\d{2})?)';
  const grossM = t.match(new RegExp('(?:всего\\s+к\\s+оплате|итого\\s+к\\s+оплате|сумма\\s+с\\s+НДС|всего\\s+с\\s+НДС|итого\\s+с\\s+НДС|к\\s+оплате|общая\\s+сумма|сумма\\s+к\\s+оплате)[^\\d]{0,25}' + SUM_RE, 'i'));
  if (grossM) { out.amount_gross = parseSum(grossM[1]); if (out.amount_gross != null) found(); }
  // ДЕФЕКТ (20.11.2026, договор-заявка Регистра): сумма стоит в формулировке
  // «Стоимость услуг … и составляет 77 958,00» — ни одного из слов выше.
  // Порядок важен: ищем «составляет … руб/без слов», но НЕ «составляет» внутри
  // процентов и не «НДС составляет».
  if (out.amount_gross == null) {
    const sost = t.match(new RegExp('(?<!НДС\\s)составляет[^\\d]{0,20}' + SUM_RE, 'i'));
    if (sost) { out.amount_gross = parseSum(sost[1]); if (out.amount_gross != null) found(); }
  }
  if (out.amount_gross == null) {
    // Fallback: «Итого» / «Всего» без уточнения (но НЕ «Итого без НДС»).
    const looseG = t.match(new RegExp('(?:итого|всего)(?!\\s+без\\s+НДС)[^\\d]{0,25}' + SUM_RE, 'i'));
    if (looseG) { out.amount_gross = parseSum(looseG[1]); if (out.amount_gross != null) found(); }
  }
  if (out.amount_gross == null) {
    // Fallback 2 (стандарт российских счетов и УПД):
    // «Всего наименований 8, на сумму 205 280,00 руб.»
    const nm = t.match(new RegExp('на\\s+сумму[^\\d]{0,10}' + SUM_RE + '\\s*руб', 'i'));
    if (nm) { out.amount_gross = parseSum(nm[1]); if (out.amount_gross != null) found(); }
  }
  // НДС — явно число после «НДС»; поддержаны «НДС 22%», «в том числе НДС 22%:»,
  // «НДС(22%)», «включая НДС …». Ставка пропускается, берётся следующее число.
  // V408 (живой тест 18.10.2026): в табличных счетах (Wildberries) есть колонка
  // «Ставка НДС | 22% |» — прежняя регулярка хватала «22» как СУММУ НДС (вместо 638.36).
  // Поэтому: (1) не берём число, за которым стоит «%»; (2) предпочитаем строки
  // «включая НДС»/«в том числе НДС» — там всегда сумма, а не ставка.
  //
  // ДЕФЕКТ (18.11.2026, проверка на «в том числе НДС 22% 247,95»): шаблон
  // `[^\d%]{0,14}` не мог перескочить «22%» — там цифры и знак процента,
  // поэтому SUM_RE хватал саму СТАВКУ: vat = 22 вместо 247,95. Инвариант
  // gross = net + vat при этом сходился (1375 = 1353 + 22), и ошибка уходила
  // в отчётность молча.
  //
  // Теперь между «НДС» и суммой допускается явная ставка: «22%», «(22%)»,
  // «20 %». Ставка запоминается в `vat_rate`, а сумма берётся ПОСЛЕ неё.
  const VAT_RATE_PART = '(?:\\s*\\(?\\s*(\\d{1,2})\\s*%\\s*\\)?)?';
  const VAT_SUM_PART = '[^\\d%]{0,14}';
  const VAT_PRIORITY = t.match(new RegExp(
    '(?:в\\s+том\\s+числе|включая|сумма)\\s+НДС' + VAT_RATE_PART + VAT_SUM_PART + '\\s*:?\\s*' + SUM_RE, 'i'));
  const vatM = VAT_PRIORITY || t.match(new RegExp('НДС' + VAT_RATE_PART + VAT_SUM_PART + '\\s*:?\\s*' + SUM_RE, 'i'));
  if (vatM) {
    out.vat_amount = parseSum(vatM[2]);
    // Ставку берём из текста, если она там была («НДС 22%»), иначе — из процента.
    const rateInText = Number(vatM[1]);
    if (Number.isFinite(rateInText) && rateInText > 0 && rateInText <= 30) {
      out._vat_rate_from_text = rateInText;
    }
    if (out.vat_amount != null) found();
  }
  // Защита от «двойного НДС» ДО арифметики.
  //
  // ДЕФЕКТ (счёт #2238 «Интернет Решения», 1375 ₽): парсер вытащил НДС = 1375
  // и нетто = 1375 при сумме 1375. Инвариант gross = net + vat формально
  // сходился «в минус» только при vat = 0 — и проверка `vat > gross` такой
  // случай НЕ ловила (1375 не больше 1375). В итоге в реестре и заявке
  // появился НДС, равный всей сумме, а конвейер справедливо ругался
  // «двойной НДС».
  //
  // Правило: НДС не может быть равен полной сумме — это всегда ошибка разбора
  // («в том числе НДС» прочитано как отдельная строка). Ставим 0 и помечаем,
  // чтобы строка ушла на вычитку, а не молча легла в отчётность.
  if (out.vat_amount != null && out.amount_gross != null
      && out.vat_amount >= out.amount_gross && out.amount_gross > 0) {
    out._vat_suspect = { was: out.vat_amount, gross: out.amount_gross };
    out.vat_amount = 0;
    out._warnings = (out._warnings || []).concat(['vat_equals_total']);
  }
  // Нетто: «без НДС», «стоимость без НДС», «нетто», «Итого без НДС».
  const netM = t.match(new RegExp('(?:итого\\s+)?(?:без\\s+НДС|стоимость\\s+без\\s+НДС|нетто)[^\\d]{0,20}' + SUM_RE, 'i'));
  if (netM) { out.amount_net = parseSum(netM[1]); if (out.amount_net != null) found(); }

  // Флаг НДС: «без НДС» / «НДС не облагается» — но ТОЛЬКО когда нет явного НДС-числа.
  const noVatText = /(?:^|[^а-яё])без\s+НДС|НДС\s+не\s+облагается|не\s+является\s+плательщиком\s+НДС/i.test(t);
  if (out.vat_amount != null && out.vat_amount > 0) {
    out.has_vat = true; found();
  } else if (noVatText) {
    out.has_vat = false; found();
  }

  // Инвариант: gross = net + vat. Если нетто не найдено — выведем из gross и vat.
  if (out.amount_gross != null && out.amount_net == null && out.vat_amount != null && out.has_vat !== false) {
    out.amount_net = Math.round((out.amount_gross - out.vat_amount) * 100) / 100;
  }
  // После отбраковки «двойного НДС» нетто должно стать равно сумме: НДС = 0.
  // Без этого в строке оставалось net = gross при vat = 0, и проверки
  // «сумма позиций = сумме счёта» снова расходились.
  if (out._vat_suspect && out.amount_gross != null) {
    out.amount_net = out.amount_gross;
  }
  if (out.amount_gross != null && out.amount_net != null && out.vat_amount != null) {
    const diff = Math.abs((out.amount_net + out.vat_amount) - out.amount_gross);
    if (diff > 0.02) {
      // Расхождение — не доверяем НДС, но сумму сохраняем.
      out.vat_amount = Math.round((out.amount_gross - out.amount_net) * 100) / 100;
    }
  }

  // ── Основание / договор (замечание заказчика 17.10.2026) ──────────────────
  // В счёте пишут: «Основание: Договор № 123 от 01.02.2026», «Оплата по договору
  // № АБ-12», «Счёт-договор № …». Нужно, чтобы заявка и реестр подтянули договор
  // и подсветили, если такого договора в CRM нет.
  const basisM = t.match(/(?:основание|оплата\s+по|по\s+договору|в\s+соответствии\s+с\s+договором)[^\n]{0,80}/i);
  if (basisM) {
    const seg = basisM[0].replace(/^[^:]*:\s*/, '').trim();
    const noM = seg.match(/(?:договор[а-я]*|контракт[а-я]*)?\s*№\s*([\wА-Яа-яёЁ\-/№.]+)(?:\s+от\s+(\d{2}[.\-/]\d{2}[.\-/]\d{2,4}))?/i);
    if (noM && noM[1] && noM[1].length <= 40) {
      let dt = null;
      if (noM[2]) {
        const p = noM[2].split(/[.\-/]/);
        if (p.length === 3) { const yy = p[2].length === 2 ? '20' + p[2] : p[2]; dt = `${yy}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}`; }
      }
      const basisNo = noM[1].replace(/^№/, '');
      // Без цифр («оферта», «Счет-оферта») — не номер договора, только raw.
      out.contract_basis = /\d/.test(basisNo)
        ? { number: basisNo, date: dt, raw: seg.slice(0, 120) }
        : { number: null, date: null, raw: seg.slice(0, 120) };
    } else if (seg) {
      out.contract_basis = { number: null, date: null, raw: seg.slice(0, 120) };
    }
  }

  // ── Срок оплаты из счёта ───────────────────────────────────────────────────
  // D-294 (заказчик 20.10.2026): «давай чинить, чтобы он понимал».
  // Аудит показал: прежний регексп знал только «оплата до / оплатить до /
  // срок оплаты / предоплата до», а в реальных счетах пишут иначе, и такие
  // формулировки терялись (спасала только AI-ветка, а без ИИ срок исчезал):
  //   «Внимание! Счёт действителен до 22.10.2026»
  //   «Оплатить не позднее 23.10.2026»
  //   «Оплата в течение 5 банковских дней»
  //   «Срок оплаты: 25.10.2026», «Оплата до 25 октября 2026 г.»
  // ВАЖНО: «счёт действителен до» — это срок, в течение которого можно
  // оплатить по этим реквизитам, то есть фактический deadline платежа.
  // НЕ путать с «срок действия предложения» для КП — там другая лексика.
  const DATE_RE = '(\\d{1,2}[.\\-/]\\d{1,2}[.\\-/]\\d{2,4})';

  // 1) Явные формулировки со словом «оплат*» / «счёт действителен» / «не позднее».
  const dueExplicit = t.match(new RegExp(
    '(?:' +
      'оплат[ауы]?\\s+(?:до|не\\s+позднее|в\\s+срок\\s+до)' +
      '|оплатить\\s+(?:до|не\\s+позднее)' +
      '|срок\\s+оплаты[^\\d]{0,15}' +
      '|предоплат[ауы]\\s+до' +
      '|сч[её]т\\s+(?:действителен|годен)\\s+(?:до|по)' +
      '|(?:действителен|годен)\\s+до' +
      '|не\\s+позднее' +
    ')[^\\d]{0,12}' + DATE_RE, 'i'));
  if (dueExplicit) {
    const p = dueExplicit[1].split(/[.\-/]/);
    if (p.length === 3) {
      const yy = p[2].length === 2 ? '20' + p[2] : p[2];
      const mm = p[1].padStart(2, '0');
      const dd = p[0].padStart(2, '0');
      // Отсекаем мусор: месяц 1..12, день 1..31.
      if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
        out.payment_due_at = `${yy}-${mm}-${dd}`;
        out.payment_due_text = String(dueExplicit[0]).trim().slice(0, 120);
      }
    }
  } else {
    // 2) Дата словами: «оплата до 25 октября 2026 г.», «оплатить не позднее 5 ноября».
    const MON2 = { января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6, июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12 };
    const dueWords = t.match(/(?:оплат[ауы]?\s+(?:до|не\s+позднее)|оплатить\s+(?:до|не\s+позднее)|срок\s+оплаты[^\d]{0,15}|сч[её]т\s+действителен\s+до)\s*(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?/i);
    if (dueWords) {
      const mm = MON2[String(dueWords[2] || '').toLowerCase()];
      if (mm) {
        const yy = dueWords[3] || String(new Date().getFullYear());
        out.payment_due_at = `${yy}-${String(mm).padStart(2, '0')}-${String(dueWords[1]).padStart(2, '0')}`;
        out.payment_due_text = String(dueWords[0]).trim().slice(0, 120);
      }
    } else {
      // 3) «Оплата в течение 5 банковских/рабочих дней» — считаем от даты счёта.
      // Это НЕ выдумка: срок прямо указан в документе, просто в относительной форме.
      const dueDays = t.match(/оплат[ауы]?\s+в\s+течение\s+(\d{1,2})\s*(?:банковских|рабочих|календарных)?\s*дн/i);
      if (dueDays && out.invoice_date) {
        const n = parseInt(dueDays[1], 10);
        if (Number.isFinite(n) && n > 0 && n <= 120) {
          const d0 = new Date(String(out.invoice_date) + 'T00:00:00Z');
          if (!Number.isNaN(d0.getTime())) {
            d0.setUTCDate(d0.getUTCDate() + n);
            out.payment_due_at = d0.toISOString().slice(0, 10);
            out.payment_due_text = String(dueDays[0]).trim().slice(0, 120);
          }
        }
      }
    }
  }

  // ── Объект / работа: «Объект: …», «На объект …» (подтянется к work_id) ────
  // D-319 (верификатор 21.10.2026): регекс ловил «на объекте ЗАКАЗЧИКА» и делал
  // из этого work_hint='Заказчика' — мусор, который потом не находил работу
  // (matchWork('Заказчика') → not_found), хотя в том же счёте был «АГПЗ» (work 417).
  // Отсекаем ролевые слова: это НЕ название объекта.
  const OBJ_STOP = /^(заказчик|заказчика|подрядчик|подрядчика|исполнител|поставщик|покупател|генподрядчик|площадк|территори|предприяти|организаци)/i;
  const objM = t.match(/(?:объект|на\s+объект[е]?)[\s:]*([^\n]{3,90})/i);
  if (objM) {
    const v = objM[1].trim().replace(/[.,;]+$/, '').replace(/^(?:а\s+|в\s+|на\s+)/i, '').trim();
    if (v.length >= 3 && !OBJ_STOP.test(v)) { out.work_hint = v.slice(0, 120); }
  }

  // Контрагент: строка с организационной формой, но НЕ банк.
  // V411 (живой скан 18.10.2026): на скане первым «ООО/ПАО» оказался БАНК
  // («Филиал Южный ПАО "БАНК УРАЛСИБ"») — он и попадал в контрагента вместо
  // поставщика, хотя в счёте явно есть «Поставщик: ООО ТД "Мир Химии"».
  // ВАЖНО: OCR склеивает абзацы, поэтому «Поставщик:» может НЕ быть в начале
  // строки — ищем по всему тексту, а не по `^`.
  // D-569: tesseract на сканах NAPS2 пишет полную форму без двоеточия:
  // «Поставщик Общество с ограниченной ответственностью "Безопасность Труда"».
  // Старый регекс ждал только ООО/АО + «:» — имя оставалось пустым при живом ИНН.
  const ORG_FORM = '(?:ООО|АО|ПАО|ЗАО|ОАО|ИП|Общество\\s+с\\s+ограниченной\\s+ответственностью|Акционерное\\s+общество|Индивидуальный\\s+предприниматель)';
  const suppM = t.match(new RegExp(
    `Поставщик[^\\n:]{0,4}[:\\-]?\\s*((?:${ORG_FORM})\\s*[«"']?[^\\n,;]{2,120})`,
    'i'
  ));
  if (suppM && suppM[1]) {
    const nm = tidyCounterpartyName(suppM[1]);
    // Отсекаем «Асгард-Сервис» — это НАША компания (Покупатель), не контрагент.
    if (nm.length >= 3 && !/АСГАРД|ASGARD/i.test(nm)) {
      out.counterparty_name = nm.slice(0, 160);
      found();
    }
  }
  if (!out.counterparty_name) {
    // Банковские слова: строки с ними — не контрагент (это реквизиты банка).
    const BANK_WORDS = /банк|филиал|БИК|р\/с|к\/с|корр|Сч\.\s*№|расч[её]тн/i;
    const CUSTOMER = /АСГАРД|ASGARD|Покупатель|Грузополучатель/i;
    const orgLines = t.split(/[\n|]/).map((x) => x.trim())
      .filter((l) => new RegExp(ORG_FORM, 'i').test(l) && l.length > 6);
    const good = orgLines.find((l) => !BANK_WORDS.test(l) && !CUSTOMER.test(l));
    if (good) {
      const m = good.match(new RegExp(`${ORG_FORM}\\s*[«"']?[^\\n«»"',;|]{2,120}`, 'i'));
      if (m) {
        out.counterparty_name = tidyCounterpartyName(m[0]).slice(0, 160);
        found();
      }
    }
  }
  // V411: старая «первая орг-форма» УБРАНА — она затирала правильно найденного
  // поставщика банком (на живом скане первым идёт «ПАО "БАНК УРАЛСИБ"»).
  // Контрагент теперь определяется выше: строка «Поставщик:» либо не-банковская строка.

  // V406: позиции счёта (FAIL верификатора 17.10 — номенклатура не наполнялась).
  // V544-fix4b: на битом текстовом слое разбор даёт «позицию» без цены и
  // количества (счёт БАП Хромдет #471). Такая строка не сверяется с итогом и
  // блокирует отправку — отбрасываем её здесь, чтобы это не повторялось при
  // каждом распознавании. Законная сводная строка (сумма = сумме счёта) остаётся.
  out.lines = dropBrokenLines(extractInvoiceLines(t), out.amount_gross);

  // V499 (заказчик 17.11.2026): почта, телефон и контактное лицо из счёта.
  // Раньше не извлекались вообще: в карточке контрагента пусто, хотя в счёте
  // напечатано «тел.: +7 993 365-28-11». Наши домен/телефон отсекаются внутри.
  try {
    const { extractContacts } = require('./counterparty-contacts');
    const c = extractContacts(t, { extraOwnEmails: (opts && opts.extraOwnEmails) || [] });
    out.counterparty_email = c.email;
    out.counterparty_phone = c.phone;
    out.counterparty_contact_person = c.contact_person;
    out.contact_emails = c.emails;
    out.contact_phones = c.phones;
    if (c.email || c.phone) found();
  } catch (e) {
    out.counterparty_email = null;
    out.counterparty_phone = null;
    out.counterparty_contact_person = null;
  }

  // Уверенность = доля найденных ключевых полей (из 9), не больше 1.
  out.confidence = Math.min(1, Math.round((score / 10) * 1000) / 1000);
  return out;
}
module.exports = {
  extractInvoice, extractInvoiceLines, extractInvoiceDateFromHint, dropBrokenLines,
  validInn, validKpp, validBik, validAccount, parseSum
};

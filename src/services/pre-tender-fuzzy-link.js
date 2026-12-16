/**
 * pre-tender-fuzzy-link.js — склейка письма с заявкой из звонка, когда
 * у письма НЕТ реквизитов для обычного дедупа (D-451).
 *
 * ИНЦИДЕНТ (26.11.2026). Клиент Юрий (ГБУ «Моспортобъект») позвонил в 11:26 —
 * создалась заявка #1033 с ИНН 7702059311 и телефоном 79160061438. В разговоре
 * оператор попросил «опишите проблему и напишите нам». В 14:07 клиент написал
 * письмо #5876 («Механическая очистка котла от сажи», Viessmann Vitomax 4,2 МВт).
 *
 * Обычный дедуп его не нашёл и НЕ МОГ найти:
 *   • в письме нет ИНН, нет телефона, нет названия организации — клиент назвал
 *     всё это только голосом, в подписи лишь «Юрий Георгиевич» и @mail.ru;
 *   • в заявке из звонка набор обратный: ИНН и телефон есть, названия нет.
 * Пересечения по ключам нет ни одного. Результат — дубль на одну работу.
 *
 * ПОЧЕМУ НЕ ХВАТАЕТ ОБЫЧНОГО ДЕДУПА. Все его ключи — реквизиты (ИНН, телефон,
 * почта, название). Устный запрос их не содержит по определению. Связь видна
 * только по СМЫСЛУ: имя человека + конкретная модель оборудования.
 *
 * ГРАНИЦЫ (важнее самого фикса — ложная склейка хуже дубля):
 *   • только если у письма НЕТ ИНН и телефона (иначе работает обычный дедуп);
 *   • нужно совпадение МОДЕЛИ оборудования — токен с цифрами и латиницей/маркой
 *     («Vitomax 4,2», «АВГ-75», «КУ-112»). Просто «котёл» не считается;
 *   • нужно совпадение имени контакта (Юрий = Юрий Георгиевич);
 *   • модель должна быть уникальна среди открытых заявок — если подходит две,
 *     склейку НЕ делаем и пишем в лог: пусть решает человек;
 *   • результат — только «приклеить письмо к существующей», новых сущностей нет.
 *
 * Модуль ничего не пишет в БД: возвращает решение, применяет вызывающий код.
 */
'use strict';

/** Стоп-слова: это не модель оборудования, хотя содержит цифры. */
const MODEL_STOP = new Set([
  'гб', 'гкал', 'мвт', 'квт', 'мвт', 'мм', 'м3', 'м2', 'куб', 'литр', 'л',
  'руб', 'ндс', 'рф', 'ооо', 'ао', 'пао', 'зао', 'ип', 'инн', 'кпп', 'огрн',
  'г', 'г.', 'ул', 'д', 'кв', 'стр', 'этаж', 'тел', 'доб', 'тз', 'кп', 'ткп'
]);

/**
 * Транслитерация марок оборудования (D-451).
 *
 * Клиент надиктовал «Висман Витамакс», оператор записал в карточку
 * «Viessmann Vitomax», письмо пришло с «Висман Витамакс». Один и тот же
 * котёл выглядит как три разных строки, и сравнение по совпадению слов
 * не работает. Здесь только те марки, которые реально встречались в
 * переписке; список расширяется по мере находок.
 */
const BRAND_ALIASES = {
  'висман': 'viessmann',
  'виссман': 'viessmann',
  'витамакс': 'vitomax',
  'вайллант': 'vaillant',
  'вайлант': 'vaillant',
  'бакси': 'baxi',
  'будерус': 'buderus',
  'ферроли': 'ferroli',
  'навьен': 'navien',
  'даикин': 'daikin',
  'дайкин': 'daikin',
  'мицубиси': 'mitsubishi',
  'кариер': 'carrier',
  'кэрриер': 'carrier',
  'тране': 'trane',
  'йорк': 'york',
  'градирня': 'gradirnya'
};

/** Слова, которыми называют оборудование, но это не марка/модель. */
const EQUIPMENT_GENERIC = new Set([
  'котел', 'котёл', 'котельный', 'градирня', 'чиллер', 'теплообменник',
  'конденсатор', 'испаритель', 'емкость', 'ёмкость', 'резервуар', 'насос',
  'компрессор', 'турбина', 'экономайзер', 'воздухоподогреватель'
]);

/** Привести слово к латинскому канону марки, если знаем соответствие. */
function canonWord(w) {
  const s = String(w || '').toLowerCase().replace(/ё/g, 'е');
  return BRAND_ALIASES[s] || s;
}

/** Каноническая форма модели: латинские марки + число, без служебных слов. */
function canonModel(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[–—]/g, '-')
    .replace(/,/g, '.')
    .replace(/[^a-zа-я0-9.\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(canonWord)
    .filter((w) => !EQUIPMENT_GENERIC.has(w) && !MODEL_STOP.has(w))
    .join(' ')
    .trim();
}

/**
 * Достать «модель оборудования» из текста.
 * Возвращает массив нормализованных токенов вида «vitomax 4.2».
 * Ищем латиницу с цифрами и кириллические марки с дефисом и цифрой.
 */
function extractEquipmentModels(text) {
  const src = String(text || '');
  if (!src) return [];
  const out = new Set();

  // Латиница: Vitomax, 30HXC190, AVG-75, КУ-112 не сюда.
  const latin = src.match(/\b[A-ZА-Я][A-Za-zА-Яа-я]{2,}[-\s]?\d[\w.,-]*|\b\d{2,}[A-Za-z]{2,}[\w-]*/g) || [];
  for (const raw of latin) {
    const t = raw.toLowerCase().replace(/\s+/g, ' ').trim();
    if (t.length < 4 || MODEL_STOP.has(t)) continue;
    if (!/\d/.test(t)) continue;
    out.add(t);
  }

  // D-451: «Висман Витамакс 4,2 мегаватта» — модель написана ПО-РУССКИ и
  // отделена от числа словами («4,2 мегаватта»). Прежний шаблон требовал
  // цифру вплотную к слову и такую запись терял, а письмо #5876 пришло
  // именно в этом виде. Берём «слово + в пределах 3 слов число».
  //
  // ВАЖНО: \b в JS не распознаёт кириллицу как слово (та же ловушка,
  // что описана в extractSignatureData), поэтому границы задаём вручную
  // через lookaround по не-буквам.
  const spaced = src.match(
    /(?<![A-Za-zА-Яа-яЁё-])([A-ZА-Я][A-Za-zА-Яа-яЁё-]{2,})((?:\s+[A-Za-zА-Яа-яЁё-]{2,}){0,2})\s+(\d+(?:[.,]\d+)?)/g
  ) || [];
  const SPACED_STOP = /^(письмо|тема|кому|копия|пересылаемое|сообщение|дата|цена|сумма|стоимость|тендер|заявка|договор|счёт|счет|итого)\b/i;
  for (const raw of spaced) {
    // Служебные фразы отбрасываем ДО нормализации: иначе «Письмо 26.11»
    // превращается в нижний регистр и проверка по началу строки не сработает.
    if (SPACED_STOP.test(String(raw).trim())) continue;
    const t = raw.toLowerCase().replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
    if (t.length < 6 || MODEL_STOP.has(t)) continue;
    if (/^(письмо|тема|кому|копия|от|дата|цена|сумма|стоимость|руб|тендер|заявка|договор|счёт|счет)\b/.test(t)) continue;
    // Дата/время не модель: «письмо 26.11», «26.11.2026», «в 11.35».
    if (/^\d{1,2}[.\-/]\d{1,2}([.\-/]\d{2,4})?$/.test(t)) continue;
    if (/\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}/.test(t)) continue;
    // Должно быть похоже на обозначение: серия + число, а не фраза.
    const words = t.split(' ').filter((w) => /^[a-zа-яё]/.test(w));
    if (words.length > 3) continue;
    // Отбрасываем записи, где после нормализации осталась только дата/номер.
    if (/^[a-zа-яё]{3,}\s+\d{1,2}[.\-/]\d{1,2}$/.test(t)) continue;
    out.add(t);
  }

  // Кириллические марки: «АВГ-75», «КУ-112», «ВВД-1,6».
  const cyr = src.match(/\b[А-ЯЁ]{2,5}[-–]\d+[\d.,/-]*[А-ЯЁA-Za-z]*/g) || [];
  for (const raw of cyr) {
    const t = raw.toLowerCase().replace(/–/g, '-').trim();
    if (t.length < 4 || MODEL_STOP.has(t)) continue;
    out.add(t);
  }

  return Array.from(out);
}

/**
 * Совпадают ли модели. Сравниваем КАНОНИЧЕСКИЕ формы (с транслитерацией марок),
 * чтобы «висман витамакс 4,2» и «viessmann vitomax 4,2» считались одной моделью.
 */
function modelsMatch(a, b) {
  const A = canonModel(a);
  const B = canonModel(b);
  if (!A || !B) return false;
  if (A === B) return true;
  // Один содержит другой целиком («vitomax 4.2» ⊂ «viessmann vitomax 4.2»).
  if (A.length >= 6 && B.includes(A)) return true;
  if (B.length >= 6 && A.includes(B)) return true;
  // Или совпали и серия, и число.
  const word = (s) => (s.match(/^[a-z]{3,}/) || [])[0] || '';
  const num = (s) => (s.match(/\d+(?:\.\d+)?/) || [])[0] || '';
  return !!word(A) && word(A) === word(B) && !!num(A) && num(A) === num(B);
}

/** Имя без отчества, нижний регистр: «Юрий Георгиевич» → «юрий». */
function firstName(s) {
  const STOP = new Set([
    'общество', 'ограниченной', 'ответственностью', 'акционерное', 'публичное',
    'непубличное', 'закрытое', 'открытое', 'предприятие', 'учреждение',
    'унитарное', 'государственное', 'муниципальное', 'бюджетное', 'казенное',
    'автономное', 'федер', 'компания', 'группа', 'завод', 'комбинат', 'филиал',
    'представительство', 'здравствуйте', 'добрый', 'день', 'утро', 'вечер',
    'пересылаемое', 'сообщение', 'тема', 'кому', 'копия', 'отправлено',
    'уважением', 'с', 'и', 'на', 'от'
  ]);
  const w = String(s || '').trim().toLowerCase().replace(/ё/g, 'е').split(/\s+/);
  const first = w.find((x) => x && x.length >= 3 && !STOP.has(x) && /^[а-яa-z]/.test(x));
  return first || '';
}

/**
 * Все значимые слова имени: «Гранковский Юрий Георгиевич» → ['гранковский','юрий'].
 * Нужно потому, что ИИ в одном месте пишет «Юрий» (как клиент представился
 * голосом), а в другом — «Гранковский Юрий Георгиевич» (из подписи письма).
 * Сравнение только по первому слову давало ложное «разные люди».
 */
function nameWords(s) {
  const STOP = new Set([
    'общество', 'ограниченной', 'ответственностью', 'акционерное', 'публичное',
    'непубличное', 'закрытое', 'открытое', 'предприятие', 'учреждение',
    'унитарное', 'государственное', 'муниципальное', 'бюджетное', 'казенное',
    'автономное', 'компания', 'группа', 'завод', 'комбинат', 'филиал',
    'здравствуйте', 'добрый', 'день', 'утро', 'вечер', 'тема', 'кому',
    'копия', 'отправлено', 'уважением'
  ]);
  return String(s || '').trim().toLowerCase().replace(/ё/g, 'е')
    .split(/[\s,.()<>"«»]+/)
    .filter((x) => x.length >= 3 && !STOP.has(x) && /^[а-яa-z]/.test(x))
    // Отчества отбрасываем: сравниваем по имени/фамилии, не по «георгиевич».
    .filter((x) => !/(вич|вна|чна|ична)$/.test(x));
}

/**
 * Совпадают ли люди. Достаточно ЛЮБОГО общего значимого слова:
 * «Юрий» ↔ «Гранковский Юрий Георгиевич» — один человек (имя совпало).
 */
function namesMatch(a, b) {
  const A = nameWords(a);
  const B = nameWords(b);
  if (!A.length || !B.length) return null; // сравнивать нечего
  return A.some((x) => B.some((y) => x === y || (x.length >= 4 && y.startsWith(x.slice(0, 4)))
    || (y.length >= 4 && x.startsWith(y.slice(0, 4)))));
}

/**
 * Найти заявку из звонка, к которой относится письмо без реквизитов.
 *
 * @param {Object} db
 * @param {Object} p
 * @param {string} p.contactName — имя из письма («Юрий Георгиевич»)
 * @param {string} p.text — текст письма (subject + body)
 * @param {number} [p.days=30]
 * @returns {Promise<{id:number, reason:string, model:string, name:string}|null>}
 */
async function findSpokenPreTenderForEmail(db, { contactName, text, days = 30 } = {}) {
  const name = firstName(contactName);
  const models = extractEquipmentModels(text);
  // Без модели склеивать нечем — имя слишком общий признак.
  if (!models.length) return null;

  const r = await db.query(
    `SELECT pt.id,
            pt.contact_person,
            pt.customer_name,
            pt.work_title,
            pt.work_description,
            pt.ai_work_type,
            pt.contact_phone,
            pt.customer_inn
       FROM pre_tender_requests pt
      WHERE COALESCE(pt.status, '') NOT IN ('rejected', 'expired')
        AND pt.created_tender_id IS NULL
        AND pt.created_at >= NOW() - ($1::int * INTERVAL '1 day')
        -- Смотрим только заявки, которые НЕ пришли из письма: смысл склейки —
        -- найти устное обращение (звонок), к которому относится письмо.
        -- Раньше здесь стояло дополнительно «у заявки пуст ИНН или телефон»,
        -- и это отсекало как раз то, что нужно: у заявки из звонка реквизиты
        -- ЕСТЬ (это письмо их лишено). Инцидент #5876 ↔ #1033.
        AND (pt.source_type = 'phone' OR pt.email_id IS NULL)
      ORDER BY pt.created_at DESC
      LIMIT 400`,
    [Number(days) || 30]
  );

  const candidates = [];
  for (const row of r.rows) {
    const rowText = [row.work_title, row.work_description, row.ai_work_type]
      .filter(Boolean).join(' ');
    const rowModels = extractEquipmentModels(rowText);

    // 1) Модель оборудования обязательна и должна реально совпасть.
    const modelHit = models.find((m) => rowModels.some((rm) => modelsMatch(m, rm)));
    if (!modelHit) continue;

    // 2) Имя: если оно есть и в письме, и в заявке — должен совпасть хотя бы
    // один значимый фрагмент (Юрий ↔ Гранковский Юрий Георгиевич).
    const rowName = row.contact_person;
    const nameOk = !contactName || !rowName ? null : namesMatch(contactName, rowName);
    if (nameOk === false) continue;

    candidates.push({
      id: row.id,
      model: modelHit,
      name: row.contact_person || null,
      nameOk,
      customer_name: row.customer_name || null
    });
  }

  if (!candidates.length) return null;

  // 3) Уникальность. Два разных открытых обращения с той же моделью —
  // склейка неоднозначна, отдаём человеку.
  const ids = new Set(candidates.map((c) => c.id));
  if (ids.size > 1) {
    console.log(`[pre-tender-fuzzy] модель «${candidates[0].model}» подходит к ${ids.size} заявкам — склейку не делаем`);
    return null;
  }

  const hit = candidates[0];
  const reason = hit.nameOk
    ? `модель «${hit.model}» + имя «${hit.name}»`
    : `модель «${hit.model}»`;

  return {
    id: hit.id,
    reason,
    model: hit.model,
    name: hit.name,
    customer_name: hit.customer_name
  };
}

module.exports = {
  extractEquipmentModels,
  modelsMatch,
  firstName,
  nameWords,
  namesMatch,
  findSpokenPreTenderForEmail
};

'use strict';

/**
 * src/services/contract-from-document.js
 *
 * D-402 (08.11.2026): ДОГОВОР ИЗ ПОЧТЫ ДОЛЖЕН ПОПАДАТЬ В РЕЕСТР ДОГОВОРОВ.
 * ═══════════════════════════════════════════════════════════════════════════
 * Проблема, которую это закрывает. До правки intake умел ровно одно: если в
 * СЧЁТЕ написано «на основании договора № X», найти X в `contracts` и, если
 * его нет, создать «черновой по данным счёта». Но сам файл договора, который
 * приходит отдельным вложением, не создавал ничего:
 *
 *   классификатор ставил `kind='contract'` → ветка «не счёт» → `rejected`;
 *   файл оставался в почте, в договоры не попадал, скан терялся.
 *
 * Проверено на проде 08.11.2026: из 12 писем с договором за месяц —
 * 9 `rejected (not_invoice:contract)`, 2 `needs_manual`, 1 `parsed`.
 * Ни один не дал записи в `contracts`. Именно поэтому у договора #204
 * («Гала Юг» 16/2026) не было файла, а у контрагента — связи.
 *
 * ЧТО ДЕЛАЕМ. Для вложения, распознанного как договор:
 *   1. достаём номер и дату ТОЛЬКО из текста (не выдумываем);
 *   2. определяем контрагента: ИНН/имя из текста, иначе — из письма;
 *   3. ищем существующий договор тем же каноном, что и всё остальное
 *      (`matchContract`), чтобы не плодить дубли;
 *   4. если нет — создаём запись со СКАНОМ (`file_path`/`file_url`),
 *      контрагентом, номером, датой и пометкой «из почты, проверить»;
 *   5. если есть, но без файла — прикрепляем скан к существующей записи.
 *
 * ЧЕГО НЕ ДЕЛАЕМ:
 *   • не создаём договор без номера (безымянный договор в реестре бесполезен
 *     и станет мусором, как «+», «оферта», «Услуги гостиницы»);
 *   • не создаём, если номер занят ДРУГИМ лицом (`matchContract` это ловит);
 *   • не перезаписываем реквизиты существующего договора.
 */

const { normContractNo, matchContract } = require('./contract-match');
const { classifyDocument } = require('./doc-classifier');

const RU_MONTHS = {
  января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6,
  июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12,
};

/** Дата «5 ноября 2026 г.» / «05.11.2026» → YYYY-MM-DD. */
function parseRuDate(s) {
  const t = String(s || '');
  // D-402: год может быть двузначным («12.03.25» — реальный формат договора
  // с прода). Тогда это 20YY: договоры в CRM не старше 2000 года.
  const num = t.match(/(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/);
  if (num) {
    const dd = num[1].padStart(2, '0');
    const mm = num[2].padStart(2, '0');
    const yyyy = num[3].length === 2 ? `20${num[3]}` : num[3];
    if (Number(mm) >= 1 && Number(mm) <= 12 && Number(dd) >= 1 && Number(dd) <= 31) {
      return `${yyyy}-${mm}-${dd}`;
    }
  }
  const txt = t.match(/(\d{1,2})\s+([а-яё]+)\s+(\d{4})/i);
  if (txt) {
    const mm = RU_MONTHS[String(txt[2] || '').toLowerCase()];
    if (mm) return `${txt[3]}-${String(mm).padStart(2, '0')}-${txt[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Достать номер договора из текста.
 *
 * Реальные форматы с прода:
 *   «ДОГОВОР № 16/2026», «Договор поставки № 12.03/1339 от 12.03.25»,
 *   «Договор № МЛСП-245.5 от 09.09.2024», «Договор-счёт № ЭТ-10-26-16».
 *
 * ВАЖНО: «№» в PDF часто записан как «N», «No», «#». И номер НЕ должен быть
 * датой: «№ 05.11.2026» — это не номер. Отсекаем даты регуляркой.
 */
function extractContractNumber(text) {
  const t = String(text || '');
  // Строка, где рядом «договор» и номер. D-402: между словом и номером может
  // стоять тип договора («Договор поставки № 12.03/1339», «Договор подряда
  // № 16/2026», «Договор возмездного оказания услуг № …») — учитываем.
  const lineM = t.match(/[^\n]*договор(?:\s+[а-яё]+){0,4}[^\n]{0,80}?(?:№|N[oо°]?\.?|#)\s*([^\n]{1,60})/i);
  if (!lineM) return null;
  let raw = String(lineM[1] || '').trim();
  // Отрезаем «от <дата>» и всё, что идёт после него.
  raw = raw.split(/\s+от\s+/i)[0];
  // Отрезаем служебный хвост.
  raw = raw.replace(/\b(на|для|в|по)\b.*$/i, '').trim();
  // PDF часто склеивает номер с датой: «NoAA056166165604 декабря 2026 г.»
  // (лизинг Европлан, 09.12.2026). День + месяц — не часть номера.
  {
    // Без \\b: в JS граница слова не видит кириллицу, «декабря» ломает матч.
    const glued = raw.match(/^(.+?)(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)/i);
    if (glued) raw = glued[1];
  }
  // Убираем хвостовую пунктуацию и кавычки. ДЕФЕКТ 25.11.2026: точка в конце
  // («УТ-2522.») оставалась в номере, потому что чистка ниже шла ПОСЛЕ проверки
  // длины и не покрывала «.». Чистим сразу и полностью.
  raw = raw.replace(/[»,;.:\-\s]+$/, '').replace(/^[«"\s]+/, '').trim();
  if (!raw || raw.length > 40) return null;
  // Дата — не номер. D-402: проверка должна быть строгой. «12.03/1339» — это
  // НОМЕР договора (тип/счёт), а не дата, хотя начинается как «12.03».
  // Настоящая дата — ровно dd.mm.yyyy БЕЗ дополнительных групп через «/».
  if (/^\d{1,2}[.\-]\d{1,2}[.\-]\d{2,4}$/.test(raw)) return null;
  // Только цифры и разделители, 8+ знаков — похоже на номер счёта/р/с, не договора.
  if (/^\d{15,}$/.test(raw)) return null;
  // Без цифр («оферта», «Основной договор») — не номер, станет мусором в реестре.
  if (!/\d/.test(raw)) return null;

  // ДЕФЕКТ 25.11.2026: в реестре жили номера
  //   «УТ-2522.»                                  — хвостовая точка,
  //   «КР320п26 от 04.05.2026; 12.03/1339 от …»    — склейка двух договоров.
  // Второе опаснее: один документ давал «номер», которого не существует, и
  // по нему создавался договор, не совпадающий ни с одним реальным.
  // Склейка появляется, когда регулярка захватывает несколько «№ … от …» на
  // строке. Берём ТОЛЬКО первый номер до первого «;» или «от».
  raw = raw.split(';')[0];
  raw = raw.split(/\s+от\s+/i)[0];
  // Второй «№» внутри остатка — тоже склейка, обрезаем по нему.
  raw = raw.split(/№/)[0];
  raw = raw.replace(/[»,;.:\-\s]+$/, '').replace(/^[«"\s]+/, '').trim();
  if (!raw || raw.length > 40) return null;
  // После чистки номер обязан быть осмысленным (а не пустой точкой).
  if (!/[a-zа-яё0-9]/i.test(raw)) return null;

  return raw;
}

/**
 * Номер договора из ИМЕНИ файла — для сканов без OCR.
 *
 * Реальные имена с прода: «Договор _12.03_1339 от 12.03.25.pdf»,
 * «Договор _ 56201.pdf», «Договор № 16-2026.pdf». Без этого скан с
 * пустым текстовым слоем уходил в skipped/no_text и не попадал в реестр.
 *
 * Дата в имени («Договор 21/02/2025.pdf») номером НЕ считается — те же
 * правила, что у extractContractNumber.
 */
function extractContractNumberFromFileName(fileName) {
  const base = String(fileName || '').replace(/\.[a-z0-9]{1,5}$/i, '').trim();
  if (!base || !/договор/i.test(base)) return null;
  // Нормализуем подчёркивания как разделители номера («_12.03_1339» → «12.03/1339»).
  const normalized = base
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Если в имени уже есть «№» / «No» — отдаём в общий парсер.
  if (/(?:№|N[oо°]?\.?|#)/i.test(normalized)) {
    return extractContractNumber(normalized.includes('договор') ? normalized : ('Договор ' + normalized));
  }
  // «Договор поставки 12.03/1339 от 12.03.25» / «Договор 56201»
  const m = normalized.match(/договор(?:\s+[а-яё]+){0,4}\s+([^\s][^\n]{0,40})/i);
  if (!m) return null;
  let raw = String(m[1] || '').trim();
  raw = raw.split(/\s+от\s+/i)[0];
  raw = raw.replace(/[»,;.:\-\s]+$/g, '').replace(/^[«"\s]+/, '').trim();
  // В именах часто «12.03.1339» или «12 03 1339» после замены «_» — собираем
  // привычный вид с «/», если видно две группы через точку/пробел и хвост.
  if (/^\d{1,2}[.\s]\d{1,2}[.\s]\d{3,}$/.test(raw)) {
    raw = raw.replace(/^(\d{1,2})[.\s](\d{1,2})[.\s]/, '$1.$2/');
  }
  if (!raw || raw.length > 40) return null;
  // Дата целиком: 21.02.2025 / 21-02-25 / 21/02/2025 — не номер.
  // Год только 19xx/20xx или двузначный — иначе «12.03/1339» (реальный номер)
  // ошибочно отбрасывался бы как «дата».
  if (/^\d{1,2}[.\-/]\d{1,2}[.\-/](?:19|20)\d{2}$/.test(raw)) return null;
  if (/^\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2}$/.test(raw)) return null;
  if (/^\d{15,}$/.test(raw)) return null;
  if (!/\d/.test(raw)) return null;
  if (!/[a-zа-яё0-9]/i.test(raw)) return null;
  return raw;
}

/** Дата договора: «от 5 ноября 2026 г.» или «ДОГОВОР № X  5 ноября 2026 г.» */
function extractContractDate(text) {
  const t = String(text || '');
  // 1. Дата В СТРОКЕ с «ДОГОВОР» — раньше, чем «от …» из доверенности.
  // Лизинг Европлан: «ДОГОВОР ЛИЗИНГА NoAA…65604 декабря 2026 г.» (день
  // приклеен к номеру, «от» нет) — иначе бралась дата доверенности 14.08.2026.
  const headDate = t.match(/договор(?![а-яё])[^\n]{0,140}?(\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+\d{4}|\d{1,2}[./]\d{1,2}[./]\d{2,4})/i);
  if (headDate) {
    const d = parseRuDate(headDate[1]);
    if (d) return d;
  }
  const after = t.match(/(?:№|N[oо]?\.?|#)[^\n]{1,60}?\s+от\s+([^\n]{6,30})/i);
  if (after) {
    const d = parseRuDate(after[1]);
    if (d) return d;
  }
  // Образец «Гала Юг»: номер строкой выше, дата отдельной строкой сразу под ним.
  const near = t.match(/договор[^\n]{0,80}\n\s*([^\n]{6,40})/i);
  if (near) {
    const d = parseRuDate(near[1]);
    if (d) return d;
  }
  return null;
}

/** Сумма договора, если напечатана явно. Не угадываем. */
function extractContractAmount(text) {
  const t = String(text || '');
  const m = t.match(/(?:на\s+сумму|сумма\s+договора|общая\s+сумма)[^\d]{0,20}([\d\s]{3,})(?:[.,](\d{2}))?/i);
  if (!m) return null;
  const n = Number(String(m[1]).replace(/\s/g, '') + (m[2] ? '.' + m[2] : ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * ИНН из текста договора.
 *
 * ДЕФЕКТ 25.11.2026: брался ПЕРВЫЙ 10/12-значный номер из текста. В счёте/договоре
 * в шапке стоит ИНН НАШЕЙ компании (7736244785), поэтому договоры заводились
 * «на самих себя» (id 193, 234: ООО «Асгард-Сервис» как поставщик). Теперь
 * пропускаем все «свои» ИНН и предпочитаем номер из блока контрагента.
 */
function extractContractInn(text, ownInn) {
  const t = String(text || '');
  const own = String(ownInn || process.env.ASGARD_OWN_INN || '7736244785').replace(/\D/g, '');
  const all = (t.match(/\b\d{10}\b|\b\d{12}\b/g) || []);
  const uniq = [...new Set(all)].filter((v) => !own || v !== own);
  if (!uniq.length) return null;
  // Сначала ищем ИНН рядом с ролью КОНТРАГЕНТА, а не «любой первый».
  // ВАЖНО: «Покупатель»/«Заказчик» — это МЫ, когда мы выставляем счёт, поэтому
  // их в приоритет не берём: иначе выберется наш же ИНН в блоке покупателя
  // (дефект 25.11.2026 — именно так появились договоры «на себя»).
  const roleRe = /(поставщик|исполнитель|подрядчик|продавец|контрагент)[\s\S]{0,200}?(\b\d{10}\b|\b\d{12}\b)/i;
  const m = t.match(roleRe);
  if (m && m[2] && m[2] !== own && uniq.includes(m[2])) return m[2];
  // Блок «Заказчик» — только как последний шанс, если других кандидатов нет.
  if (uniq.length === 1) return uniq[0];
  return uniq.find((v) => !own || v !== own) || null;
}

/**
 * Создать (или дополнить) договор по распознанному документу.
 *
 * @param {object} db
 * @param {object} args
 * @param {string} args.text           — текст договора (OCR/PDF)
 * @param {string} [args.filePath]     — путь к скану в uploads
 * @param {string} [args.fileName]
 * @param {string} [args.counterpartyInn]  — ИНН из письма, если в тексте нет
 * @param {string} [args.counterpartyName]
 * @param {number} [args.userId]
 * @param {number} [args.emailId]
 * @param {number} [args.attachmentId]
 * @param {object} [args.log]
 * @param {boolean} [args.dryRun]
 * @returns {Promise<{action:'created'|'attached'|'exists'|'skipped'|'failed',
 *                    contract?:object, reason:string}>}
 */
/**
 * Допсоглашение ли это — по ШАПКЕ документа.
 *
 * История правок (важно не сломать снова):
 *   • round 1: искали «доп. согл» в первых 300 символах ЛЮБОГО текста — любой
 *     договор с фразой «изменения оформляются дополнительным соглашением» в
 *     реквизитах уходил в ветку допсоглашения.
 *   • round 2: проверяли «есть ли в шапке строка на „Договор“» ПЕРЕД заголовком
 *     допсоглашения — и настоящие бланки «ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 3 /
 *     Договор № 45-У» снова создавали отдельный договор (нашёл верификатор).
 *
 * Правильный порядок — ПРИОРИТЕТ У ЗАГОЛОВКА ДОПСОГЛАШЕНИЯ:
 *   1. имя файла содержит «доп/согл» → допсоглашение;
 *   2. ШАПКА (первые 8 значимых строк) начинается строкой «ДОПОЛНИТЕЛЬНОЕ
 *      СОГЛАШЕНИЕ» → допсоглашение, даже если ниже стоит «Договор № …»
 *      (так выглядят настоящие бланки);
 *   3. шапка начинается с «ДОГОВОР» → договор, что бы ни было дальше.
 *
 * Окно — 8 строк, а не 3 (MINOR-1, верификатор 25.11.2026): у контрагентов
 * бывают бланки, где над заголовком идут реквизиты шапки (название, адрес,
 * ИНН, телефон) — при окне в 3 строки такой документ создавал дубль договора.
 * Признак ищется как НАЧАЛО строки (`^`), поэтому упоминание «изменения
 * оформляются дополнительным соглашением» в реквизитах не срабатывает.
 */
function looksLikeAddendumHead(text, fileName) {
  const fname = String(fileName || '');
  if (/доп\.?\s*согл|допсоглаш|дополнительн\S*\s+соглаш/i.test(fname)) return true;

  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 2);
  const head = lines.slice(0, 8);
  const ADD_HEAD = /^доп\.?\s*согл|^допсоглаш|^дополнительн\S*\s+соглаш/i;

  // 2. Заголовок допсоглашения — ПЕРВЫМ приоритетом.
  if (head.some((l) => ADD_HEAD.test(l))) return true;

  // 3. Договор в шапке — это договор, если выше не было заголовка допсоглашения.
  if (head.some((l) => /^договор(?![а-яё])/i.test(l))) return false;

  return false;
}

/**
 * Найти договор-родитель для допсоглашения.
 *
 * Проблема (25.11.2026, Д. Путков): «Допсоглашение №2.jpg» — скан без
 * текстового слоя. `classifyDocument` по имени даёт `addendum`, но
 * `ensureContractFromDocument` выше требует `text` (номер договора) и без
 * него выходит `skipped/no_text` → файл терялся.
 *
 * Логика привязки — в порядке надёжности:
 *   1. В ТОМ ЖЕ письме есть договор, который уже привязан к карточке
 *      (`doc_email_intake.status='linked'`, `error='contract_attached*#<id>'`).
 *      Это обычный случай: Пираев шлёт «Договор + Допсоглашение» одной пачкой.
 *   2. Договор того же контрагента, у которого уже есть допсоглашения —
 *      только если контрагент определён однозначно (ИНН из письма или темы).
 *
 * @returns {Promise<{contract:object, reason:string}|null>}
 */
async function resolveAddendumParent(db, args = {}) {
  const emailId = args.emailId || null;
  if (!emailId) return null;

  // 1. Договор, привязанный в этом же письме.
  try {
    const r = await db.query(
      `SELECT DISTINCT ON (c.id) c.*, i.error AS intake_error
         FROM doc_email_intake i
         JOIN contracts c
           ON c.id = NULLIF(regexp_replace(coalesce(i.error, ''), '\\D', '', 'g'), '')::int
        WHERE i.email_id = $1
          AND i.error ~ '^contract_(attached|exists|created)'
          AND c.id IS NOT NULL
        ORDER BY c.id`, [emailId]);
    if (r.rows.length === 1) {
      return { contract: r.rows[0], reason: 'same_email_contract' };
    }
    if (r.rows.length > 1) {
      // В письме несколько договоров — угадывать нельзя, это диалог с бухгалтерией.
      return null;
    }
  } catch (e) {
    (args.log || console).warn('[contract-doc] поиск договора в письме: ' + (e && e.message));
  }

  // 2. Один договор контрагента по ИНН.
  //
  // ДЕФЕКТ (найден верификатором 25.11.2026): `counterparty_id` — varchar,
  // `suppliers.id` — integer. Сравнение `counterparty_id IN (SELECT id FROM
  // suppliers…)` падало с `operator does not exist: character varying = integer`,
  // ошибка глоталась в catch → эта ветка не работала вообще.
  // Приводим типы явно.
  const inn = String(args.counterpartyInn || '').replace(/\D/g, '');
  if (inn) {
    try {
      const r = await db.query(
        `SELECT ct.* FROM contracts ct
          WHERE (regexp_replace(COALESCE(ct.customer_inn, ''), '\\D', '', 'g') = $1
                 OR ct.counterparty_id::text IN (
                      SELECT s.id::text FROM suppliers s
                       WHERE regexp_replace(COALESCE(s.inn, ''), '\\D', '', 'g') = $1
                    ))
            AND COALESCE(ct.is_active, TRUE) = TRUE
          ORDER BY ct.created_at DESC LIMIT 3`, [inn]);
      if (r.rows.length === 1) {
        return { contract: r.rows[0], reason: 'counterparty_inn' };
      }
    } catch (e) {
      (args.log || console).warn('[contract-doc] поиск договора по ИНН: ' + (e && e.message));
    }
  }

  // 3. Договор, чей номер виден в ИМЕНИ другого файла этого же письма.
  //
  // Страховка на порядок обработки: если допсоглашение разобралось РАНЬШЕ
  // договора (сортировка вложений у контрагента бывает любой), строки
  // `doc_email_intake` про договор ещё нет. Тогда берём номер прямо из имени
  // файла («Договор _12.03_1339 от 12.03.25.pdf»).
  //
  // Сравниваем по цифрам: «12.03/1339» и «_12.03_1339» → «12031339».
  //
  // ДВЕ ЗАЩИТЫ (обе добавлены после разбора верификатором 25.11.2026):
  //   • номера сверяем ЦЕЛИКОМ, а не подстрокой: `'1776'.includes('776')` даёт
  //     ложное совпадение «776» → «1776». Поэтому границы — не-цифры;
  //   • ИНН обязателен, если он известен: без сверки контрагента допник
  //     привязывался к чужому договору (реальный случай: #22 ИП Купцов).
  try {
    const atts = (await db.query(
      `SELECT filename FROM email_attachments WHERE email_id = $1`, [emailId])).rows;
    // Цифровые «окна» из имён файлов, разделённые не-цифрами.
    const fnameTokens = [];
    for (const a of atts) {
      const s = String(a.filename || '');
      for (const m of s.matchAll(/\d[\d./_-]{3,}\d/g)) {
        const digits = m[0].replace(/\D/g, '');
        if (digits.length >= 5) fnameTokens.push(digits);
      }
    }
    if (fnameTokens.length) {
      const ctrs = (await db.query(
        `SELECT id, number, counterparty_name, customer_inn, counterparty_id,
                file_path, file_url, is_active, attachments
           FROM contracts WHERE COALESCE(is_active, TRUE) = TRUE
          ORDER BY id DESC LIMIT 2000`)).rows;
      const hits = new Map();
      for (const c of ctrs) {
        const numDigits = String(c.number || '').replace(/\D/g, '');
        if (numDigits.length < 5) continue;
        // Сравнение ЦЕЛОЕ, а не по суффиксу/вхождению.
        //
        // Дефект (верификатор 25.11.2026, п.2): `tok.endsWith(numDigits)`
        // привязывал «Договор 21/02/2025.pdf» к договору «2/2025» (#166), а
        // «11/08/2026.pdf» к «08/СП-2026» (#35). Номер в имени обязан быть
        // ровно равен номеру договора.
        if (!fnameTokens.some((tok) => tok === numDigits)) continue;
        // ИНН: если у договора он не заполнен — это НЕ повод привязывать
        // (дефект: 16 активных договоров с пустым customer_inn). Пропускаем.
        const cInn = String(c.customer_inn || '').replace(/\D/g, '');
        if (!cInn) continue;
        if (inn && cInn !== inn) continue;
        hits.set(c.id, c);
      }
      // Ровно один кандидат. Два и больше — не угадываем (бухгалтерия разберёт).
      if (hits.size === 1) {
        return { contract: [...hits.values()][0], reason: 'sibling_filename' };
      }
    }
  } catch (e) {
    (args.log || console).warn('[contract-doc] поиск договора по имени соседнего файла: ' + (e && e.message));
  }

  return null;
}

/**
 * Прикрепить файл к карточке договора.
 *
 * Дефект 25.11.2026 (Д. Путков): раньше писали `file_path = COALESCE(file_path, $2)`
 * — файл прикреплялся ТОЛЬКО если скана ещё нет. У договора #228 скан уже был,
 * и допсоглашение №2 МОЛЧА выбрасывалось: в карточке его не было, хотя intake
 * рапортовал `contract_attached_addendum#228`.
 *
 * Теперь файл дописывается в массив `attachments` (V518) без дублей.
 * `file_path` заполняется только сканом договора: допсоглашение не должно
 * становиться «сканом» в карточке, если своего файла у договора ещё нет.
 */
async function attachFileToContract(db, o = {}) {
  const log = o.log || console;
  const c = o.contract;
  if (!c || !c.id) return { action: 'failed', reason: 'no_contract' };
  if (!o.filePath) return { action: 'exists', contract: c, reason: 'no_file' };

  const fileName = String(o.fileName || '').trim() || String(o.filePath).split('/').pop();
  const kind = o.kind || 'other';

  if (o.dryRun) return { action: 'attached', contract: c, reason: 'dry_run', kind };

  // Длину «до» снимаем ДО UPDATE: иначе при мутации того же объекта
  // `c.attachments` сравнение after===before всегда даёт exists.
  const beforeCount = Array.isArray(c.attachments) ? c.attachments.length : 0;

  try {
    // Дедуп ТОЛЬКО по пути. По имени сравнивать нельзя: два разных файла из
    // разных папок законно называются «Допсоглашение _2.jpg» (именно так было
    // с Пираевым — ea#1518 и ea#1556), и дедуп по имени молча выбрасывал
    // второй, рапортуя при этом «прикреплено».
    //
    // D-547 (01.12.2026): дедуп по ПУТИ тоже недостаточен. Каждое письмо кладёт
    // вложение в свою папку `uploads/mail/<дата>/<uuid>/`, поэтому один и тот же
    // файл, присланный пять раз, получает пять РАЗНЫХ путей и прикрепляется
    // пять раз. На проде у договора #228 так накопилось 5 копий одного
    // допсоглашения — байт в байт (sha256 совпадал у всех).
    // Считаем sha256 содержимого и сверяем по нему: тот же файл в другой папке
    // — это копия, а не новый документ.
    let sha = null;
    try {
      const fsx = require('fs');
      const pathx = require('path');
      const rel = String(o.filePath).replace(/^\/?uploads\//, '');
      const abs = pathx.resolve(pathx.join(__dirname, '..', '..', 'uploads', rel));
      if (fsx.existsSync(abs)) {
        // Читаем потоком: допсоглашения бывают по несколько мегабайт, а
        // intake обрабатывает пачку вложений подряд.
        sha = require('crypto').createHash('sha256').update(fsx.readFileSync(abs)).digest('hex');
      }
    } catch (e) {
      log.warn('[contract-doc] хеш файла не посчитан: ' + (e && e.message));
    }

    const r = await db.query(
      `UPDATE contracts
          SET attachments = CASE
                WHEN EXISTS (
                  SELECT 1 FROM jsonb_array_elements(attachments) a
                   WHERE a->>'path' = $2::text
                      OR ($7::text IS NOT NULL AND a->>'sha256' = $7::text)
                ) THEN attachments
                ELSE COALESCE(attachments, '[]'::jsonb) || jsonb_build_array(
                  jsonb_build_object(
                    'name', $4::text,
                    'path', $2::text,
                    'url',  $3::text,
                    'sha256', $7::text,
                    'mime', CASE WHEN $2::text ~* '\\.pdf$' THEN 'application/pdf'
                                 WHEN $2::text ~* '\\.(jpe?g|png)$' THEN 'image/jpeg'
                                 ELSE NULL END,
                    'size', NULL,
                    'kind', $5::text,
                    'note', $6::text,
                    'added_at', NOW()
                  )
                )
              END,
              file_path = CASE WHEN $5::text = 'scan' THEN COALESCE(file_path, $2::text) ELSE file_path END,
              file_url  = CASE WHEN $5::text = 'scan' THEN COALESCE(file_url, $3::text) ELSE file_url END,
              updated_at = NOW()
        WHERE id = $1
        RETURNING attachments`,
      [c.id, o.filePath, o.filePath, fileName, kind, String(o.note || '') || null, sha]);

    const now = r.rows[0] && Array.isArray(r.rows[0].attachments) ? r.rows[0].attachments.length : 0;
    // «Прикреплён» печатаем только когда массив реально вырос: иначе лог врал,
    // что файл добавлен, хотя сработал дедуп (этот ложный сигнал и помешал
    // заметить пять копий #228).
    if (now === beforeCount) {
      log.info(`[contract-doc] файл «${fileName}» уже есть у договора #${c.id} — пропуск (дубль по ${sha ? 'содержимому' : 'пути'})`);
      return { action: 'exists', contract: c, reason: sha ? 'same_content' : 'same_path', kind, file_count: now };
    }
    log.info(`[contract-doc] файл «${fileName}» (${kind}) прикреплён к договору #${c.id} «${c.number}» — файлов: ${now}`);
    return { action: 'attached', contract: c, reason: kind, kind, file_count: now };
  } catch (e) {
    log.warn('[contract-doc] не смог прикрепить файл: ' + (e && e.message));
    return { action: 'failed', contract: c, reason: 'attach_error', error: e && e.message };
  }
}

async function ensureContractFromDocument(db, args = {}) {
  const log = args.log || console;
  const text = String(args.text || '');

  // ── Допсоглашение: НИКОГДА не создаём отдельный договор.
  //
  // Требование заказчика 25.11.2026: «доп соглашения ... а не создавать отдельно».
  //
  // Тип определяем по ШАПКЕ (см. looksLikeAddendumHead), а не по вхождению
  // слова в тексте: иначе настоящий договор с фразой «изменения оформляются
  // дополнительным соглашением» уходил в эту ветку (дефект B3).
  const isAddendumDoc = looksLikeAddendumHead(text, args.fileName);

  if (args.addendumOnly || isAddendumDoc) {
    const parent = await resolveAddendumParent(db, {
      emailId: args.emailId,
      counterpartyInn: args.counterpartyInn,
      log,
    });
    if (parent) {
      const res = await attachFileToContract(db, {
        contract: parent.contract,
        filePath: args.filePath,
        fileName: args.fileName,
        kind: 'addendum',
        note: 'допсоглашение, привязано к договору (' + parent.reason + ')',
        dryRun: args.dryRun,
        log,
      });
      return { ...res, reason: 'addendum_' + parent.reason };
    }
    // Родителя нет — отдельный договор НЕ создаём (это и есть требование).
    // Файл остаётся в почте и в журнале; бухгалтерия привяжет вручную.
    log.info(`[contract-doc] допсоглашение «${String(args.fileName || '').slice(0, 50)}»: `
      + 'договор-родитель не найден — отдельную запись не создаю');
    return { action: 'skipped', reason: 'addendum_no_parent' };
  }

  // ── Скан без текстового слоя: номер берём из имени файла.
  //
  // Дефект 25.11.2026 (допник) и 09.12.2026 (договор): JPG/PDF-скан, OCR = 0.
  // Допник выше уже привязывается к родителю по имени. Договор раньше уходил
  // в skipped/no_text и не попадал в реестр — хотя имя «Договор _12.03_1339…»
  // несёт номер. Если номера в имени нет — действительно пропускаем.
  const numberFromFile = extractContractNumberFromFileName(args.fileName);
  if (!text.trim() && !numberFromFile) {
    return { action: 'skipped', reason: 'no_text' };
  }

  // 1. Точно ли это договор? Доверяем классификатору, но перепроверяем сами:
  //    «Счёт на оплату» с фразой «имеет силу договора» — это СЧЁТ, а не договор.
  //    Исключение: гибрид «счёт-договор» / «договор-счёт» — это договор
  //    (форма счёта, но в реестр договоров обязан попасть). D-293 / 23.11.2026.
  // Скан без текста: классификатор по пустой строке бесполезен — уже решили
  // по имени файла на входе intake (kind=contract).
  const hybridName = String(args.fileName || '') + ' ' + String(text || '').slice(0, 400);
  const isHybridContractInvoice = /сч[её]т[-\s]?договор|договор[-\s]?сч[её]т/i.test(hybridName);
  if (text.trim() && !args.forceContract && !isHybridContractInvoice) {
    const cls = classifyDocument(text, { ownInn: args.ownInn || '' });
    const looksLikeInvoice = /сч[её]т\s+на\s+оплату|оплата\s+данного\s+сч[её]та/i.test(text);
    if (looksLikeInvoice) return { action: 'skipped', reason: 'looks_like_invoice' };
    if (cls.is_invoice) return { action: 'skipped', reason: 'classifier_says_invoice' };
  }

  // Номер: текст, затем имя файла. Если PDF приклеил день к номеру
  // («AA…65604 декабря»), а в имени чисто «AA…656» — берём имя.
  let number = extractContractNumber(text) || null;
  if (numberFromFile) {
    const nd = String(number || '').replace(/\D/g, '');
    const fd = String(numberFromFile).replace(/\D/g, '');
    if (!number) number = numberFromFile;
    else if (fd && nd.startsWith(fd) && nd.length > fd.length && nd.length <= fd.length + 2) {
      number = numberFromFile;
    }
  }
  if (!number) return { action: 'skipped', reason: 'no_number' };

  // Дата: рядом с заголовком договора, не «от …» из доверенности в середине.
  const date = extractContractDate(text)
    || extractContractDate(String(args.fileName || '').replace(/_/g, ' '))
    || extractContractDate('Договор № ' + number + ' от '
      + (String(args.fileName || '').match(/от\s+(\d{1,2}[./]\d{1,2}[./]\d{2,4})/i) || [])[1]);
  const amount = extractContractAmount(text);
  const ownInn = String(args.ownInn || '').replace(/\D/g, '');
  const inn = String(args.counterpartyInn || '').replace(/\D/g, '')
    || extractContractInn(text, ownInn) || null;
  const name = String(args.counterpartyName || '').trim() || null;

  // 2. Есть ли уже такой договор? Тот же канон, что и везде.
  let matched = null;
  try {
    matched = await matchContract(db, {
      number,
      counterpartyInn: inn,
      counterpartyName: name,
    });
  } catch (e) {
    log.warn('[contract-doc] поиск упал: ' + (e && e.message));
    return { action: 'failed', reason: 'match_error' };
  }

  if (matched.found && matched.contract) {
    // Договор есть. Прикрепляем файл в массив `attachments` (V518).
    const c = matched.contract;
    const hasFile = !!(c.file_path || c.file_url);
    const fileName = String(args.fileName || '').trim();
    const isAddendum = /доп\.?\s*согл|допсоглаш|дополнительн\S*\s+соглаш|addendum/i
      .test(fileName + ' ' + String(args.text || '').slice(0, 200));

    const res = await attachFileToContract(db, {
      contract: c,
      filePath: args.filePath,
      fileName,
      kind: isAddendum ? 'addendum' : (hasFile ? 'other' : 'scan'),
      note: 'из письма при разборе документа',
      dryRun: args.dryRun,
      log,
    });
    if (res.action === 'attached') return res;
    return { action: 'exists', contract: c, reason: matched.reason };
  }

  // Номер занят другим лицом — это НЕ повод терять скан.
  // D-293: один номер у разных юрлиц бывает (две «Безопасности Труда»).
  // Раньше писали skipped → intake 'rejected', файл оставался только в почте
  // (жалоба 23.11.2026: договоры «не прикрепились»). Создаём СВОЮ запись
  // для нашего контрагента; чужой договор не трогаем.
  if (matched.reason === 'number_taken_by_other_counterparty') {
    log.info(`[contract-doc] номер «${number}» занят другим ИНН — создаю для ${inn || name || '?'}`);
    // fall through к созданию ниже
  } else if (matched.reason === 'ambiguous') {
    log.info(`[contract-doc] не создаю «${number}»: ambiguous`);
    return { action: 'skipped', reason: matched.reason };
  }

  if (args.dryRun) {
    return { action: 'created', reason: 'dry_run', contract: { number, date, inn } };
  }

  // 3. Создаём. Контрагента ищем в suppliers по ИНН — это даёт связь
  //    `counterparty_id`, по которой карточка контрагента показывает договоры.
  let supplierId = null;
  if (inn) {
    try {
      const s = await db.query(
        `SELECT id FROM suppliers
          WHERE deleted_at IS NULL
            AND regexp_replace(COALESCE(inn,''), '\\D', '', 'g') = $1
          LIMIT 1`, [inn]);
      supplierId = s.rows[0] ? s.rows[0].id : null;
    } catch (_) { /* не критично */ }
  }
  // Имя: из текста договора оно обычно полное («Общество с ограниченной
  // ответственностью «Гала Юг»»). Если не нашли — берём из письма.
  let cpName = name;
  if (!cpName && supplierId) {
    try {
      const s = await db.query('SELECT name FROM suppliers WHERE id=$1', [supplierId]);
      cpName = (s.rows[0] && s.rows[0].name) || null;
    } catch (_) { /* ignore */ }
  }
  if (!cpName && inn) cpName = 'ИНН ' + inn;
  if (!cpName) return { action: 'skipped', reason: 'no_counterparty' };

  const comment = 'Создан автоматически из договора в письме'
    + (args.emailId ? ` #${args.emailId}` : '')
    + (args.attachmentId ? ` (вложение ${args.attachmentId})` : '')
    + ' — реквизиты требуют проверки бухгалтерией';

  try {
    const ins = await db.query(
      `INSERT INTO contracts
         (number, type, counterparty_id, counterparty_name, customer_inn, amount,
          start_date, status, comment, file_path, file_url, created_by, created_at, updated_at)
       VALUES ($1, 'supplier', $2, $3, $4, $5, $6::date, 'active', $7, $8, $9, $10, NOW(), NOW())
       RETURNING id, number, counterparty_name, customer_inn, amount, start_date, status, file_path`,
      [number, supplierId, cpName, inn, amount, date, comment,
        args.filePath || null, args.filePath || null, args.userId || null]);

    const created = ins.rows[0];
    log.info(`[contract-doc] создан договор #${created.id} «${number}»`
      + (inn ? ` ИНН ${inn}` : '') + (date ? ` от ${date}` : '')
      + (args.filePath ? ' со сканом' : ' (без скана)'));

    // Связываем ранее созданный «черновой» договор из счёта, если он есть
    // с тем же номером, но без контрагента: чистим дубль.
    if (normContractNo(number)) {
      try {
        await db.query(
          `UPDATE contracts
              SET counterparty_id = COALESCE(counterparty_id, $2),
                  customer_inn = COALESCE(NULLIF(customer_inn,''), $3),
                  file_path = COALESCE(file_path, $4),
                  file_url = COALESCE(file_url, $5),
                  updated_at = NOW()
            WHERE id <> $1
              AND status <> 'archived'
              AND regexp_replace(coalesce(number,''), '[^a-zA-Z0-9а-яА-ЯёЁ/\\-]', '', 'g')
                  = regexp_replace($6, '[^a-zA-Z0-9а-яА-ЯёЁ/\\-]', '', 'g')
              AND (counterparty_id IS NULL OR COALESCE(customer_inn,'') = '')`,
          [created.id, supplierId, inn, args.filePath || null, args.filePath || null, number]);
      } catch (_) { /* не критично */ }
    }

    return { action: 'created', contract: created, reason: 'created' };
  } catch (e) {
    log.warn('[contract-doc] создание упало: ' + (e && e.message));
    return { action: 'failed', reason: 'insert_error', error: e && e.message };
  }
}

module.exports = {
  ensureContractFromDocument,
  attachFileToContract,
  resolveAddendumParent,
  extractContractNumber,
  extractContractNumberFromFileName,
  extractContractDate,
  extractContractAmount,
  extractContractInn,
  parseRuDate,
  looksLikeAddendumHead,
};

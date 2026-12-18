'use strict';

/**
 * V398 (Часть II): оркестратор intake — письмо со счётом → заявка + реестр.
 * ═══════════════════════════════════════════════════════════════════════════
 * Конвейер: email (+вложения) → OCR/vision → extractInvoice → антидубль →
 *   doc_email_intake → doc_registry («дозаполнить») → payment_invoices(awaiting_dir).
 *
 * Инварианты:
 *   • каждый счёт письма — ОТДЕЛЬНАЯ запись (N вложений = N заявок);
 *   • антидубль в 3 слоя: (1) UNIQUE doc_email_intake(email_id,attachment_id);
 *     (2) совпадение с уже существующим doc_registry → только СВЯЗАТЬ;
 *     (3) UNIQUE payment_invoices.doc_registry_id;
 *   • низкая уверенность разбора → не создаём платёж, помечаем needs_manual;
 *   • реестр — со статусом «дозаполнить» (is_incomplete = true там, где нужно).
 */

  const { extractInvoice, extractInvoiceLines, extractInvoiceDateFromHint } = require('./invoice-extract');
const { classifyDocument } = require('./doc-classifier');
const { parsePaymentIntent, parseDeliveryHint } = require('./payment-intent');
const { matchContract, matchWork } = require('./contract-match');
const { enrichCatalogFromLines } = require('./catalog-from-invoice');
// D-283 (аудит 19.10.2026): tidyOrgName существовал и корректно чинил
// `ООО "ТД "БАШПРОМТОРГ"` (незакрытая внешняя кавычка), но в intake его НЕ
// вызывали — в заявку и реестр попадало кривое имя. Подключаем.
const { tidyOrgName } = require('../lib/item-name-clean');
// Единая нормализация имени контрагента (18.11.2026). Ниже стоял
// `dedupMod`, которого в модуле нет: локальный `require` на строке 857
// назывался `dedup` и жил внутри другой функции. Поиск карточки
// контрагента по названию падал с ReferenceError — приходил новый
// поставщик-дубль вместо привязки к существующему.
const DEDUP = require('./doc-dedup');

/**
 * D-283 (аудит 19.10.2026): допустимые ставки НДС по НК РФ.
 * В БД лежал 9.91% у счёта АэроОтель №1388 — такой ставки не существует.
 * Валидация была только в AI-ветке (invoice-ai-extract), а регулярный
 * фолбэк клал ставку как есть. Здесь — последний рубеж перед записью.
 */
const VAT_OK = [0, 5, 7, 10, 20, 22];

/** Порог уверенности (настройка email_parse_confidence_min, fallback 0.7). */
async function confidenceMin(db) {
  try {
    const r = await db.query(`SELECT value_json FROM settings WHERE key='email_parse_confidence_min' LIMIT 1`);
    if (r.rows[0]) { let v = r.rows[0].value_json; try { v = JSON.parse(v); } catch (_) {} const n = parseFloat(v); if (Number.isFinite(n)) return n; }
  } catch (_) {}
  return 0.7;
}

/**
 * V408: объект из ТЕМЫ письма. Инициаторы пишут «МЛСП, Замена факельного оголовка:
 * счет от WILDBERRIES», а в самом счёте объекта нет (Wildberries/Ozon его не пишут).
 * Берём часть темы ДО служебных «хвостов» (счёт/счет/оплата/№/от) и отбрасываем
 * префиксы пересылки (Fwd:/Re:/FW:). Если осмысленного текста нет — null.
 * @param {string} subject
 * @returns {string|null}
 */
function extractWorkHintFromSubject(subject) {
  let s = String(subject || '').trim();
  if (!s) return null;
  // Снимаем префиксы пересылки/ответа (их может быть несколько).
  s = s.replace(/^\s*((fwd?|fw|re|пересылка|ответ)\s*:\s*)+/i, '').trim();
  // Обрезаем служебный хвост: «: счет от …», «— счёт №…», «оплата по счёту…».
  s = s.split(/\s*[:—–-]\s*(?:сч[её]т|оплат|invoice|плат[её]ж)/i)[0];
  // D-325 (заказчик 21.10.2026): типичный формат инициатора — через ЗАПЯТУЮ,
  // без двоеточия: «Новошахтинский НПЗ, счет АТЧ-26796 от 21.10.26 Акватрио».
  // Прежние правила резали только «: счёт» и « счёт», поэтому объект оставался
  // с мусорным хвостом и matchWork его не находил.
  // Режем по запятой ПЕРЕД служебным словом (счёт/счет/оплата/инвойс).
  s = s.split(/,\s*(?:сч[её]т|оплат|invoice|плат[её]ж)/i)[0];
  // И просто «, счет от WILDBERRIES» без двоеточия.
  s = s.split(/\s+сч[её]т\b/i)[0];
  s = s.split(/,\s*сч[её]т[а-яё-]*/i)[0];
  // D-325: «АГПЗ. Безопасность труда. Счёт №УТ-2357…» — разделитель ТОЧКА.
  // Режем по «. Счёт/Счет», иначе номер счёта остаётся в подсказке.
  s = s.split(/\.\s*сч[её]т[а-яё-]*/i)[0];
  s = s.replace(/[.,;:]+$/g, '').trim();
  // Отбрасываем мусор и слишком короткие строки.
  if (s.length < 3) return null;
  if (/^(сч[её]т|оплата|invoice|без темы|no subject)$/i.test(s)) return null;
  // D-325 (21.10.2026): служебные префиксы НЕ являются объектом.
  // «Офис: Счет …» — это ОФИСНЫЕ РАСХОДЫ (spend_kind='office'), а не объект.
  // Такая подсказка либо не находится (теряем объект), либо находит чужую
  // работу. ВАЖНО: аббревиатуры объектов (АГПЗ, МЛСП, АГХК, НЗНП) сюда НЕ
  // входят — это настоящие объекты («АГПЗ» → работа #417).
  const GENERIC = /^(офис|офисные|офисный|склад|складские|ахо|прочее|разное|закупка|закупки|материалы|услуги|работы|договор|договоры|объект|счёт|счет|оплата|счета|счета на оплату|re|fw)$/i;
  if (GENERIC.test(s.trim())) return null;
  // Одиночное слово без цифр и без второй части — почти всегда категория.
  // НО аббревиатуры объектов (АГПЗ, МЛСП, АГХК, НЗНП) — настоящие названия:
  // «АГПЗ» успешно привязывается к работе #417. Их не отбрасываем.
  const ABBR = /^[А-ЯЁA-Z]{3,8}$/;
  if (!/\s/.test(s.trim()) && s.trim().length < 5 && !ABBR.test(s.trim())) return null;
  return s.slice(0, 160);
}

/**
 * V407: определить инициатора заявки по адресу отправителя.
 *
 * Зачем: раньше во всех путях стояло `userId || 1` → ответственным за документ
 * становился ADMIN, хотя письмо послал РП. Заказчик 18.10.2026: «это почта РП
 * Андросова, по логике он должен быть ответственным за доки».
 *
 * ВАЖНО: одна и та же почта может быть у НЕСКОЛЬКИХ пользователей (в тестовой БД
 * `n.androsov@asgard-service.com` есть у ADMIN, FIELD_WORKER и HEAD_TO).
 * Поэтому выбор детерминированный и осмысленный:
 *   1) пользователь с этой почтой, на которого заведены РАБОТЫ (pm_id) — он и есть РП;
 *   2) иначе — самый «профильный» по роли (PM/HEAD_PM/PROC/TO → BUH → остальные);
 *   3) иначе — самый ранний (самый старый аккаунт: обычно это основной сотрудник).
 * Ничего не выдумываем: если почта чужая (внешний поставщик) — вернём null,
 * и вызывающий код решит сам (заявку всё равно создадим).
 */
async function resolveSenderUserId(db, email) {
  let from = String((email && (email.from_email || email.from)) || '').trim().toLowerCase();
  // Подстраховка: объект письма может прийти без адреса отправителя (разные пути
  // вызова передают то `email`, то только `email.id`). Тогда читаем из БД —
  // иначе инициатор молча свалится в fallback и им станет админ.
  if (!from && email && email.id) {
    try {
      const r = await db.query(`SELECT from_email FROM emails WHERE id=$1`, [email.id]);
      if (r.rows[0]) from = String(r.rows[0].from_email || '').trim().toLowerCase();
    } catch (_) { /* нет письма — работаем как есть */ }
  }
  const addr = (from.match(/<([^>]+)>/) || [null, from])[1];
  if (!addr || !addr.includes('@')) return null;
  try {
    // 1) Корпоративная почта пользователя — САМЫЙ ДОСТОВЕРНЫЙ источник.
    // Порядок ВАЖЕН (дыра Д-3 верификатора 19.10.2026): раньше алиасы читались
    // ПЕРВЫМИ, и выученный по подделанному `From` алиас перекрывал живого владельца
    // корпоративного адреса. Теперь прямые источники приоритетнее алиасов.
    const { rows } = await db.query(
      `SELECT u.id, u.role,
              (SELECT count(*) FROM works w WHERE w.pm_id = u.id AND w.deleted_at IS NULL) AS works_cnt
         FROM users u
        WHERE lower(u.email) = $1 AND u.is_active IS NOT FALSE
        ORDER BY works_cnt DESC, u.id ASC
        LIMIT 10`,
      [addr]
    );
    if (rows.length) {
      const owner = rows.find((r) => Number(r.works_cnt) > 0);
      if (owner) return owner.id;
      const byRole = ['PM', 'HEAD_PM', 'PROC', 'TO', 'HEAD_TO', 'BUH', 'OFFICE_MANAGER']
        .map((role) => rows.find((r) => String(r.role) === role)).find(Boolean);
      if (byRole) return byRole.id;
      return rows[0].id;
    }
    // 2) Алиасы (почта → пользователь): нестандартные адреса (pd@ = Путков) и
    //    личные почты. Учитываем только АКТИВНОГО пользователя (дыра Д-4:
    //    деактивированный сотрудник не должен продолжать получать счета).
    const al = await db.query(
      `SELECT a.user_id FROM user_email_aliases a
         JOIN users u ON u.id = a.user_id
        WHERE lower(a.email)=$1 AND a.user_id IS NOT NULL AND u.is_active IS NOT FALSE
        LIMIT 1`,
      [addr]);
    if (al.rows[0]) return al.rows[0].user_id;
    // 3) личная почта сотрудника (employees.email → employees.user_id → users).
    const emp = await db.query(
      `SELECT u.id, u.role,
              (SELECT count(*) FROM works w WHERE w.pm_id = u.id AND w.deleted_at IS NULL) AS works_cnt
         FROM employees e JOIN users u ON u.id = e.user_id
        WHERE lower(e.email) = $1 AND u.is_active IS NOT FALSE
        ORDER BY works_cnt DESC, u.id ASC
        LIMIT 10`,
      [addr]
    );
    if (emp.rows.length) {
      const owner = emp.rows.find((r) => Number(r.works_cnt) > 0);
      if (owner) return owner.id;
      const byRole = ['PM', 'HEAD_PM', 'PROC', 'TO', 'HEAD_TO', 'BUH', 'OFFICE_MANAGER']
        .map((role) => emp.rows.find((r) => String(r.role) === role)).find(Boolean);
      if (byRole) return byRole.id;
      return emp.rows[0].id;
    }
    // 3) Почта не привязана ни к пользователю, ни к сотруднику.
    // Заказчик 19.10.2026: НЕ отдаём заявку админу (сотрудник её не увидит).
    // Назначаем ОФИС-МЕНЕДЖЕРА (Тумаева) — она сама переназначит ответственного.
    return await resolveOfficeManagerId(db);
  } catch (_) {
    return null;
  }
}

/**
 * Фолбэк-ответственный, когда отправитель письма не опознан.
 * Офис-менеджер (настройка `doc_fallback_owner_user_id`, иначе первый активный
 * OFFICE_MANAGER по id). Заказчик 19.10.2026: ей передаём счёт и она меняет
 * ответственного — лучше, чем «уйдёт админу и потеряется».
 */
async function resolveOfficeManagerId(db) {
  try {
    const s = await db.query(`SELECT value_json FROM settings WHERE key='doc_fallback_owner_user_id' LIMIT 1`);
    if (s.rows[0]) {
      let v = s.rows[0].value_json; try { v = JSON.parse(v); } catch (_) {}
      const n = parseInt(v, 10);
      if (Number.isFinite(n)) return n;
    }
  } catch (_) { /* нет настройки — берём по роли */ }
  try {
    const r = await db.query(
      `SELECT id FROM users WHERE role='OFFICE_MANAGER' AND is_active IS NOT FALSE ORDER BY id ASC LIMIT 1`);
    return r.rows[0] ? r.rows[0].id : null;
  } catch (_) {
    return null;
  }
}

/** Ссылка на email/attachment (можно передать как id, так и объекты). */
function ids(email, attachment) {
  return {
    emailId: email && (email.id || email) || null,
    attachmentId: attachment && (attachment.id || attachment) || null
  };
}

/**
 * Снять Markdown-разметку из текста, полученного от vision-OCR.
 *
 * D-398 (08.11.2026). Модель возвращает реквизиты размеченными:
 *
 *   **Тип документа:** Счёт
 *   **БИК:** 044525593
 *   | Наименование | Кол-во | Сумма |
 *   - пункт списка
 *   ## Заголовок
 *
 * Классификатор, экстрактор реквизитов и ИИ ждут обычный текст счёта: их
 * регулярки (`БИК[\s:№]*\d{9}`, `Р/с …\d{20}`, `Счёт на оплату № …`) двоеточие
 * после `**` не пропускают. В результате настоящий счёт классифицировался как
 * `other` / `no_bank` и отклонялся.
 *
 * ВАЖНО: функцию вызывают ТОЛЬКО для OCR-текста. Перед снятием проверяем, что
 * разметка действительно есть — иначе обычный текст счёта, где встречается
 * дефис в начале строки, мог бы пострадать.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripMarkdown(raw) {
  const s = String(raw || '');
  if (!s) return '';
  // Признаки разметки: жирный/курсив, заголовки, таблицы, списки.
  const hasMarkup = /\*\*[^*\n]+\*\*/.test(s)
    || /^#{1,6}\s+\S/m.test(s)
    || /^\s*\|.*\|/m.test(s)
    || /^\s*[-*]\s+\S/m.test(s);
  if (!hasMarkup) return s;

  let out = s
    // `**жирный**`, `__жирный__`, `*курсив*`, `_курсив_`
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,:;)]|$)/g, '$1$2')
    // Заголовки `## …`
    .replace(/^#{1,6}\s+/gm, '')
    // Таблицы: убираем разделители, оставляем содержимое ячеек через пробел
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '')
    .replace(/\s*\|\s*/g, ' ')
    // Маркеры списков `- `, `* `, `• ` в начале строки
    .replace(/^\s*[-*•]\s+/gm, '')
    // Нумерованные списки — сохраняем номер, убираем только точку-разделитель
    // вида «1. текст» → «1. текст» (не трогаем, это валидный текст счёта)
    // Код-блоки и инлайн-код
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/`([^`\n]+)`/g, '$1')
    // Горизонтальные линии
    .replace(/^\s*[-*_]{3,}\s*$/gm, '');

  // Схлопываем тройные пустые строки, появившиеся после чистки.
  out = out.replace(/\n{3,}/g, '\n\n').trim();
  return out;
}


/**
 * Обработать одно вложение-счёт.
 * @param {object} db
 * @param {{email:object, attachment:object, text:string, userId?:number, dryRun?:boolean}} opts
 */
async function intakeOne(db, { email, attachment, text, userId = null, dryRun = false, invoicesInEmail = 1, enforceSenderPolicy = false }) {
  const { emailId, attachmentId } = ids(email, attachment);
  // ═══════════════════════════════════════════════════════════════════════
  // D-398 (инцидент 08.11.2026): OCR возвращает текст в MARKDOWN.
  // ═══════════════════════════════════════════════════════════════════════
  // Счёт ИП Гомзяковой (письмо #5352, скан без текстового слоя) модель
  // прочитала верно — 1129 символов, номер 115559, дата 05.11.2026, суммы,
  // БИК, р/с. Но ответ пришёл размеченным:
  //
  //     **Тип документа:** Счёт
  //     **Банк:** АО "Альфа-Банк" г. Москва
  //     **Расчётный счёт:** 40702810502260000343
  //
  // Классификатор ищет `БИК[\s:№]*\d{9}` и `Р/с …\d{20}` — двоеточие после
  // `**БИК**` рвёт шаблон (`**БИК:** 044525593`). Признак «это счёт» терялся:
  // `kind=other, reason=no_bank` → файл отклонялся как НЕ счёт, строка в
  // реестр не попадала. Проверено на том же тексте:
  //     raw (markdown) → other / invoice=false (no_bank)
  //     clean          → invoice / invoice=true (bank+word)
  //
  // Снимаем разметку ОДИН раз здесь, до классификатора, парсера и ИИ — чтобы
  // все три видели одинаковый текст. Это не «костыль под один счёт»: 11 из
  // записей intake за месяц приходят размеченными, и любая из них ломалась бы
  // так же.
  // ═══════════════════════════════════════════════════════════════════════
  const normalizedText = stripMarkdown(text);
  const originalLength = String(text || '').length;
  if (normalizedText !== String(text || '')) {
    console.log(`[intake] письмо ${emailId}: снята markdown-разметка ` +
      `(${originalLength} → ${normalizedText.length} символов)`);
  }
  text = normalizedText;

  // ДЕФЕКТ (заказчик 19.10.2026): строка реестра создавалась БЕЗ ссылки на скан —
  // «счёт не приложен», хотя файл в письме есть. Достаём путь вложения сразу,
  // чтобы записать его в doc_registry.original_path_url.
  let attachFilePath = null;
  let attachFileName = null;
  if (attachmentId) {
    try {
      const at = await db.query(`SELECT filename, original_filename, file_path FROM email_attachments WHERE id=$1`, [attachmentId]);
      if (at.rows[0] && at.rows[0].file_path) {
        attachFilePath = String(at.rows[0].file_path);
        attachFileName = at.rows[0].original_filename || at.rows[0].filename || null;
      }
    } catch (_) { /* не критично */ }
  }
  // D-343 (заказчик 22.10.2026): «все счета видно, позиции, реквизиты — проверить».
  //
  // ДЕФЕКТ НА ПРОДЕ. Заявка #27 «Комус» (34 313,65 ₽) была создана из письма-
  // ОТВЕТА #4999 («Re: АГПЗ: Счет на оплату ООО "Комус"»), у которого НЕТ
  // вложений — сам счёт лежал в ПЕРВОМ письме треда (#4992). Документ в реестре
  // получился без файла и без позиций: директору нечего открыть, бухгалтерии
  // нечего платить по документу.
  //
  // Теперь: если у письма нет вложения, ищем счёт-вложение в РОДСТВЕННЫХ
  // письмах того же треда (и по in_reply_to) и подтягиваем его как источник.
  // Ищем только PDF/картинки и только если файл реально существует.
  if (!attachFilePath && emailId) {
    try {
      const rel = await db.query(
        `SELECT a.id, a.filename, a.original_filename, a.file_path, a.mime_type, e.id AS src_email
           FROM emails e
           JOIN email_attachments a ON a.email_id = e.id
          WHERE e.id <> $1
            AND (
              ($2::text IS NOT NULL AND e.thread_id = $2)
              OR ($3::text IS NOT NULL AND e.message_id = $3)
            )
          ORDER BY e.email_date DESC
          LIMIT 10`,
        [emailId,
          (email && email.thread_id) || null,
          (email && email.in_reply_to ? String(email.in_reply_to).replace(/[<>]/g, '') : null)]
      ).catch(() => ({ rows: [] }));
      const hit = (rel.rows || []).find((r) => /pdf|image\//i.test(String(r.mime_type || '')) && r.file_path);
      if (hit) {
        attachFilePath = String(hit.file_path);
        attachFileName = hit.original_filename || hit.filename || null;
        console.log(`[intake] файл счёта взят из родственного письма #${hit.src_email} (своё письмо #${emailId} без вложений): ${attachFileName}`);
      }
    } catch (e) {
      console.warn('[intake] поиск вложения в треде: ' + (e && e.message));
    }
  }
  // Замечание заказчика 17.10: в папке были НЕ только счета (сертификаты,
  // заявки, счёта-договоры). Сначала определяем ТИП — платёжные документы
  // идут в заявку и реестр, остальное НЕ попадает в очередь оплаты.
  // D-319: передаём наш ИНН — по нему узнаём собственные исходящие письма
  // (в них цитируется чужой счёт, из-за чего они становились «счётом»).
  let ownInnStr = '';
  try {
    const dc = require('./doc-classifier');
    ownInnStr = await dc.ownInn(db);
  } catch (_) { /* без него — только мягкая проверка по «Исх. №» */ }
  // Тип документа: текст И имя файла. Имя нужно для ЭДО-актов, у которых
  // в тексте нет слова «акт» (см. filename_act в doc-classifier).
  const cls = classifyDocument(text || '', { ownInn: ownInnStr, fileName: attachFileName || null });

  // 18.12.2026: почтовый intake СЧЕТОВ — только для директоров.
  // Правило заказчика: счёт, присланный на почту CRM не-директором,
  // не обрабатывается; отправителю один раз уходит автоответ «врата Асгарда
  // для счетов через почту закрыты — отправьте через СРМ "Мои заявки"».
  // Закрывающие (УПД/акт/чек), договоры, заявки и прочее — НЕ счёт и
  // обрабатываются как раньше (проверка только для cls.is_invoice).
  if (enforceSenderPolicy && cls.is_invoice) {
    try {
      const policy = require('./email-invoice-policy');
      const senderInfo = await policy.resolveSenderInfo(db, email);
      if (!senderInfo.isDirector) {
        const blocked = await policy.blockInvoiceEmailForNonDirector(db, {
          email, emailId, attachmentId, senderInfo,
        });
        console.log(`[intake] счёт от не-директора ${senderInfo.address || '?'} ` +
          `(роль: ${blocked.role}) — отклонён, автоответ: ${blocked.notified ? 'отправлен' : 'не отправлен'}`);
        return { status: 'blocked_not_director', kind: cls.kind, reason: 'director_only', parsed: { _blocked: 'invoice_email_closed' } };
      }
    } catch (e) {
      console.warn('[intake] проверка роли отправителя: ' + (e && e.message));
    }
  }
  // V412 (заказчик 18.10.2026): «нужен не костыль с регулярками, а система, которая
  // ПОНИМАЕТ, что к чему относится». Основной путь — ИИ-извлечение по строгому
  // JSON-контракту; регулярки (`extractInvoice`) остаются ФОЛБЭКОМ (когда ИИ недоступен
  // или не дал поля) и перекрёстной проверкой расхождений.
  let parsed = extractInvoice(text || '', { ownInn: ownInnStr });
  let aiUsed = false;
  try {
    const aiEx = require('./invoice-ai-extract');
    const ai = await aiEx.extractByAI(text || '', { db });
    if (ai && ai.ok && ai.data) {
      const merged = aiEx.mergeWithRegex(ai.data, parsed);
      parsed = merged.parsed;
      parsed._ai_warnings = (ai.warnings || []).concat(merged.conflicts || []);
      parsed._ai_confidence = ai.confidence;
      aiUsed = true;
    }
  } catch (e) {
    // ИИ недоступен — тихо едем на регулярках (не ломаем приём счёта).
    try { console.warn('[intake] AI-extract: ' + (e && e.message)); } catch (_) {}
  }
  parsed._ai_used = aiUsed;
  parsed._kind = cls.kind;
  parsed._is_invoice = cls.is_invoice;
  // V412: уверенность с учётом ИИ — если модель дала ключевые поля, не считаем
  // строку «не распознанной» из-за того, что регулярки не нашли банк.
  if (aiUsed && parsed._ai_confidence != null) {
    parsed.confidence = Math.max(parsed.confidence || 0, parsed._ai_confidence);
  }
  // V407 (тест заказчика 18.10.2026): инициатор — ТОТ, КТО ПРИСЛАЛ письмо,
  // а не жёстко админ (`userId || 1`). Иначе ответственным за доки становился
  // ADMIN, хотя письмо послал РП. Резолвим по from_email → users.email, затем по
  // личной почте сотрудника (employees.email) — счета шлют и с неё.
  const senderUserId = userId || await resolveSenderUserId(db, email);
  // Заказчик 19.10.2026: если почта отправителя не привязана — ответственным ставим
  // ОФИС-МЕНЕДЖЕРА (Тумаева), она переназначит. Помечаем это, чтобы было видно.
  if (!senderUserId) {
    try {
      const fromRaw = String((email && (email.from_email || email.from)) || '').toLowerCase();
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['initiator_unresolved:' + fromRaw.slice(0, 80)]);
      console.warn(`[intake] инициатор не найден по почте «${fromRaw}» — назначен офис-менеджер (переназначит)`);
    } catch (_) { /* не критично */ }
  }
  // V404: срок из тела письма инициатора («оплати завтра / срочно / через 2 месяца»).
  // Текст письма и текст вложения могут отличаться — берём тело письма отдельно.
  const emailBody = email && (email.body_text || email.body) || '';
  // V408 (живой тест 18.10.2026): у письма от РП было ПУСТОЕ тело, а объект указан
  // В ТЕМЕ — «Fwd: МЛСП, Замена факельного оголовка: счет от WILDBERRIES».
  // Тема — тоже часть письма инициатора: берём её в разбор (объект, срок, просьба).
  const emailSubject = (email && email.subject) || '';
  const intent = parsePaymentIntent(String(emailBody || emailSubject || text || ''));
  parsed._intent = intent;
  // V411: срок ДОСТАВКИ из тела письма («доставка в краснодар будет 16.10») —
  // это отдельное поле реестра `delivery_due_at`, не срок оплаты.
  const delivery = parseDeliveryHint(String(emailBody || text || ''));
  parsed._delivery = delivery;
  // Объект из темы, если в счёте его нет (типично для Wildberries/Ozon-счетов).
  if (!parsed.work_hint && emailSubject) {
    const hint = extractWorkHintFromSubject(emailSubject);
    if (hint) parsed.work_hint = hint;
  }
  // Дата из темы/тела письма, если PDF/ИИ её не дали (Ситилинк 05.11.2026:
  // «Офис: Счет ООО Ситилинк от 05.11.2026» — номер есть, даты в реестре нет).
  if (!parsed.invoice_date) {
    const fromSubject = extractInvoiceDateFromHint(emailSubject)
      || extractInvoiceDateFromHint(String(emailBody || '').slice(0, 500));
    if (fromSubject) {
      parsed.invoice_date = fromSubject;
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['invoice_date_from_subject']);
    }
  }
  const confMin = await confidenceMin(db);

  // ═══════════════════════════════════════════════════════════════════════
  // D-348 (заказчик 23.10.2026): «все письма исх по этому счёту, которые пишет
  // Путков или кто-то ещё для обоснования зачем этот счёт, должны идти
  // ВЛОЖЕНИЯМИ к этой строке, а не создавать новую строку».
  //
  // Проверяем ДО ветки «не счёт»: письмо может быть обычным сопроводительным
  // (kind='letter'), но его файлы — обоснование к уже существующему счёту.
  //
  // Ищем строку реестра по номеру счёта (или сумме+контрагенту). Если нашли —
  // прикрепляем файлы письма к ней и НИЧЕГО не создаём.
  // ═══════════════════════════════════════════════════════════════════════
  let attachResult = null;
  let targetDoc = null;
  try {
    const docAtt = require('./doc-attachments');
    targetDoc = await docAtt.findTargetDoc(db, {
      invoice_number: parsed.invoice_number,
      amount_gross: parsed.amount_gross,
      counterparty_inn: parsed.inn,
      counterparty_name: parsed.counterparty_name,
      // D-348: Re:/тред — когда OCR не вытащил номер, но письмо в цепочке счёта.
      email_id: emailId || null,
      in_reply_to: email && email.in_reply_to || null,
      thread_id: email && email.thread_id || null,
    });

    // Собираем файлы ЭТОГО письма (все, не только PDF-счёт): договор, ТЗ,
    // согласование, скан — всё это обоснование.
    if (targetDoc && emailId) {
      const files = (await db.query(
        `SELECT id, filename, original_filename, file_path, mime_type, size
           FROM email_attachments WHERE email_id=$1 ORDER BY id`, [emailId])).rows;
      if (files.length) {
        // D-388 (заказчик 28.10.2026: «и почему 2 счета в одной строчке????»).
        // В ОДНОМ письме бывает НЕСКОЛЬКО счетов, и раньше все файлы письма
        // крепились к каждой строке: у счёта КР-4724 лежали счёт и УПД от
        // КР-4536. Теперь файл идёт только к «своему» счёту по номеру в имени;
        // файлы без номера (договор, ТЗ) — только если счёт в письме один,
        // иначе один и тот же ПФ размножился бы по всем строкам.
        const invoiceCount = Math.max(1, Number(invoicesInEmail) || 1);
        const perFile = files
          .map((f) => {
            const nm = String(f.original_filename || f.filename || '');
            const rel = docAtt.fileMatchesInvoice(nm, parsed.invoice_number);
            return { ...f, __rel: rel, __name: nm };
          })
          .filter((f) => {
            if (f.__rel === 'match') return true;
            if (f.__rel === 'unknown') return invoiceCount === 1;
            // 'other' — в имени чужой номер счёта: к этой строке не относится.
            console.log(`[intake] письмо ${emailId}: файл «${f.__name}» относится к другому счёту — пропуск для ${parsed.invoice_number || '?'}`);
            return false;
          });

        // D-357 (23.10.2026): kind определяем ПО ФАЙЛУ, а не по типу письма.
        // Раньше всё письмо получало один kind: если классификатор считал письмо
        // счётом, наши Исх. письма помечались 'scan' — то есть «это скан счёта»,
        // хотя это обоснование. Теперь: файл с «счёт/invoice» в имени и с
        // extracted-текстом счёта = scan, остальное (Исх., договор, ТЗ) =
        // justification. Так карточка честно показывает, что где.
        const withKind = perFile.map((f) => {
          const nm = String(f.__name || '').toLowerCase();
          // «Исх. №… — счёт № УТ-2372.pdf» содержит «счёт», но это НАШЕ
          // сопроводительное письмо. Приоритет: «исх.» → обоснование.
          const isOutgoing = /(^|\s)исх\.?\s*№|исходящ/.test(nm);
          const looksInvoiceFile = !isOutgoing
            && /(сч[её]т|invoice|createpayment)/.test(nm)
            && /pdf|image\//i.test(String(f.mime_type || ''));
          return { ...f, __kind: looksInvoiceFile ? 'scan' : 'justification' };
        });
        // Прикрепляем группами, чтобы у каждого файла был свой kind.
        for (const kind of ['scan', 'justification']) {
          const group = withKind.filter((f) => f.__kind === kind);
          if (!group.length) continue;
          const r = await docAtt.attachFilesToDoc(db, targetDoc.id, emailId, group, { kind, log: console });
          if (!attachResult) attachResult = r;
          else { attachResult.added += r.added; attachResult.total = r.total; }
        }
      }
    }
  } catch (e) {
    console.warn('[intake] прикрепление обоснования: ' + (e && e.message));
  }

  // Если файлы прикрепились к существующему счёту, а само письмо — НЕ счёт
  // (сопроводительное/обоснование), то новую строку не создаём вовсе.
  if (targetDoc && attachResult && attachResult.added > 0 && !cls.is_invoice) {
    console.log(`[intake] письмо ${emailId}: обоснование к счёту #${targetDoc.id} ` +
      `(${attachResult.added} файл(ов)) — новая строка НЕ создаётся`);
    if (emailId && attachmentId) {
      // Статус 'attached' недопустим в chk_intake_status (только parsed /
      // needs_manual / linked / rejected / failed) — INSERT падал молча.
      // Файл реально прикреплён к строке, значит статус 'linked'.
      await db.query(
        `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, doc_id, error)
         VALUES ($1,$2,'linked',$3::jsonb,$4,'justification_for:' || $4)
         ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
         DO NOTHING`, [emailId, attachmentId, JSON.stringify(parsed), targetDoc.id]).catch((e) => {
        console.warn('[intake] отметка attached: ' + (e && e.message));
      });
    }
    return {
      status: 'attached', doc_id: targetDoc.id, payment_invoice_id: targetDoc.payment_invoice_id || null,
      attached: attachResult.added, kind: cls.kind, parsed
    };
  }

  // ── D-402 (08.11.2026): ДОГОВОР идёт в РЕЕСТР ДОГОВОРОВ, а не в «не счёт».
  // ═══════════════════════════════════════════════════════════════════════
  // Раньше любое вложение с `kind='contract'` отклонялось: файл оставался в
  // почте, в `contracts` не появлялся, скан терялся. На проде за месяц так
  // пропали 9 договоров из 12 (проверено: `rejected (not_invoice:contract)`).
  //
  // Теперь договор создаёт (или дополняет) запись в реестре договоров —
  // со сканом, контрагентом и номером. Заявку на оплату при этом НЕ создаём:
  // договор — не платёжный документ.
  if (!cls.is_invoice && (cls.kind === 'contract' || cls.kind === 'addendum')) {
    try {
      const { ensureContractFromDocument } = require('./contract-from-document');
      // Скан без OCR: имя/ИНН из текста пустые. Для создания записи берём
      // отправителя письма (контрагент шлёт договор сам) — иначе no_counterparty
      // и скан снова теряется. Внутренние @asgard* не подставляем: это форвард.
      const fromMail = String((email && (email.from_email || email.from)) || '').trim();
      const fromName = String((email && email.from_name) || '').trim();
      const externalSender = fromMail && !/@asgard/i.test(fromMail);
      const res = await ensureContractFromDocument(db, {
        text: text || '',
        filePath: attachFilePath || null,
        fileName: attachFileName || null,
        counterpartyInn: parsed.inn || null,
        counterpartyName: parsed.counterparty_name
          || (externalSender ? (fromName || fromMail) : null) || null,
        ownInn: ownInnStr,
        userId: senderUserId || null,
        emailId,
        attachmentId,
        log: console,
        dryRun,
      });
      if (emailId && attachmentId && !dryRun) {
        // СТАТУС ДОЛЖЕН БЫТЬ ИЗ chk_intake_status.
        //
        // ДЕФЕКТ (найден 23.11.2026 на счёте М-0008, письмо 5673): здесь стоял
        // статус 'contract', которого нет в constraint. INSERT падал.
        //
        // 23.11.2026 (повтор): 'rejected' для УСПЕШНО созданного договора
        // выглядел как «договор потерян». Пишем 'linked', если договор
        // создан/прикреплён/уже есть; 'rejected' — только при skip/fail.
        const ok = ['created', 'attached', 'exists'].includes(res.action);
        const st = ok ? 'linked' : 'rejected';
        const err = `contract_${res.action}:${res.reason}`
          + (res.contract && res.contract.id ? `#${res.contract.id}` : '');
        await db.query(
          `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error, doc_id)
           VALUES ($1,$2,$3,$4::jsonb,$5,NULL)
           ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
           DO UPDATE SET status=EXCLUDED.status, error=EXCLUDED.error, parse_raw=EXCLUDED.parse_raw,
                         updated_at=NOW()`,
          [emailId, attachmentId, st, JSON.stringify(parsed), err]);
      }
      return {
        status: 'contract', contract_action: res.action,
        contract_id: res.contract && res.contract.id || null,
        reason: res.reason, parsed,
      };
    } catch (e) {
      console.warn('[intake] договор из письма: ' + (e && e.message));
      // Не глотаем молча в общий not_invoice:contract — фиксируем сбой.
      if (emailId && attachmentId && !dryRun) {
        await db.query(
          `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
           VALUES ($1,$2,'failed',$3::jsonb,$4)
           ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
           DO UPDATE SET status='failed', error=EXCLUDED.error, updated_at=NOW()`,
          [emailId, attachmentId, JSON.stringify(parsed),
            'contract_exception:' + String(e && e.message || e).slice(0, 180)]
        ).catch(() => {});
      }
      return {
        status: 'contract_failed', reason: String(e && e.message || e).slice(0, 180), parsed,
      };
    }
  }

  // ── V498: ЗАЯВКА (перевозка / вывоз мусора / утилизация / услуга) ──────
  //
  // Заказчик 16.11.2026 (Виктор Баринов): «в реестр счетов нужно добавить
  // согласование и добавление заявок — есть перевозка, по ней создаётся
  // заявка, где прописан маршрут, кто заказал и кто исполнитель. Или заявка
  // на услугу, вывоз мусора. Документ, где прописаны мы как заказчики и кто-то
  // как исполнитель».
  //
  // Смысл: договорные отношения УЖЕ есть, счёта пока НЕТ — он будет выставлен
  // после услуги в срок из заявки. Поэтому строка в реестре нужна, но она
  // НЕ счёт: без НДС, без закрывающих, без ОБС, без доставки.
  //
  // Заявку не путать с `procurement_requests` (закупка) и `payment_invoices`
  // (заявка на оплату) — это третий, отдельный вид документа.
  if (!cls.is_invoice && cls.kind === 'request') {
    if (dryRun) return { status: 'request', kind: 'request', parsed, dry_run: true };
    try {
      const req = require('./request-intake');
      const res = await req.createRequestFromEmail(db, {
        email, attachment, text, parsed,
        emailId, attachmentId,
        filePath: attachFilePath || null,
        fileName: attachFileName || null,
        userId: senderUserId || null,
        log: console,
        dryRun,
      });
      return { status: 'request', request_doc_id: res.docId, parsed, reason: res.reason };
    } catch (e) {
      console.warn('[intake] заявка из письма: ' + (e && e.message));
      // 08.12.2026: раньше падали в ветку «не счёт» → rejected, хотя заявка
      // могла частично создаться. Возвращаем ошибку явно, без ложного rejected.
      return {
        status: 'error',
        kind: 'request',
        reason: 'request_create_failed',
        error: (e && e.message) || String(e),
        parsed,
      };
    }
  }

  // ── V498: ЗАКРЫВАЮЩИЕ (УПД / СФ / акт / чек) — в карточку счёта ────────
  //
  // Заказчик 16.11.2026: «если на почту приходят УПД или СФ или акт или чек
  // по какому-то счёту — добавить в карточку и отметить, что скан получен.
  // Если не получилось связать — строку НЕ создавать».
  //
  // Проверяем ДО общей ветки «не счёт»: иначе документ уходил в rejected и
  // счёт оставался в «ждём закрывающие», хотя УПД лежит в почте.
  if (!cls.is_invoice) {
    try {
      const closing = require('./closing-intake');
      if (closing.isClosingKind(cls, text, attachFileName)) {
        const res = await closing.attachClosingDoc(db, {
          cls, parsed, text,
          emailId, attachmentId,
          filePath: attachFilePath, fileName: attachFileName,
          email, log: console, dryRun,
        });
        if (res.status !== 'closing_unlinked') {
          // V500: закрывающий документ пришёл — значит, ответ на запрос закрывающих
          // исполнен. Запрос закрываем, баннер снимаем. Без этого счёт остался бы
          // «с ответом без документов» навсегда.
          try {
            const replies = require('./closing-replies');
            const req = await replies.findRequestForEmail(db, email || {});
            if (req) {
              await replies.recordReply(db, {
                request: req,
                email: email || {},
                summary: { kind: 'docs', summary: 'Закрывающие документы получены', source: 'rule' },
                hasClosingDocs: true,
                docId: res.doc_id || null,
                emailId: emailId || null,
                fromEmail: email && email.from_email || null,
              });
            }
          } catch (e) {
            console.warn('[intake] запрос закрывающих не закрыт: ' + (e && e.message));
          }
          return res;
        }
        // Не связалось — падаем в общую ветку, она запишет rejected.
      }
    } catch (e) {
      console.warn('[intake] закрывающий документ: ' + (e && e.message));
    }
  }

  // Не счёт (сертификат/акт/УПД/накладная) — не создаём заявку.
  if (!cls.is_invoice && cls.kind !== 'unknown') {
    // V503 (19.11.2026): «любое письмо на оф бланке в наш адрес должно лечь в
    // корреспонденцию и связаться со строкой реестра / тендером / работой».
    //
    // Проверяем ДО отсева: письмо на бланке — не счёт, но это документ
    // переписки, и он должен быть в журнале с номером, адресатом и файлом.
    // Без этого Вика не видит, что контрагент нам официально ответил.
    if (!anyOwnInn(text) && looksLikeLetterheadIn(text)) {
      try {
        const bridge = require('./correspondence-bridge');
        const res = await bridge.saveLetterhead(db, {
          email, text, direction: 'in', emailId,
          fileName: attachFileName || null,
          userId,
        });
        if (res.ok) {
          console.log(`[intake] входящее на бланке: письмо ${res.number} → переписка #${res.correspondence_id}`
            + (res.link ? ` | связь: ${res.link.label}` : ' | без связи'));
          if (!dryRun && emailId && attachmentId) {
            // 'stored' недопустим в chk_intake_status — письмо записано в
            // переписку, значит статус 'linked'.
            await db.query(
              `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
               VALUES ($1,$2,'linked',$3::jsonb,$4)
               ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
               DO NOTHING`,
              [emailId, attachmentId, JSON.stringify(parsed),
                `correspondence:${res.correspondence_id}`]).catch((e) => {
              console.warn('[intake] отметка correspondence: ' + (e && e.message));
            });
          }
          return {
            status: 'correspondence', kind: 'letter', parsed,
            correspondence_id: res.correspondence_id,
            link: res.link,
          };
        }
      } catch (e) {
        console.warn('[intake] входящее на бланке не записано: ' + (e && e.message));
      }
    }
    if (dryRun) return { status: 'skipped', kind: cls.kind, parsed, dry_run: true };
    // Пишем в журнал как «не счёт» (для отладки), без заявки и реестра.
    if (emailId && attachmentId) {
      await db.query(
        `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
         VALUES ($1,$2,'rejected',$3::jsonb,$4)
         ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
         DO NOTHING`, [emailId, attachmentId, JSON.stringify(parsed), 'not_invoice:' + cls.kind]);
    }
    return { status: 'not_invoice', kind: cls.kind, matched_rule: cls.reason, parsed };
  }

  // Слой 1: уже обрабатывали эту пару письмо+вложение?
  if (emailId && attachmentId) {
    const seen = await db.query(
      `SELECT id, doc_id, payment_invoice_id FROM doc_email_intake WHERE email_id=$1 AND attachment_id=$2`,
      [emailId, attachmentId]);
    if (seen.rows[0]) {
      return { status: 'already', intake_id: seen.rows[0].id, doc_id: seen.rows[0].doc_id, payment_invoice_id: seen.rows[0].payment_invoice_id, parsed };
    }
  }

  // Замечание заказчика 17.10.2026: «все счета должны обрабатываться».
  // Прежний критерий (общая уверенность >= 0.7) блокировал заявку, если в счёте
  // не было банковских реквизитов (БИК/р-с) — хотя это НЕ повод не платить:
  // реквизиты бухгалтерия дозаполнит. Заявку создаём, когда есть то, без чего
  // платить нельзя: СУММА и контрагент (имя или ИНН). Остальное — на вычитку.
  const hasCore = parsed.amount_gross != null && !!(parsed.counterparty_name || parsed.inn);
  const lowConfidence = !hasCore;
  const needsReview = hasCore && parsed.confidence < confMin;
  if (dryRun) return { status: lowConfidence ? 'needs_manual' : 'ok', parsed, needs_review: needsReview, dry_run: true };

  // D-345 (заказчик 22.10.2026): «Письмо-ответ без вложений не должно создавать
  // заявку по цитате. Если в треде есть письмо с настоящим PDF — брать его.
  // Если нет — только строка "требует ручной проверки", БЕЗ заявки на оплату».
  //
  // ПРИЧИНА. Заявка #27 «Комус» родилась из ОТВЕТА Сторожева без вложений: в теле
  // была процитирована переписка со словами «Счет на оплату», классификатор
  // принял цитату за счёт, регулярки вытащили из неё номер и сумму. Документ
  // получился без файла и без позиций.
  //
  // Правило: если СВОЕГО вложения-счёта нет, а текст — в основном цитата,
  // заявку на оплату НЕ создаём. Строку реестра создаём, но помечаем
  // `quote_only_reply` — инициатор увидит и разберётся (либо подтянет файл из
  // треда, либо заведёт вручную).
  let quoteOnlyReply = false;
  if (!attachmentId) {
    try {
      const { detectQuotedReply } = require('./quoted-reply');
      const qr = detectQuotedReply(text || '');
      if (qr.quoted) {
        quoteOnlyReply = true;
        parsed._ai_warnings = (parsed._ai_warnings || []).concat(['quote_only_reply:' + (qr.reason || 'quoted')]);
      console.warn(`[intake] письмо ${emailId}: текст — цитата (${qr.reason}), ` +
        `заявку на оплату НЕ создаю, только строку на ручную проверку`);
      }
    } catch (e) {
      console.warn('[intake] detectQuotedReply: ' + (e && e.message));
    }
  }

  // D-349 (23.10.2026): НАШЕ ИСХОДЯЩЕЕ ПИСЬМО НЕ МОЖЕТ БЫТЬ СЧЁТОМ НА ОПЛАТУ.
  //
  // ИНЦИДЕНТ: письмо #5016 от Путкова с вложениями «Исх. №261023-07 … счёт
  // УТ-2372» создало документы #1603–1606 и заявки #37–40 на 72 063 ₽ в очередь
  // директора. Контрагент — «ООО Асгард-Сервис» (мы), продавец — наш ИНН.
  // Классификатор такой текст распознаёт верно (`own_outgoing_letter`), но
  // документы создались в обход: ИИ-ветка отдала `is_invoice=true`, и проверка
  // классификатора не сработала.
  //
  // Правило (fail-closed): если в тексте есть наш ИНН — это НЕ входящий счёт
  // поставщика, независимо от того, что решила модель. Счёт нам выставляет
  // поставщик, а не мы себе.
  //
  // ДЕФЕКТ (18.11.2026, счёт ЛЕ МОНЛИД №2035 от 18.11): проверка шла по
  // СКЛЕЙКЕ всех цифр документа — `text.replace(/\D/g,'')`. В счёте ЛЕ МОНЛИД
  // ИНН поставщика 5029069967, а дальше идут банковские счета; хвост одного
  // числа и начало другого случайно сложились в «7736244785», и входящий счёт
  // был отброшен как «наш собственный документ». Письмо не попало в реестр.
  //
  // Теперь наш ИНН ищется КАК ОТДЕЛЬНОЕ ЧИСЛО (границы — не цифры), а не
  // подстрока в потоке цифр. Это же правило действует и для ИНН контрагента.
  const hasOwnInn = (() => {
    const own = String(ownInnStr || '').replace(/\D/g, '');
    if (!own) return false;
    // Наш ИНН = ОТДЕЛЬНОЕ число из 10/12 цифр. Ищем по границе «не цифра»
    // с обеих сторон, а внутри допускаем пробелы/дефисы как разделители
    // разрядов («7736 244 785»).
    //
    // Почему не `replace(/\D/g,'')`: эта склейка собирала «7736244785» из
    // хвоста одного банковского счёта и начала другого — и входящий счёт
    // ЛЕ МОНЛИД отбрасывался как «наш документ».
    const withGaps = own.split('').join('[\\s\\u00a0-]?');
    const re = new RegExp(`(?<!\\d)${withGaps}(?!\\d)`);
    return re.test(String(text || ''));
  })();
  let ownCompanyLetter = false;
  if (hasOwnInn) {
    // Наш ИНН встречается почти в каждом счёте (мы — «Покупатель»), поэтому
    // одного ИНН мало. Признак СВОЕГО документа: исходящий номер «Исх. №»
    // ИЛИ мы в роли продавца/поставщика.
    //
    // ДЕФЕКТ (18.11.2026, счёт ЛЕ МОНЛИД №2035): ИИ положил НАШ ИНН в
    // `supplier_inn` — он прочитал блок «Покупатель» и решил, что это
    // поставщик. Из-за этого входящий счёт считался нашим документом и
    // не попадал в реестр.
    //
    // Ключевое отличие, которое нельзя терять: если ИИ говорит, что продавец —
    // мы, но при этом НАЗВАНИЕ продавца не наше (ЛЕ МОНЛИД ≠ Асгард-Сервис),
    // то ИНН взят из чужого блока. Своим документом это не делает.
    // Проверяем имя, а не только ИНН.
    const outgoingNo = /^\s*Исх\.?\s*№/im.test(String(text || ''));
    const sellerInnIsOwn = String(parsed.seller_inn || '') === String(ownInnStr);
    const sellerNameOwn = (() => {
      const n = String(parsed.seller_name || parsed.counterparty_name || '').toLowerCase();
      if (!n) return false;
      return /асгард[\s-]*сервис|asgard[\s-]*service/.test(n);
    })();
    // «Мы продавец» — только если ИНН наш И имя наше (либо модель прямо
    // сказала `_we_are_seller`). Иначе это чужой счёт с нашим ИНН в блоке
    // покупателя — обычная ситуация для любого входящего документа.
    const weAreSeller = (sellerInnIsOwn && sellerNameOwn)
      || String(parsed._we_are_seller || '') === 'true';

    // Наш ИНН в поле продавца при чужом имени — это ошибка разбора.
    // Снимаем его, чтобы дальше работал реальный контрагент.
    if (sellerInnIsOwn && !sellerNameOwn) {
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['seller_inn_is_buyer_inn']);
      parsed.seller_inn = null;
    }

    // D-398 (08.11.2026): OCR иногда ПУТАЕТ продавца и покупателя в сканах.
    // Счёт ИП Гомзяковой (вода в офис, 500 ₽) модель прочитала так, что наш
    // ИНН оказался «Поставщиком», а сама Гомзякова — «Покупателем». Из-за
    // этого счёт считался НАШИМ исходящим документом и отбрасывался —
    // в реестр не попадал.
    //
    // Признак путаницы: документ называется «Счёт на оплату» с фразой
    // «Просим оплатить»/«Оплата данного счёта означает…», но продавцом
    // указаны МЫ. По смыслу платят НАМ только в исходящем счёте, который мы
    // выставляем клиенту, — и тогда в тексте стоит наш исходящий номер.
    // Если исходящего номера нет, а есть просьба оплатить — роли перепутаны.
    let rolesConfused = false;
    if (weAreSeller && !outgoingNo) {
      const asksToPay = /(просим\s+оплатить|оплата\s+данного\s+сч[её]та|оплатить\s+сч[её]т)/i.test(String(text || ''));
      const invoiceLike = /(сч[её]т\s+на\s+оплату|сч[её]т\s*(?:№|N|No)\.?\s*[\w\-/]+)/i.test(String(text || ''));
      if (asksToPay && invoiceLike) {
        rolesConfused = true;
        console.warn(`[intake] письмо ${emailId}: OCR перепутал роли — мы указаны поставщиком, ` +
          `но документ просит оплатить; трактую как ВХОДЯЩИЙ счёт`);
        parsed._ai_warnings = (parsed._ai_warnings || []).concat(['roles_confused_by_ocr']);
        // Считаем, что продавец — тот, кого модель назвала покупателем.
        const altSeller = parsed.payee_name && parsed.payee_name !== parsed.seller_name
          ? parsed.payee_name : (parsed.counterparty_name || null);
        if (altSeller) parsed.seller_name = altSeller;
        // Наш ИНН как «продавец» отбрасываем: лицо контрагента — другая сторона.
        if (String(parsed.seller_inn || '') === String(ownInnStr)) parsed.seller_inn = null;
        if (String(parsed.payee_inn || '') === String(ownInnStr)) parsed.payee_inn = null;
        parsed.inn_is_own = false;
      }
    }

    if ((outgoingNo || weAreSeller) && !rolesConfused) {
      ownCompanyLetter = true;
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['own_company_document']);
      console.warn(`[intake] письмо ${emailId}: НАШ документ (Исх.№=${outgoingNo}, мы продавец=${weAreSeller}) ` +
        `— счёт на оплату не создаю, прикреплю как обоснование к найденному счёту`);
    }
  }

  // Слой 2: есть ли уже такая строка в реестре?
  // D-338 (заказчик 22.10.2026): ПОЧЕМУ БЫЛО СЛОМАНО. Дедуп был завязан на
  // `parsed.inn` как на VETO: если ИИ извлёк наш собственный ИНН (7736244785 —
  // «Покупатель» в счёте), вето не совпадало с ИНН реального контрагента, строка
  // «не находилась» и создавался дубль. Именно так родились #1597 (дубль #1523)
  // и ранее #1587 (дубль #4960).
  //
  // Теперь ключ и правила — в ОДНОМ месте (`doc-dedup.js`), общем для всех путей
  // создания документа: наш ИНН и наше имя отбрасываются как реквизит покупателя,
  // работает тройной ключ «номер + сумма + дата», а «разные ИНН» и «разные даты
  // при одном номере» запрещают склейку.
  let docId = null;
  const dedup = require('./doc-dedup');
  try {
    const dup = await dedup.findDuplicate(db, {
      invoice_number: parsed.invoice_number,
      amount_gross: parsed.amount_gross,
      invoice_date: parsed.invoice_date,
      counterparty_inn: parsed.inn,
      counterparty_name: parsed.counterparty_name,
      ownInn: ownInnStr
    });
    if (dup) docId = dup.id;
  } catch (e) {
    console.warn('[intake] дедуп не сработал: ' + (e && e.message));
  }

  // D-348 gap: классификатор сказал «счёт», findTargetDoc уже нашёл карточку
  // (для attach), а строгий findDuplicate промахнулся (дата/ИНН).
  //
  // ДЕФЕКТ 23.11.2026: стояло `sameNum || sameAmt` — по ОДНОЙ сумме письмо
  // Попихина №119 на 36 400 ₽ приклеилось к старому счёту #500 (№76, та же
  // сумма), а заявка на оплату #421 ушла на чужую строку. То же с Манго 5000 ₽.
  // Правило жёстче: reuse только если номер+сумма, либо сумма+ИНН+дата.
  if (!docId && targetDoc && targetDoc.id) {
    const docAtt = require('./doc-attachments');
    const sameNum = !!(parsed.invoice_number
      && docAtt.normInvoiceNo(parsed.invoice_number)
      && docAtt.normInvoiceNo(parsed.invoice_number) === docAtt.normInvoiceNo(targetDoc.invoice_number));
    const sameAmt = Number(parsed.amount_gross) > 0
      && Math.abs(Number(parsed.amount_gross) - Number(targetDoc.amount_gross || 0)) < 0.01;
    const own = String(ownInnStr || '').replace(/\D/g, '');
    const pInn = String(parsed.inn || parsed.counterparty_inn || '').replace(/\D/g, '');
    const tInn = String(targetDoc.counterparty_inn || '').replace(/\D/g, '');
    const sameInn = !!(pInn && tInn && pInn !== own && tInn !== own && pInn === tInn);
    const pDate = parsed.invoice_date ? String(parsed.invoice_date).slice(0, 10) : '';
    const tDate = targetDoc.invoice_date
      ? (targetDoc.invoice_date instanceof Date
        ? targetDoc.invoice_date.toISOString().slice(0, 10)
        : String(targetDoc.invoice_date).slice(0, 10))
      : '';
    const sameDate = !!(pDate && tDate && pDate === tDate);
    const canReuse = (sameNum && sameAmt)
      || (sameAmt && sameInn && sameDate)
      || (sameNum && sameInn && !parsed.amount_gross);
    if (canReuse) {
      docId = targetDoc.id;
      console.log(`[intake] письмо ${emailId}: reuse #${docId} через targetDoc `
        + `(num=${sameNum} amt=${sameAmt} inn=${sameInn} date=${sameDate})`);
    } else if (sameNum || sameAmt) {
      console.warn(`[intake] письмо ${emailId}: targetDoc #${targetDoc.id} похож `
        + `(num=${sameNum} amt=${sameAmt}), но ключ неполный — создаём новую строку`);
    }
  }

  let createdDoc = false;
  // Путь вложения → в строку реестра (см. attachFilePath выше).
  if (attachFilePath) parsed._filePath = attachFilePath;
  // FAIL-1 (верификатор 19.10.2026): карточка ПРОДАВЦА вычисляется ЗДЕСЬ, до ветки
  // создания документа. Раньше переменная объявлялась внутри `if (!docId)`, а
  // читалась в блоке каталога ВНЕ него → `ReferenceError: sellerSupplierId is not
  // defined` → `enrichCatalogFromLines` не вызывался вообще, и по маркетплейс-счетам
  // (Wildberries/Ozon, где продавец ≠ получатель) позиции НЕ попадали в номенклатуру.
  let sellerSupplierId = null;
  if (parsed.seller_inn && parsed.seller_inn !== parsed.inn) {
    try {
      const s2 = await db.query(`SELECT id FROM suppliers WHERE inn=$1 AND deleted_at IS NULL LIMIT 1`, [parsed.seller_inn]);
      if (s2.rows[0]) sellerSupplierId = s2.rows[0].id;
    } catch (_) { /* не критично */ }
  }
  // V404: сопоставляем основание из счёта с договором в CRM и объект с работами.
  let contractInfo = { found: false, reason: 'none' };
  if (parsed.contract_basis && parsed.contract_basis.number) {
    contractInfo = await matchContract(db, {
      number: parsed.contract_basis.number,
      counterpartyInn: parsed.inn,
      counterpartyName: parsed.counterparty_name
    }).catch(() => ({ found: false, reason: 'error' }));

    // D-340 (заказчик 22.10.2026): «если в счёте есть договор, а в СРМ его нет —
    // значит нужно создавать договор в СРМ и подставлять, главное проверить, что
    // такого договора точно нет».
    // Создаём только при reason='not_found' и наличии ИНН+имени: `contract-auto`
    // сам отказывается в неоднозначных случаях (номер занят другим лицом,
    // несколько кандидатов, нет ИНН) — ложный договор хуже отсутствующего.
    if (!contractInfo.found && contractInfo.reason === 'not_found') {
      try {
        const { ensureContractFromInvoice } = require('./contract-auto');
        const auto = await ensureContractFromInvoice(db, {
          number: parsed.contract_basis.number,
          date: parsed.contract_basis.date || parsed.invoice_date || null,
          counterpartyInn: parsed.inn,
          counterpartyName: parsed.counterparty_name,
          amount: parsed.amount_gross,
          docId: docId || null,
          userId: senderUserId || null
        }, { log: console });
        if (auto.action === 'created' && auto.contract) {
          contractInfo = { found: true, contract: auto.contract, reason: 'auto_created' };
          parsed._ai_warnings = (parsed._ai_warnings || []).concat(['contract_auto_created:' + auto.contract.id]);
        } else if (auto.action === 'skipped') {
          parsed._ai_warnings = (parsed._ai_warnings || []).concat(['contract_auto_skipped:' + auto.reason]);
        }
      } catch (e) {
        console.warn('[intake] автосоздание договора: ' + (e && e.message));
      }
    }
  }
  let workInfo = { found: false, reason: 'none' };
  // D-325 (заказчик 21.10.2026): «в письме был указан объект? почему не подтянулся».
  // Объект часто есть ТОЛЬКО В ТЕМЕ письма, а не в PDF: «Новошахтинский НПЗ,
  // счет АТЧ-26796 от 21.10.26 Акватрио». Парсер смотрел лишь текст вложения и
  // подсказку не находил — объект оставался пустым.
  // Теперь, если в документе объекта нет, берём его из темы письма (за вычетом
  // служебных слов «счёт», номера, даты, названия контрагента).
  let workHint = parsed.work_hint || null;
  if (!workHint && email && email.subject) {
    // D-337: здесь стоял вызов несуществующей subjectToWorkHint — письма с
    // объектом только в теме падали с ReferenceError, и строка не создавалась.
    // Функция называется extractWorkHintFromSubject (см. выше в этом файле).
    const cleanedSubject = extractWorkHintFromSubject(email.subject, parsed.counterparty_name);
    if (cleanedSubject) {
      workHint = cleanedSubject;
      parsed.work_hint = cleanedSubject;
      parsed._work_hint_source = 'subject';
    }
  }
  if (workHint) {
    workInfo = await matchWork(db, workHint).catch(() => ({ found: false, reason: 'error' }));
  }
  if (!docId) {
    // counterparty_name/amount_gross NOT NULL — при неудачном разборе подставляем
    // читаемые заглушки, чтобы строка всё равно попала в реестр (needs_manual).
    // D-283: чистим название контрагента от OCR-мусора (незакрытые/вложенные
    // кавычки). Кривое имя ломает поиск и связывание с справочником.
    //
    // D-398 (08.11.2026): на сканах контрагент часто остаётся пустым —
    // экстрактор реквизитов ищет «Поставщик:» без разметки, а vision-OCR ставит
    // двоеточие после `**`. Тогда в реестр попадало НАШЕ имя (из блока
    // покупателя). Правильный источник — `seller_name`/`payee_name`, которые
    // заполняет ИИ-разбор: это тот, кому платят.
    const cpFallback = parsed.counterparty_name
      || parsed.seller_name
      || parsed.payee_name
      || null;
    const cpName = tidyOrgName(cpFallback || (parsed.inn ? ('ИНН ' + parsed.inn) : 'Контрагент не распознан'));
    const gross = parsed.amount_gross != null ? parsed.amount_gross : 0;
    const net = parsed.amount_net != null ? parsed.amount_net : gross;
    // 30.11.2026: НДС мог «потеряться» на разборе — модель вернула нетто и сумму,
    // ставку, но vat_amount = 0/отсутствует. Тогда карточка получалась
    // внутренне противоречивой: 113 980 = 93 426,23 + 0 при ставке 22 %
    // (реальный #2175, «Ситилинк»; всего 8 таких счетов на проде).
    // Сумма вычета считается по vat_amount, поэтому 0 здесь — прямая потеря
    // денег в отчётности. Если нетто меньше суммы — НДС однозначно есть,
    // восстанавливаем как разницу (это ровно «НДС в том числе»).
    let vat = parsed.vat_amount != null ? parsed.vat_amount : 0;
    if (!(Number(vat) > 0) && Number(gross) > 0 && Number(net) > 0
        && Number(gross) - Number(net) >= 0.02 && parsed.has_vat !== false) {
      vat = Math.round((Number(gross) - Number(net)) * 100) / 100;
      parsed._vat_restored = true;
    }
    // D-398: пустой `inn` на сканах означает, что ИИ дал реквизиты в
    // `seller_inn`/`payee_inn`. Подставляем его как ИНН контрагента — иначе
    // карточка создаётся без ИНН, поставщик не находится, реквизиты для
    // платёжки не подтягиваются.
    if (!parsed.inn) {
      const altInn = String(parsed.seller_inn || parsed.payee_inn || '').replace(/\D/g, '');
      if (altInn.length === 10 || altInn.length === 12) parsed.inn = altInn;
    }
    // Ищем поставщика по ИНН — чтобы в заявке/модалке были реквизиты для платёжки.
    let supplierId = null;
    // V483b: ИНН найденной карточки. Нужен, чтобы в заявке/реестре ИНН был всегда,
    // даже если OCR его в счёте не увидел. Раньше копировались БИК/р-с/банк, а ИНН
    // — нет: на проде 70 заявок с найденной карточкой имели пустой counterparty_inn.
    let cardInn = null;
    // V483b: КАНОНИЧЕСКОЕ имя из карточки CRM. Заказчик 11.11.2026: «название
    // ооо интернет решения и интернет решения ооо — у нас в СРМ их несколько».
    // Причина: OCR отдаёт имя как на бумаге («Интернет Решения, ООО»), и оно
    // писалось в реестр как есть, хотя карточка найдена. Теперь имя берём из
    // карточки — один контрагент = одно написание во всём реестре.
    let cardName = null;
    if (parsed.inn) {
      try {
        const s = await db.query(
          `SELECT id, name, inn FROM suppliers WHERE inn=$1 AND deleted_at IS NULL ORDER BY id LIMIT 1`,
          [parsed.inn]);
        if (s.rows[0]) {
          supplierId = s.rows[0].id;
          cardName = String(s.rows[0].name || '').trim() || null;
          cardInn = String(s.rows[0].inn || '').replace(/\D/g, '') || null;
          // Если в карточке нет банковских реквизитов — заполняем из распознанного
          // счёта (иначе бухгалтеру нечего копировать в платёжку).
          const patch = [];
          const pv = [];
          if (parsed.bik) { pv.push(parsed.bik); patch.push(`bik = COALESCE(NULLIF(bik,''), $${pv.length})`); }
          if (parsed.rs) { pv.push(parsed.rs); patch.push(`rs = COALESCE(NULLIF(rs,''), $${pv.length})`); }
          if (parsed.ks) { pv.push(parsed.ks); patch.push(`ks = COALESCE(NULLIF(ks,''), $${pv.length})`); }
          if (parsed.bank_name) { pv.push(parsed.bank_name); patch.push(`bank_name = COALESCE(NULLIF(bank_name,''), $${pv.length})`); }
          if (patch.length) {
            pv.push(supplierId);
            await db.query(`UPDATE suppliers SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$${pv.length}`, pv).catch(() => {});
          }
        }
      } catch (_) { /* не критично */ }
    }
    // D-283 (аудит 19.10.2026): поставщик не находился, если ИНН в справочнике
    // ДРУГОЙ. Реальный случай: счёт АэроОтель с ИНН 2901264958 (Архангельск),
    // а в suppliers ООО "АЭРООТЕЛЬ" записан с ИНН 7014049295 (Томск). Либо это
    // два разных юрлица, либо в справочнике ошибка — но реквизиты для платёжки
    // нужны СЕЙЧАС, иначе бухгалтер вбивает руками.
    // Фолбэк: ищем по точному названию. Совпадение помечаем предупреждением,
    // чтобы расхождение ИНН не потерялось (не «исправляем молча»).
    let supplierMatchNote = null;
    if (!supplierId && parsed.counterparty_name) {
      try {
        // V483b (жалоба 11.11.2026): здесь была regexp, которая снимала только
        // ПРЕФИКС «ООО » и кавычки. Написание «Интернет Решения, ООО» (форма
        // 1С/ЭДО, суффикс) она не понимала → карточка не находилась, хотя она
        // есть. Теперь сравнение через единый normOrgName: он снимает и префикс,
        // и СУФФИКС организационной формы, и кавычки, и разницу «Общество с
        // ограниченной ответственностью» / «ООО».
        const byName = await db.query(
          `SELECT id, name, inn FROM suppliers WHERE deleted_at IS NULL AND coalesce(name,'') <> '' LIMIT 2000`);
        const want = DEDUP.normOrgName(parsed.counterparty_name);
        if (want && want.length >= 3) {
          let match = byName.rows.filter((r) => DEDUP.normOrgName(r.name) === want);
          if (match.length > 1 && parsed.inn) {
            // Имён-тёзок несколько — берём только при совпадении ИНН, иначе
            // привяжем чужую карточку и в платёжку уйдут чужие реквизиты.
            const exact = match.filter(
              (r) => String(r.inn || '').replace(/\D/g, '') === String(parsed.inn));
            match = exact;
          }
          if (match.length === 1) {
            supplierId = match[0].id;
            cardName = String(match[0].name || '').trim() || null;
            cardInn = String(match[0].inn || '').replace(/\D/g, '') || null;
            const supInn = match[0].inn;
            if (supInn && parsed.inn && String(supInn) !== String(parsed.inn)) {
              supplierMatchNote = `supplier_inn_mismatch: в счёте ${parsed.inn}, в справочнике ${supInn}`;
            }
          }
        }
      } catch (_) { /* не критично */ }
    }
    if (supplierMatchNote) {
      try { parsed._warnings = [...(parsed._warnings || []), supplierMatchNote]; } catch (_) {}
      console.warn('[intake] ' + supplierMatchNote + ' (счёт ' + (parsed.invoice_number || '?') + ')');
    }

    // V499 (заказчик 17.11.2026): контакты из счёта → карточка контрагента.
    //
    // До этого почту и телефон из счёта НЕ извлекали вообще: 0 извлечений,
    // 236 карточек без почты. Перед отправкой запроса закрывающих человек
    // должен видеть адрес и иметь возможность его поправить — значит он должен
    // быть в карточке. Ручной ввод не затирается (contacts-store: приоритет
    // manual > contract > dadata > invoice).
    //
    // Наши собственные контакты в карточку контрагента попасть не должны:
    // в счёте всегда есть блок «Покупатель» с нашей почтой и телефоном.
    // Стоп-лист собираем из settings.company_profile + домены asgard-*.
    const ownContactEmails = [];
    try {
      const { loadCompanyProfile } = require('./letter/_shared');
      const cp = await loadCompanyProfile(db);
      if (cp && cp.email) ownContactEmails.push(cp.email);
    } catch (_) { /* настройки недоступны — фильтр по домену в сервисе всё равно работает */ }

    let contactStore = null;
    if (supplierId && (parsed.counterparty_email || parsed.counterparty_phone
      || parsed.counterparty_contact_person)) {
      try {
        const { storeContacts } = require('./contacts-store');
        contactStore = await storeContacts(db, supplierId, {
          emails: parsed.contact_emails,
          phones: parsed.contact_phones,
          email: parsed.counterparty_email,
          phone: parsed.counterparty_phone,
          contact_person: parsed.counterparty_contact_person,
        }, { source: 'invoice' });
      } catch (e) {
        console.warn('[intake] контакты не записаны: ' + (e && e.message));
      }
    }

    // V499: контакты в саму строку реестра. В счёте они напечатаны — и именно
    // их человек ждёт увидеть в карточке счёта, не открывая справочник. Если у
    // контрагента их нет, переносим сюда: запрос закрывающих пойдёт по строке.
    if (parsed.counterparty_email || parsed.counterparty_phone) {
      try {
        await db.query(
          `UPDATE doc_registry
              SET counterparty_email = COALESCE(NULLIF(counterparty_email,''), $2),
                  counterparty_phone = COALESCE(NULLIF(counterparty_phone,''), $3),
                  updated_at = NOW()
            WHERE id=$1`,
          [docId, parsed.counterparty_email || null, parsed.counterparty_phone || null]);
      } catch (e) {
        console.warn('[intake] контакты в строку реестра не записаны: ' + (e && e.message));
      }
    }

    // V483b: КАНОНИЧЕСКИЕ имя и ИНН из карточки CRM.
    //
    // Заказчик 11.11.2026: «когда создаём через почту счёт, он берёт контрагента
    // не из CRM — например, Интернет Решения: у нас в CRM их несколько с одним
    // ИНН, но название «ооо интернет решения» и «интернет решения ооо»».
    //
    // Причина была не в поиске (карточка id=28 находилась у всех 76 счетов), а в
    // записи: имя из OCR писалось в реестр КАК ЕСТЬ — отсюда три написания
    // одного контрагента в одной таблице. Плюс ИНН из карточки не копировался:
    // 70 заявок имели пустой counterparty_inn при найденной карточке с ИНН.
    //
    // Теперь: карточка найдена → имя и ИНН берём ИЗ НЕЁ. Имя из счёта сохраняем
    // в parse_warnings только если реально расходилось — чтобы факт не потерялся.
    if (cardName) {
      const fromOcr = String(parsed.counterparty_name || '').trim();
      if (fromOcr && fromOcr !== cardName) {
        try {
          parsed._warnings = [...(parsed._warnings || []),
            `counterparty_name_from_card: в счёте «${fromOcr}», в карточке «${cardName}»`];
        } catch (_) {}
      }
      parsed.counterparty_name = cardName;
    }
    if (cardInn && !parsed.inn) {
      parsed.inn = cardInn;
      try {
        parsed._warnings = [...(parsed._warnings || []),
          'inn_from_card: в счёте ИНН не распознан, взят из карточки контрагента'];
      } catch (_) {}
    }

    // D-344 (FAIL верификатора 22.10.2026, п.7): НАШ СОБСТВЕННЫЙ ИНН не может быть
    // контрагентом. Дедуп его уже отбрасывал (normInn → null), но при СОЗДАНИИ
    // строки `parsed.inn` писался напрямую — отсюда и появились #1587, #1597
    // («ООО Асгард-Сервис» как поставщик). Лечим причину, а не следствие:
    // если ИИ извлёк наш ИНН (это «Покупатель» в счёте) — обнуляем его и помечаем
    // строку на вычитку, чтобы инициатор выбрал настоящего поставщика.
    if (ownInnStr && parsed.inn && String(parsed.inn).replace(/\D/g, '') === String(ownInnStr).replace(/\D/g, '')) {
      console.warn(`[intake] ИИ извлёк НАШ ИНН ${parsed.inn} как контрагента — обнуляю (счёт ${parsed.invoice_number || '?'})`);
      parsed.inn = null;
      parsed.inn_is_own = true;
      // Если имя тоже наше — снимаем и его, иначе в реестре снова «ООО Асгард-Сервис».
      try {
        const dedupMod = require('./doc-dedup');
        const ownName = dedupMod.normOrgName(await dedupMod.ownCompanyName(db));
        const cpName = dedupMod.normOrgName(parsed.counterparty_name);
        if (cpName && ownName && cpName === ownName) parsed.counterparty_name = null;
      } catch (_) { /* не критично */ }
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['counterparty_is_own_company']);
    }
    // D-291 (заказчик 20.10.2026): «Почему тут Вложения. Способ получения email
    // это не правда. Там указывается способ получения ЗАКРЫВАЮЩИХ документов, а
    // его проставит инициатор — не нужно ставить получение email, если счёт
    // пришёл по email».
    // Поле receive_channel = «как получим ЭДО/скан/оригинал», а не «как пришёл
    // счёт». При intake ставим NULL — заполнит инициатор в карточке.
  // D-325 (заказчик 21.10.2026): «Офис — это офисные расходы».
  // Раньше spend_kind был жёстко 'other', из-за чего офисный счёт с темой
  // «Офис: Счет …» попадал в общую кучу, а не в офисные расходы.
  // Определяем по теме письма и по подсказке из счёта.
  const kindHint = `${String(emailSubject || '')} ${String(parsed.work_hint || '')}`.toLowerCase();
  let spendKind = 'other';
  if (/(^|\W)(офис|офисн|ахо|канцеляр|хозтовар|бытов)/i.test(kindHint)) spendKind = 'office';
  else if (/(^|\W)(склад|материал|расходник|запчаст|спецодежд|инструмент)/i.test(kindHint)) spendKind = 'warehouse';
  else if (parsed.work_hint || workInfo.found) spendKind = 'work';

  const insDoc = await db.query(
    `INSERT INTO doc_registry(dir, package_type, ops_status, pay_status, invoice_number, invoice_date,
       counterparty_name, counterparty_inn, supplier_id, amount_gross, amount_net, vat_amount, has_vat,
       spend_kind,          doc_owner_id, created_by, updated_by, receive_channel, comment_text,
       contract_mode, contract_id, contract_label, payment_due_at, work_id, delivery_due_at,
       seller_name, seller_inn, payee_name, payee_inn, payee_kpp, parse_engine, parse_warnings,
       original_path_url, counterparty_email, counterparty_phone)
     VALUES ('in','invoice','wait_sf','wait',$1,$2::date,$3,$4,$5,$6,$7,$8,$9,
             $26,$10,$10,$10,NULL,$11,
             $12,$13,$14,$15::date,$16,$17::date,
             $18,$19,$20,$21,$22,$23,$24::jsonb,$25,$27,$28) RETURNING id`,
    // V483b: имя и ИНН берём КАНОНИЧЕСКИЕ (из карточки CRM), если она найдена.
    // `cpName` посчитан РАНЬШЕ поиска поставщика, поэтому здесь его нельзя
    // использовать — он содержал имя из OCR как есть, и в реестр снова попало бы
    // «Интернет Решения, ООО» при карточке «ООО "ИНТЕРНЕТ РЕШЕНИЯ"».
    [parsed.invoice_number, parsed.invoice_date,
      tidyOrgName(parsed.counterparty_name || cpName), parsed.inn, supplierId,
      gross, net, vat, parsed.has_vat !== false,
      senderUserId, lowConfidence
        ? 'Требует ручной проверки (не распознаны сумма или контрагент)'
        : (needsReview ? 'Распознано, проверьте реквизиты (банк не найден)' : null),
      // V404: договор-основание из счёта. Есть в CRM → linked, нет → once (подсветим).
      parsed.contract_basis ? (contractInfo.found ? 'linked' : 'once') : 'none',
      contractInfo.found ? contractInfo.contract.id : null,
      parsed.contract_basis ? (parsed.contract_basis.number || parsed.contract_basis.raw) : null,
        parsed.payment_due_at || null,
        workInfo.found ? workInfo.work.id : null,
        (parsed._delivery && parsed._delivery.date) || null,
        // V409: ИИ различает продавца товара и получателя платежа (маркетплейсы).
        parsed.seller_name || null,
        parsed.seller_inn || null,
        parsed.payee_name || null,
        parsed.payee_inn || null,
        parsed.payee_kpp || null,
        parsed._ai_used ? 'ai' : 'regex',
        JSON.stringify(parsed._ai_warnings || []),
        // ДЕФЕКТ (заказчик 19.10.2026): «счёт не приложен» — путь к файлу не писался,
        // хотя вложение физически есть. Теперь строка реестра ссылается на скан.
        parsed._filePath || null,
        // D-325: вид расхода (офис / склад / работы / прочее).
        spendKind,
        // V499: контакты из счёта — заполняем только если пусто в карточке,
        // источник помечен, чтобы ручной ввод был заметен.
        parsed.counterparty_email || null,
        parsed.counterparty_phone || null]);
    docId = insDoc.rows[0].id;
    createdDoc = true;
    // Если договор не найден, но номер указан — пометим строку неполной (жёлтый/синий).
    if (parsed.contract_basis && !contractInfo.found) {
      try {
        await db.query(
          `UPDATE doc_registry
             SET is_incomplete=true,
                 incomplete_reasons=(SELECT array_agg(DISTINCT x) FROM unnest(
                   COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['contract_not_found']) AS x)
           WHERE id=$1`, [docId]);
      } catch (_) { /* не критично */ }
    }
    // Запоминаем supplier_id для заявки.
    if (supplierId) parsed._supplierId = supplierId;

    // D-335 (заказчик 21.10.2026): офисный счёт должен сразу попасть в реестр
    // офисных расходов, иначе расход не виден директору в картине по компании.
    // Расход по объекту создаётся отдельно (work_expenses) при появлении work_id.
    if (spendKind === 'office' && gross > 0) {
      try {
        const { classifyOfficeCategory } = require('./office-category');
        const category = classifyOfficeCategory({ counterparty: cpName, description: emailSubject });
        const { rows: oe } = await db.query(
          `INSERT INTO office_expenses
             (category, description, amount, total_amount, vat_amount, date, supplier, counterparty,
              status, source, created_by, created_at, doc_number, document_number)
           VALUES ($8, $1, $2, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $5,
                   'pending', 'doc_hub', $6, NOW(), $7, $7)
           RETURNING id`,
          [
            emailSubject || `Счёт ${parsed.invoice_number || ('#' + docId)}`,
            Number(gross) || 0,
            Number(vat) || 0,
            parsed.invoice_date || null,
            cpName || null,
            senderUserId || null,
            parsed.invoice_number || null,
            category
          ]
        );
        await db.query(
          `UPDATE doc_registry SET office_expense_id=$2, updated_at=NOW() WHERE id=$1`,
          [docId, oe[0].id]
        );
      } catch (e) {
        console.warn('[intake] офисный расход не создан: ' + (e && e.message));
      }
    }

    // D-338: safety net — ловим ГОНКУ. Два письма с одним счётом могут
    // обрабатываться параллельно и не видеть друг друга при проверке ДО вставки.
    // Здесь, после вставки, ещё раз сверяем ключ: если рядом появился тот же счёт,
    // свежий помечается `duplicate_suspect` и не уйдёт молча в оплату. Ничего не
    // удаляем и суммы не трогаем — решение за человеком, деньги не теряются.
    try {
      const fresh = await db.query(
        `SELECT id, invoice_number, amount_gross, invoice_date, counterparty_inn,
                counterparty_name, payment_invoice_id, work_expense_id, office_expense_id
           FROM doc_registry WHERE id=$1`, [docId]);
      if (fresh.rows[0]) {
        const net = await dedup.safetyNet(db, fresh.rows[0], { log: console, ownInn: ownInnStr });
        if (net.duplicate) {
          parsed._ai_warnings = (parsed._ai_warnings || []).concat(['duplicate_of:' + net.keepId]);
        }
      }
    } catch (e) {
      console.warn('[intake] safety-net дедупа: ' + (e && e.message));
    }
  } else {
    // V408 (живой тест 18.10.2026): документ УЖЕ был в реестре (пришёл ранее),
    // поэтому ветка создания пропускалась — и вместе с ней терялись объект,
    // договор и срок из ЭТОГО письма. Дозаполняем только пустые поля: ручные
    // значения не затираем (принцип «связывать, а не дублировать»).
    try {
      const patch = [];
      const vals = [];
      if (workInfo.found && workInfo.work) { vals.push(workInfo.work.id); patch.push(`work_id=COALESCE(work_id, $${vals.length})`); }
      if (parsed.payment_due_at) { vals.push(parsed.payment_due_at); patch.push(`payment_due_at=COALESCE(payment_due_at, $${vals.length}::date)`); }
      if (parsed.contract_basis) {
        if (contractInfo.found) {
          vals.push(contractInfo.contract.id); patch.push(`contract_id=COALESCE(contract_id, $${vals.length})`);
          vals.push('linked'); patch.push(`contract_mode=$${vals.length}`);
        } else {
          vals.push('once'); patch.push(`contract_mode=COALESCE(NULLIF(contract_mode,'none'), $${vals.length})`);
        }
        vals.push(parsed.contract_basis.number || parsed.contract_basis.raw); patch.push(`contract_label=COALESCE(contract_label, $${vals.length})`);
      }
      // V409: продавец/получатель платежа и движок разбора — дозаполняем, если пусто
      // (документ мог прийти ранее, до внедрения ИИ-разбора).
      if (parsed.seller_name) { vals.push(parsed.seller_name); patch.push(`seller_name=COALESCE(seller_name, $${vals.length})`); }
      if (parsed.seller_inn) { vals.push(parsed.seller_inn); patch.push(`seller_inn=COALESCE(seller_inn, $${vals.length})`); }
      if (parsed.payee_name) { vals.push(parsed.payee_name); patch.push(`payee_name=COALESCE(payee_name, $${vals.length})`); }
      if (parsed.payee_inn) { vals.push(parsed.payee_inn); patch.push(`payee_inn=COALESCE(payee_inn, $${vals.length})`); }
      if (parsed.payee_kpp) { vals.push(parsed.payee_kpp); patch.push(`payee_kpp=COALESCE(payee_kpp, $${vals.length})`); }
      // parse_engine/parse_warnings: ИИ-результат важнее старой метки регулярного разбора.
      if (parsed._ai_used) {
        vals.push('ai'); patch.push(`parse_engine=$${vals.length}`);
        vals.push(JSON.stringify(parsed._ai_warnings || [])); patch.push(`parse_warnings=$${vals.length}::jsonb`);
      }
      if (patch.length) {
        vals.push(docId);
        await db.query(`UPDATE doc_registry SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$${vals.length}`, vals);
      }
    } catch (e) {
      console.warn('[intake] дозаполнение существующей строки: ' + (e && e.message));
    }
  }

  // Заявка на оплату — только при приемлемой уверенности.
  // D-345: НЕ создаём заявку, если текст письма — только цитата и своего
  // вложения-счёта нет. Иначе деньги пойдут в согласование по чужому тексту.
  // D-349: НЕ создаём заявку по НАШЕМУ собственному документу.
  let paymentId = null;
  // V504b (20.11.2026): документ с суммой, но БЕЗ детализации позиций — это
  // нормальный счёт на услугу, а не мусор.
  //
  // РЕАЛЬНЫЙ СЛУЧАЙ — договор-заявка Регистра № 2645881 (77 958 ₽, НДС 14 058):
  // «Стоимость услуг Регистра … и составляет 77 958,00». Цены в нём ЕСТЬ, а
  // номенклатуры нет — услуга одна, цена в тексте, а не таблицей.
  //
  // Мой первый заход (V504) выбрасывал такую заявку целиком — это было неверно:
  // деньги реальные, директор должен их видеть. Правильно иначе:
  //   • заявка СОЗДАЁТСЯ;
  //   • в позиции подставляется ОДНА строка «как в документе» с суммой счёта,
  //     помеченная `synthetic: true` — чтобы конвейер и бухгалтерия видели,
  //     что детализации нет, но сумма подтверждена документом;
  //   • строка реестра получает пометку `lines_without_price` — на вычитку,
  //     если впоследствии понадобится разбивка.
  //
  // Условие узкое: сумма > 0 и позиций нет ЛИБО у всех позиций нет цен.
  // Если позиции с ценами есть — ничего не подставляем, работаем как раньше.
  const linesNoPrice = (() => {
    const items = Array.isArray(parsed.lines) ? parsed.lines : [];
    if (items.length === 0) return true;   // нет детализации — но сумма может быть
    return !items.some((l) => {
      const s = Number(l && l.sum);
      if (Number.isFinite(s) && s > 0) return true;
      const u = Number(l && l.unit_price);
      const q = Number(l && l.quantity);
      return Number.isFinite(u) && u > 0 && Number.isFinite(q) && q > 0;
    });
  })();
  if (linesNoPrice && Number(parsed.amount_gross) > 0) {
    if (!Array.isArray(parsed.lines) || parsed.lines.length === 0) {
      // Нет ни одной позиции — подставляем строку «по документу».
      parsed.lines = [{
        name: parsed.service_name || parsed.counterparty_name || 'Услуга по счёту',
        quantity: 1,
        unit: 'усл.',
        unit_price: Number(parsed.amount_gross),
        sum: Number(parsed.amount_gross),
        synthetic: true,
      }];
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['line_synthetic_from_total']);
    } else {
      // Позиции есть, но без цен — разносим общую сумму на них пропорционально
      // нельзя (нет весов). Кладём одну строку-итог, исходные сохраняем в
      // комментарии, чтобы детали не потерялись.
      const original = parsed.lines.map((l) => l && l.name).filter(Boolean).join('; ');
      parsed.lines = [{
        name: original ? `Документ: ${original.slice(0, 200)}` : 'Услуга по счёту',
        quantity: 1,
        unit: 'усл.',
        unit_price: Number(parsed.amount_gross),
        sum: Number(parsed.amount_gross),
        synthetic: true,
      }];
      parsed._ai_warnings = (parsed._ai_warnings || []).concat(['line_synthetic_from_total']);
    }
    if (docId) {
      try {
        await db.query(
          `UPDATE doc_registry
              SET is_incomplete = true,
                  incomplete_reasons = (SELECT array_agg(DISTINCT x) FROM unnest(
                    COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['lines_without_price']) AS x),
                  updated_at = NOW()
            WHERE id = $1`, [docId]);
      } catch (_) { /* пометка не критична */ }
      console.warn(`[intake] письмо ${emailId}: нет детализации позиций — `
        + `строка #${docId} помечена на вычитку, сумма ${parsed.amount_gross} взята из документа`);
    }
  }
  if (ownCompanyLetter) {
    // Своё письмо — не счёт. Файлы уже прикреплены к найденному счёту (если он
    // есть) блоком выше. Строку реестра не создаём и заявку не создаём.
    //
    // V503 (19.11.2026): «все ИСХ, которые создаются в СРМ и приходят на почту,
    // должны лечь в корреспонденцию и связаться со строкой реестра / тендером /
    // работой / заявкой».
    //
    // V504 (20.11.2026): признак бланка расширен — OCR иногда теряет строку
    // «Исх. №» на нашем же бланке (att 1475, письмо 5638), и письмо оседало
    // в `not_invoice:other`, не попадая в переписку. Теперь бланк узнаётся и
    // по фирменной шапке с реквизитами.
    try {
      const bridge = require('./correspondence-bridge');
      if (bridge.looksLikeLetterhead(text)) {
        // Номер берём из имени файла, если там есть — оно надёжнее тела.
        const fromFile = bridge.outgoingNumber(attachFileName || '', '');
        const fromBody = bridge.outgoingNumber(text, email && email.subject);
        const res = await bridge.saveLetterhead(db, {
          email, text, direction: 'out', emailId,
          number: fromFile || fromBody || undefined,
          fileName: attachFileName || null,
          userId,
        });
        if (res.ok) {
          console.log(`[intake] своё ИСХ на бланке: письмо ${res.number} → переписка #${res.correspondence_id}`
            + (res.link ? ` | связь: ${res.link.label}` : ' | без связи'));
        }
      }
    } catch (e) {
      console.warn('[intake] своё исходящее не записано в переписку: ' + (e && e.message));
    }
    // 26.11.2026: журнал разбора. Раньше для своего письма запись НЕ писалась
    // вообще, и `pipeline_check` видел файл как «PDF без разбора» — FAIL на
    // каждом прогоне (att1610 «2790.pdf» — наше письмо АС-2026-11-210).
    // Пишем 'linked' с понятной причиной: файл обработан и опознан как наш.
    if (emailId && attachmentId) {
      try {
        await db.query(
          `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, doc_id, error)
           VALUES ($1,$2,'linked',$3::jsonb,$4,'own_document:letterhead')
           ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
           DO UPDATE SET status='linked', error='own_document:letterhead', updated_at=NOW()`,
          [emailId, attachmentId, JSON.stringify(parsed), targetDoc ? targetDoc.id : null]);
      } catch (e) {
        console.warn('[intake] отметка own_document: ' + (e && e.message));
      }
    }
    return {
      status: 'own_document',
      doc_id: targetDoc ? targetDoc.id : null,
      payment_invoice_id: null,
      attached: attachResult ? attachResult.added : 0,
      reason: 'own_company_document',
      parsed
    };
  }
  if (quoteOnlyReply) {
    // 30.11.2026: НЕ метим карточку, у которой УЖЕ есть настоящий счёт-файл.
    //
    // Реальный #2168 (АСТ-Системс): счёт разобран из письма 5256 с PDF
    // (intake 108, status=parsed, doc 2168). Затем в тред пришёл ответ 5259
    // («данный вид расходов относится к накладным…») — текст из одних цитат,
    // своего вложения нет. Ответ нашёл ту же карточку по номеру и вслепую
    // навесил quote_only_reply + «данные взяты из цитаты — нужен оригинал».
    // Оригинал при этом лежал в первом письме. Карточка синела зря, а текст
    // комментария был прямой ложью для инициатора.
    let ownFile = !!attachmentId;
    if (!ownFile && docId) {
      try {
        const chk = await db.query(
          `SELECT COALESCE(jsonb_array_length(attachments),0) AS n,
                  COALESCE(original_path_url,'') AS p
             FROM doc_registry WHERE id=$1`, [docId]);
        const r0 = chk.rows[0] || {};
        ownFile = (Number(r0.n) > 0) || !!String(r0.p).trim();
      } catch (_) { /* проверка не должна ломать intake */ }
    }
    if (ownFile) {
      console.warn(`[intake] письмо ${emailId}: текст-цитата, но у карточки #${docId} есть свой счёт — метку не ставлю`);
      return {
        status: 'already',
        doc_id: docId,
        payment_invoice_id: null,
        reason: 'quote_only_reply_but_file_exists',
        parsed
      };
    }
    // Строка реестра уже создана выше — помечаем её как требующую ручного разбора.
    try {
      await db.query(
        `UPDATE doc_registry
            SET is_incomplete = true,
                incomplete_reasons = (SELECT array_agg(DISTINCT x) FROM unnest(
                  COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['quote_only_reply']) AS x),
                comment_text = COALESCE(NULLIF(comment_text,''),
                  'Письмо-ответ без вложения: данные взяты из цитаты — нужен оригинал счёта'),
                updated_at = NOW()
          WHERE id = $1`, [docId]);
    } catch (e) { console.warn('[intake] пометка quote_only_reply: ' + (e && e.message)); }
    return {
      status: 'needs_manual',
      doc_id: docId,
      payment_invoice_id: null,
      reason: 'quote_only_reply',
      parsed
    };
  }
  if (!lowConfidence) {
    const existPay = await db.query(`SELECT id FROM payment_invoices WHERE doc_registry_id=$1`, [docId]);
    if (existPay.rows[0]) {
      paymentId = existPay.rows[0].id;
      // V406 (живой тест 18.10.2026): заявка УЖЕ была (повторный счёт/повторное письмо) —
      // ветка создания пропускалась, и сохранённое «Добро» к ней не применялось.
      // Применяем отложенное согласие и здесь: заявка могла ещё ждать решения.
      try {
        const thr = require('./approval-thread');
        const srcEmail = emailId ? (await db.query(`SELECT thread_id FROM emails WHERE id=$1`, [emailId])).rows[0] : null;
        await thr.applyPendingGrants(db, {
          paymentId,
          sourceEmailId: emailId,
          threadKey: (srcEmail && srcEmail.thread_id) || null
        });
      } catch (e) { console.warn('[intake] applyPendingGrants (existing): ' + (e && e.message)); }
    } else {
      const basis = parsed.invoice_number
        ? `Счёт ${parsed.invoice_number}${parsed.invoice_date ? ' от ' + parsed.invoice_date : ''}`
        : 'Счёт из письма';
      // V404: срок оплаты — приоритет у просьбы инициатора из письма, затем у счёта.
      const timing = intent.timing === 'deferred' ? 'deferred' : 'immediate';
      // ═══════════════════════════════════════════════════════════════════════
      // D-294 (заказчик 20.10.2026, вариант C): СРОК НЕ ВЫДУМЫВАЕМ.
      // ═══════════════════════════════════════════════════════════════════════
      // Было: если счёт не печатает срок, писали invoice_date + 10 дней и
      // выдавали это за срок из бумаги. Audit 20.10 подтвердил: у 4 из 6 заявок
      // дельта ровно 10 при ПУСТОМ parse_raw.payment_due_at — в документе срока
      // не было. Последствия были реальные: светофор (src/lib/doc-traffic.js) и
      // напоминания (src/services/reminder-cron.js) считали по выдуманной дате,
      // давали ложные просрочки и письма «оплата истекает».
      //
      // Теперь: срок берём ТОЛЬКО из документа (счёт) или из явной просьбы
      // инициатора в письме («оплатить завтра», «до 25.10»). Если ни там, ни
      // там — due_date = NULL, и инициатор ставит срок руками в карточке
      // (как со «Способом получения закрывающих»).
      //
      // Таблица со сроками для исторических 1512 строк будет загружена заказчиком
      // отдельно — тогда бэкфилл, а не генерация значений.
      const dueDate = intent.due_date || parsed.payment_due_at || null;
      const dueSource = intent.due_date ? 'email_intent'
        : (parsed.payment_due_at ? 'invoice' : null);
      // V409 (проверка заказчика 18.10.2026): ФАЙЛ счёта не прикреплялся к заявке —
      // бухгалтерия и директор не могли открыть скан (GET /:id/file → 404), хотя
      // вложение в письме есть. Берём путь вложения письма и кладём в заявку:
      // `file_path` — реальный путь на диске, `file_name` — имя для скачивания.
      let filePath = null; let fileName = null;
      if (attachmentId) {
        try {
          const at = await db.query(`SELECT filename, file_path FROM email_attachments WHERE id=$1`, [attachmentId]);
          if (at.rows[0] && at.rows[0].file_path) {
            fileName = at.rows[0].filename || null;
            // Путь приводим к виду «uploads/...», который понимает /:id/file.
            filePath = String(at.rows[0].file_path).startsWith('uploads/')
              ? String(at.rows[0].file_path)
              : 'uploads/' + String(at.rows[0].file_path).replace(/^\/?uploads\//, '');
          }
        } catch (_) { /* без файла заявка всё равно создаётся */ }
      }
      const insPay = await db.query(
        `INSERT INTO payment_invoices(status, payment_status, supplier_name, supplier_id, amount, requires_payment,
           created_by, pay_timing, due_date, basis_type, basis_text, doc_registry_id, source_email_id, source_attachment_id,
           initiator_intent, initiator_note, contract_basis_number, contract_basis_date, contract_missing,
           work_hint, work_id, invoice_number, invoice_date, vat_amount, file_path, file_name,
           line_items_json, vat_rate, amount_net,
           -- V483: за чей счёт доставка — ИИ уже мог определить её при разборе письма.
           delivery_payer, delivery_payer_source)
         VALUES ('awaiting_dir','awaiting_dir',$1,$2,$3,true,$4,$5,$6::date,'other',$7,$8,$9,$10,
                 $11,$12,$13,$14::date,$15,$16,$17,$18,$19::date,$20,$21,$22,
                 $23::jsonb,$24,$25,$26,$27) RETURNING id`,
        // V483b: имя поставщика в заявке — тоже каноническое.
    // Раньше `payment_invoices.supplier_name` писался из OCR как есть и больше
    // никогда не обновлялся, поэтому в реестре стояло «ООО "ИНТЕРНЕТ РЕШЕНИЯ"»
    // (как в карточке), а в заявке — «Интернет Решения, ООО». Бухгалтерия видела
    // два разных контрагента для одного счёта.
    //
    // `parsed.counterparty_name` уже заменён на имя из карточки выше (блок
    // V483b «КАНОНИЧЕСКИЕ имя и ИНН»), поэтому здесь достаточно его и брать.
    [parsed.counterparty_name, parsed._supplierId || null, parsed.amount_gross, senderUserId || 1,
          timing, dueDate, basis, docId, emailId, attachmentId,
          intent.intent !== 'none' ? intent.intent : null,
          intent.matched || null,
          parsed.contract_basis ? parsed.contract_basis.number : null,
          parsed.contract_basis ? parsed.contract_basis.date : null,
          !!(parsed.contract_basis && !contractInfo.found),
          // work_hint — varchar(200); тема письма / OCR иначе рвут INSERT (22001).
          parsed.work_hint ? String(parsed.work_hint).trim().slice(0, 200) || null : null,
          workInfo.found ? workInfo.work.id : null,
          parsed.invoice_number || null,
          parsed.invoice_date || null,
          parsed.vat_amount != null ? parsed.vat_amount : null,
          filePath, fileName,
          // D-283 (аудит 19.10.2026): позиции распознавались и лежали в
          // doc_email_intake.parse_raw + price_records, но в САМУ заявку не
          // попадали — INSERT не содержал колонку. Бухгалтер и мобилка видели
          // счёт без состава: «что оплачиваем» непонятно.
          JSON.stringify(Array.isArray(parsed.lines) ? parsed.lines : []),
          // Ставка НДС — валидированная (см. invoice-ai-extract: только 0/5/7/10/20/22).
          parsed.vat_rate != null && VAT_OK.includes(Number(parsed.vat_rate)) ? Number(parsed.vat_rate) : null,
          parsed.amount_net != null ? parsed.amount_net : null,
          // V483: доставка. Модель отдаёт только included/supplier/null.
          parsed.delivery_payer && ['included', 'supplier'].includes(String(parsed.delivery_payer))
            ? parsed.delivery_payer : null,
          parsed.delivery_payer && ['included', 'supplier'].includes(String(parsed.delivery_payer))
            ? 'ai' : null]);
      paymentId = insPay.rows[0].id;
      // V406: если согласующий уже ответил «Добро» ДО появления заявки — применяем
      // сохранённое согласие сразу, чтобы заявка не висела несогласованной.
      try {
        const thr = require('./approval-thread');
        const srcEmail = emailId ? (await db.query(`SELECT thread_id, message_id FROM emails WHERE id=$1`, [emailId])).rows[0] : null;
        await thr.applyPendingGrants(db, {
          paymentId,
          sourceEmailId: emailId,
          threadKey: (srcEmail && srcEmail.thread_id) || null
        });
      } catch (e) { console.warn('[intake] applyPendingGrants: ' + (e && e.message)); }
      // D-379: счёт создан — выдаём видимость участникам группы владельца.
      // Без этого при разделении Пираева и АГПЗ вторая сторона теряла бы
      // документ: владелец один, а видеть должны оба.
      try {
        const dv = require('../lib/doc-visibility');
        await dv.grantSharedVisibility(db, docId, senderUserId || null);
      } catch (e) { console.warn('[intake] grantSharedVisibility: ' + (e && e.message)); }
      // V475: ОБС-счёт — подставить договор субподряда, чтобы израсходовался
      // лимит существенности. Только при однозначном совпадении основания;
      // неоднозначное оставляем человеку (см. obs-contract-match.js).
      try {
        if (docId) {
          const { linkObsContract } = require('./obs-contract-match');
          const lk = await linkObsContract(db, docId);
          if (lk.linked) {
            console.log(`[intake] ОБС-счёт #${docId} привязан к договору субподряда #${lk.subcontract_id} (${lk.reason})`);
          }
        }
      } catch (e) { console.warn('[intake] linkObsContract: ' + (e && e.message)); }
      // TTL 72ч.
      try { require('./doc-approval-ttl').stampExpiry(db, paymentId); } catch (_) {}
      // D-293 (аудит почты 20.10.2026): ЗАЯВКА СОЗДАВАЛАСЬ МОЛЧА.
      // Intake не звал ни sendDirectorMail (письмо со счётом во вложении и
      // кнопками), ни createNotification. Директор узнавал о счёте, только если
      // сам заходил в очередь. На проде это подтвердилось: заявка #6 висела
      // awaiting_dir с 09:31, notifications=0, payment_mail_tokens=0.
      // Дальше срабатывал TTL — и счёт молча уезжал в архив.
      // Теперь уведомляем так же, как это делают ручные пути создания заявки
      // (src/routes/payment-invoices.js): письмо директору + запись в уведомления.
      try {
        const paymentMail = require('./payment-mail');
        const payRow = (await db.query(`SELECT * FROM payment_invoices WHERE id=$1`, [paymentId])).rows[0];
        if (payRow) {
          // Письмо со счётом и кнопками согласования (не блокируем intake, если SMTP недоступен).
          paymentMail.sendDirectorMail(db, paymentId).catch((e) => {
            console.warn('[intake] sendDirectorMail failed: ' + (e && e.message));
          });
          const { createNotification } = require('./notify');
          const dirs = await db.query(
            `SELECT id FROM users WHERE role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active=true`);
          for (const dd of dirs.rows) {
            Promise.resolve(createNotification(db, {
              user_id: dd.id,
              title: `Счёт #${paymentId} к согласованию`,
              message: `${Math.round(Number(payRow.amount) || 0).toLocaleString('ru-RU')} ₽ · ${payRow.supplier_name || 'поставщик'}`,
              type: 'payment',
              link: `#/payment-invoices?id=${paymentId}`
            })).catch(() => {});
          }
        }
      } catch (e) { console.warn('[intake] director notify: ' + (e && e.message)); }
      // Обратная связь в реестре: строка ↔ заявка (иначе карточка и архив не видят оплату).
      try {
        await db.query(`UPDATE doc_registry SET payment_invoice_id=$2, updated_at=NOW() WHERE id=$1 AND payment_invoice_id IS NULL`, [docId, paymentId]);
      } catch (_) { /* не критично */ }
    }
  }

  // V498: автопривязка заявки к счёту.
  //
  // Заказчик 16.11.2026: «когда согласовываем счёт, система должна видеть, что
  // есть заявка от такого контрагента на такую сумму или в счёте прописан номер
  // заявки — и они связываются, чтобы не создавать новую строку». Ищем заявку
  // сразу после того, как счёт появился в реестре.
  try {
    const reqMatch = require('./request-match');
    const link = await reqMatch.autoLinkOnIntake(db, { id: docId }, { text, log: console });
    if (link.linked) console.log(`[intake] счёт #${docId} связан с заявкой #${link.requestId} (${link.reason})`);
  } catch (e) {
    console.warn('[intake] автопривязка заявки: ' + (e && e.message));
  }

  // Слой 3: журнал intake (UNIQUE email+attachment ловит гонку).
  // ВАЖНО: индекс частичный (WHERE ... IS NOT NULL) — ON CONFLICT обязан
  // повторять это условие, иначе Postgres не сопоставит индекс.
  const journal = await db.query(
    `INSERT INTO doc_email_intake(email_id, attachment_id, doc_id, payment_invoice_id, counterparty_inn,
       invoice_number, invoice_date, amount_gross, parse_confidence, parse_raw, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10::jsonb,$11)
     ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
     DO NOTHING RETURNING id`,
    [emailId, attachmentId, docId, paymentId, parsed.inn, parsed.invoice_number, parsed.invoice_date,
      parsed.amount_gross, parsed.confidence, JSON.stringify(parsed),
      lowConfidence ? 'needs_manual' : 'parsed']);

  // V406 (FAIL верификатора 17.10.2026): позиции счёта ОБЯЗАНЫ попадать в
  // номенклатуру автоматически, а не по ручному вызову. Заказчик: «все счета
  // должны наполнять номенклатуру: позиции, количество, цена, дата, поставщик».
  // Позиции берём детерминированным парсером; если он ничего не нашёл — AI-fallback
  // (тот же, что у кнопки «В каталог»). Ошибка парсинга не должна съесть заявку.
  let catalog = null;
  if (docId && !parsed._lines_done) {
    try {
      let lines = Array.isArray(parsed.lines) ? parsed.lines : [];
      if (!lines.length) {
        lines = await aiLines(String(text || '').slice(0, 14000)).catch(() => []);
      }
      if (lines.length) {
        catalog = await enrichCatalogFromLines(db, {
          lines,
          // V409: в историю закупок («что почём купили») идёт ПРОДАВЕЦ товара,
          // а не получатель платежа (у маркетплейсов это разные лица).
          supplierName: parsed.seller_name || parsed.counterparty_name,
          // FAIL-1: у маркетплейса платим получателю, а покупаем у продавца — карточка
          // поставщика должна быть продавца (иначе имя продавца + карточка получателя).
          supplierId: (parsed.seller_inn && parsed.seller_inn !== parsed.inn)
            ? (sellerSupplierId || null)
            : (parsed._supplierId || null),
          userId: senderUserId,
          source: 'quote',
          docRegistryId: docId,
          invoiceDate: parsed.invoice_date,
          invoiceNumber: parsed.invoice_number
        });
        // Строка документа: сохраняем позиции и снимаем пометку «ждём разбора».
        await db.query(
          `UPDATE doc_registry SET parsed_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
          [docId, JSON.stringify(lines)]);
      }
    } catch (e) {
      // Номенклатура — не блокер платежа: фиксируем и идём дальше.
      // Soft: не синим «дозаполнить» одним только catalog_parse_pending.
      try {
        await db.query(
          `UPDATE doc_registry
              SET incomplete_reasons=(SELECT array_agg(DISTINCT x) FROM unnest(
                    COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['catalog_parse_pending']) AS x),
                  is_incomplete = EXISTS (
                    SELECT 1 FROM unnest(COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['catalog_parse_pending']) AS x
                     WHERE x <> 'catalog_parse_pending'
                  )
            WHERE id=$1`, [docId]);
      } catch (_) {}
    }
  }

  return {
    status: lowConfidence ? 'needs_manual' : 'created',
    intake_id: journal.rows[0] ? journal.rows[0].id : null,
    doc_id: docId, created_doc: createdDoc, payment_invoice_id: paymentId, parsed, catalog
  };
}

/** AI-разбор позиций (fallback, когда детерминированный парсер не сработал). */
async function aiLines(text) {
  if (!String(text || '').trim()) return [];
  try {
    const aiProvider = require('./ai-provider');
    const r = await aiProvider.complete({
      system: 'Извлеки из текста счёта список позиций. Верни СТРОГО JSON {"items":[{"name":"","article":"","quantity":1,"unit":"шт","unit_price":0}]} без markdown.',
      messages: [{ role: 'user', content: 'Счёт:\n\n' + text }],
      maxTokens: 4000,
      temperature: 0.1
    });
    const m = (r && r.text || '').match(/\{[\s\S]*\}/);
    const j = m ? JSON.parse(m[0]) : null;
    return j && Array.isArray(j.items) ? j.items : [];
  } catch (_) {
    return [];
  }
}

/**
 * Есть ли в тексте наш ИНН — признак, что документ наш, а не входящий от
 * контрагента. Дублирует проверку из intakeOne, но как отдельная функция:
 * она нужна в ветке «не счёт», где `hasOwnInn` вне области видимости.
 */
function anyOwnInn(text) {
  const own = '7736244785';
  const withGaps = own.split('').join('[\\s\\u00a0-]?');
  return new RegExp(`(?<!\\d)${withGaps}(?!\\d)`).test(String(text || ''));
}

/** Письмо на бланке (исходящий номер + реквизиты) — делегируем в bridge. */
function looksLikeLetterheadIn(text) {
  try {
    return require('./correspondence-bridge').looksLikeLetterhead(text);
  } catch (_) {
    return false;
  }
}

/**
 * Обработать письмо целиком: каждый счёт — отдельная запись.
 * @param {Array<{attachment:object, text:string}>} invoices — по одному на вложение-счёт
 */
async function intakeEmail(db, { email, invoices, userId = null, enforceSenderPolicy = false }) {
  const results = [];
  // D-388: сколько счетов в письме — влияет на раскладку файлов.
  // Один счёт → файлы без номера (договор, ТЗ) считаются его обоснованием.
  // Несколько → такие файлы ни к кому не крепим, чтобы не размножить.
  const total = (invoices || []).length;

  // V498: счёт обрабатываем ПЕРВЫМ.
  //
  // Заказчик 16.11.2026: «если на почту приходят УПД или СФ или акт или чек по
  // какому-то счёту — добавить в карточку и отметить, что скан получен».
  // Дефект: если УПД лежал в письме РАНЬШЕ счёта, закрывающий искал карточку,
  // не находил её (строки ещё нет) и уходил в `closing_unlinked`, хотя счёт
  // пришёл в том же письме следующим файлом. Теперь счета идут первыми, и
  // УПД по ним прикрепляется сразу.
  const ordered = [...(invoices || [])].sort((a, b) => {
    const ai = a && a.__isInvoice ? 1 : 0;
    const bi = b && b.__isInvoice ? 1 : 0;
    return bi - ai;
  });

  for (const inv of ordered) {
    results.push(await intakeOne(db, {
      email, attachment: inv.attachment, text: inv.text, userId, invoicesInEmail: total,
      enforceSenderPolicy,
    }));
  }
  const created = results.filter((r) => r.status === 'created').length;
  const needsManual = results.filter((r) => r.status === 'needs_manual').length;
  const already = results.filter((r) => r.status === 'already').length;
  const requests = results.filter((r) => r.status === 'request').length;
  const closing = results.filter((r) => r.status === 'closing').length;

  // V500: письмо без вложений может быть ОТВЕТОМ на запрос закрывающих —
  // «в отпуске до 25.11», «просим номер счёта», «отправили на бухгалтерию».
  // Такой ответ не должен создавать строку реестра, но обязан дать баннер под
  // счетами запроса: иначе ответ контрагента теряется в почте и человек
  // продолжает слать претензии человеку в отпуске.
  let reply = null;
  if (!ordered.length && email) {
    try {
      const closingReplies = require('./closing-replies');
      reply = await closingReplies.handleIncoming(db, email, { hasClosingDocs: false });
      if (reply && !reply.matched) reply = null;
    } catch (e) {
      console.warn('[intake] ответ по запросу закрывающих: ' + (e && e.message));
    }
  }

  return {
    count: results.length, created, needs_manual: needsManual, already,
    requests, closing, results, closing_reply: reply,
  };
}

module.exports = { intakeOne, intakeEmail, confidenceMin, resolveSenderUserId, extractWorkHintFromSubject, stripMarkdown };
